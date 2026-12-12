const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) {
  const entries = fs.readFileSync(envFile, "utf8").split(/\r?\n/);
  for (const entry of entries) {
    const match = entry.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]]) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
}

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
const OVERPASS_URLS = [
  "https://ovp.dresel.systems/api-sa/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://maps.vk.com/osm/tools/overpass/api/interpreter",
];
const geocodeCache = new Map();
const searchCache = new Map();
let lastGeocodeRequestAt = 0;
let geocodeQueue = Promise.resolve();

const assets = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
};

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(data));
}

function cacheGet(cache, key) {
  const entry = cache.get(key);
  if (!entry || entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(cache, key, value, ttlMs) {
  if (cache.size >= 50) cache.delete(cache.keys().next().value);
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

async function geocodeLocation(location) {
  const cacheKey = location.toLocaleLowerCase("pt-BR");
  const cached = cacheGet(geocodeCache, cacheKey);
  if (cached) return cached;

  const geocodeTask = geocodeQueue.then(async () => {
    const queuedResult = cacheGet(geocodeCache, cacheKey);
    if (queuedResult) return queuedResult;

    const delay = Math.max(0, 1100 - (Date.now() - lastGeocodeRequestAt));
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    lastGeocodeRequestAt = Date.now();

    const url = new URL(NOMINATIM_URL);
    url.searchParams.set("q", location);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("limit", "1");
    const response = await fetch(url, {
      headers: {
        "User-Agent": "MapaDeOportunidades/1.0",
        "Accept-Language": "pt-BR,pt;q=0.9",
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`O serviço de localização respondeu com HTTP ${response.status}.`);

    const results = await response.json();
    if (!results.length || !results[0].boundingbox) {
      throw new Error("Não encontrei essa cidade ou região. Confira a localização e tente novamente.");
    }

    const result = results[0];
    const [south, north, west, east] = result.boundingbox.map(Number);
    if (![south, north, west, east].every(Number.isFinite)) {
      throw new Error("O serviço de localização retornou uma área inválida.");
    }
    const locationData = {
      south,
      west,
      north,
      east,
      name: result.display_name,
      osmType: result.osm_type,
      osmId: Number(result.osm_id),
    };
    cacheSet(geocodeCache, cacheKey, locationData, 24 * 60 * 60 * 1000);
    return locationData;
  });
  geocodeQueue = geocodeTask.catch(() => {});
  return geocodeTask;
}

async function searchRestaurants(location) {
  const cacheKey = location.toLocaleLowerCase("pt-BR");
  const cached = cacheGet(searchCache, cacheKey);
  if (cached) return cached;

  const area = await geocodeLocation(location);
  const bbox = `${area.south},${area.west},${area.north},${area.east}`;
  const noWebsite = '["website"!~"."]["contact:website"!~"."]["url"!~"."]["contact:url"!~"."]';
  const hasBoundaryRelation = area.osmType === "relation" && Number.isSafeInteger(area.osmId);
  const boundary = hasBoundaryRelation
    ? `area(${3600000000 + area.osmId})->.searchArea;`
    : "";
  const regionFilter = hasBoundaryRelation ? "(area.searchArea)" : `(${bbox})`;
  const query = [
    "[out:json][timeout:35];",
    boundary,
    "(",
    `nwr["amenity"="restaurant"]["name"]["contact:whatsapp"]${noWebsite}${regionFilter};`,
    `nwr["amenity"="restaurant"]["name"]["contact:phone"]${noWebsite}${regionFilter};`,
    `nwr["amenity"="restaurant"]["name"]["phone"]${noWebsite}${regionFilter};`,
    ");",
    "out center 200;",
  ].join("");
  let overpassData;
  let lastOverpassError;
  for (const overpassUrl of OVERPASS_URLS) {
    try {
      const response = await fetch(overpassUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "User-Agent": "MapaDeOportunidades/1.0",
        },
        body: new URLSearchParams({ data: query }),
        signal: AbortSignal.timeout(50000),
      });
      if (!response.ok) {
        lastOverpassError = `HTTP ${response.status}`;
        if (response.status < 500 && response.status !== 429) break;
        continue;
      }

      const body = await response.text();
      try {
        const data = JSON.parse(body);
        if (data.remark) {
          lastOverpassError = data.remark;
          continue;
        }
        overpassData = data;
        break;
      } catch {
        lastOverpassError = "resposta inválida do serviço";
      }
    } catch (error) {
      lastOverpassError = error.message;
    }
  }
  if (!overpassData) {
    throw new Error(`Os serviços do OpenStreetMap estão indisponíveis (${lastOverpassError || "sem resposta"}). Tente novamente mais tarde.`);
  }
  if (overpassData.remark) {
    throw new Error(`O Overpass não concluiu a consulta: ${overpassData.remark}`);
  }

  const places = (overpassData.elements || [])
    .map((element) => {
      const tags = element.tags || {};
      const phoneContact = [
        { value: tags["contact:whatsapp"], hasWhatsapp: true },
        { value: tags["contact:phone"], hasWhatsapp: false },
        { value: tags.phone, hasWhatsapp: false },
      ]
        .map((contact) => {
          const phone = (contact.value || "").split(";")[0].trim();
          const digits = phone.replace(/\D/g, "");
          return digits.length >= 8 && digits.length <= 15
            ? { phone, phoneDigits: digits, hasWhatsapp: contact.hasWhatsapp }
            : null;
        })
        .find(Boolean);
      const hasWebsite = Boolean(tags.website || tags["contact:website"] || tags.url || tags["contact:url"]);
      if (!tags.name || hasWebsite || !phoneContact) return null;

      const addressParts = [
        [tags["addr:street"], tags["addr:housenumber"]].filter(Boolean).join(", "),
        tags["addr:suburb"],
        tags["addr:city"],
      ].filter(Boolean);
      const hasOrdering = tags.delivery === "yes" || tags.takeaway === "yes";
      const score = Math.min(
        100,
        45 + (tags.opening_hours ? 15 : 0) +
          (tags["addr:street"] && tags["addr:housenumber"] ? 15 : addressParts.length ? 8 : 0) +
          (tags.cuisine ? 15 : 0) + (hasOrdering ? 10 : 0)
      );
      const mapsQuery = encodeURIComponent(`${tags.name} ${addressParts.join(", ")}`.trim());

      return {
        id: `${element.type}/${element.id}`,
        name: tags.name,
        address: addressParts.join(", ") || area.name,
        phone: phoneContact.phone,
        hasWhatsapp: phoneContact.hasWhatsapp,
        cuisine: tags.cuisine || "",
        openingHours: tags.opening_hours || "",
        hasOrdering,
        score,
        mapsUrl: `https://www.google.com/maps/search/?api=1&query=${mapsQuery}`,
        osmUrl: `https://www.openstreetmap.org/${element.type}/${element.id}`,
      };
    })
    .filter(Boolean);

  const uniquePlaces = new Map();
  for (const place of places) {
    const whatsappDigits = place.phone.split(";")[0].replace(/\D/g, "");
    const dedupeKey = whatsappDigits;
    const existing = uniquePlaces.get(dedupeKey);
    if (
      !existing ||
      (place.hasWhatsapp && !existing.hasWhatsapp) ||
      (place.hasWhatsapp === existing.hasWhatsapp && place.score > existing.score)
    ) {
      uniquePlaces.set(dedupeKey, place);
    }
  }

  const sortedPlaces = [...uniquePlaces.values()].sort(
    (a, b) => Number(b.hasWhatsapp) - Number(a.hasWhatsapp) || b.score - a.score
  );

  cacheSet(searchCache, cacheKey, sortedPlaces, 10 * 60 * 1000);
  return sortedPlaces;
}

const server = http.createServer(async (request, response) => {
  const requestUrl = new URL(request.url, `http://${request.headers.host}`);

  if (request.method === "GET" && requestUrl.pathname === "/api/search") {
    const query = (requestUrl.searchParams.get("q") || "").trim();
    if (query.length < 3 || query.length > 200) {
      sendJson(response, 400, { error: "Informe uma busca entre 3 e 200 caracteres." });
      return;
    }
    const searchMatch = query.match(/^restaurantes?\s+em\s+(.+)$/i);
    if (!searchMatch) {
      sendJson(response, 400, { error: "Use o formato “Restaurantes em cidade, estado” para fazer a busca." });
      return;
    }

    try {
      const places = await searchRestaurants(searchMatch[1].trim());
      sendJson(response, 200, { places });
    } catch (error) {
      console.error("Erro ao consultar dados do OpenStreetMap:", error.message);
      sendJson(response, 502, {
        error: `Falha na busca: ${error.message}`,
      });
    }
    return;
  }

  if (request.method === "GET" && assets[requestUrl.pathname]) {
    const asset = assets[requestUrl.pathname];
    fs.readFile(path.join(PUBLIC_DIR, asset.file), (error, content) => {
      if (error) {
        sendJson(response, 500, { error: "Não foi possível carregar a página." });
        return;
      }
      response.writeHead(200, {
        "Content-Type": asset.type,
        "X-Content-Type-Options": "nosniff",
      });
      response.end(content);
    });
    return;
  }

  sendJson(response, 404, { error: "Página não encontrada." });
});

server.listen(PORT, () => {
  console.log(`Mapa de Oportunidades disponível em http://localhost:${PORT}`);
});
