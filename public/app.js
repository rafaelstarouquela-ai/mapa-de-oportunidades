const form = document.querySelector("#search-form");
const queryInput = document.querySelector("#query");
const searchButton = document.querySelector("#search-button");
const resultsElement = document.querySelector("#results");
const messageElement = document.querySelector("#message");
const countElement = document.querySelector("#result-count");
const contactedStorageKey = "mapa-oportunidades-contatados";
let contactedIds = new Set();
const geocodeCache = new Map();
const searchCache = new Map();
let lastGeocodeRequestAt = 0;
let geocodeQueue = Promise.resolve();

function normalizeText(value) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("pt-BR");
}

async function geocodeLocation(location) {
  const cacheKey = normalizeText(location);
  if (geocodeCache.has(cacheKey)) return geocodeCache.get(cacheKey);

  const geocodeTask = geocodeQueue.then(async () => {
    if (geocodeCache.has(cacheKey)) return geocodeCache.get(cacheKey);

    const delay = Math.max(0, 1100 - (Date.now() - lastGeocodeRequestAt));
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    lastGeocodeRequestAt = Date.now();

    const url = new URL("https://nominatim.openstreetmap.org/search");
    url.searchParams.set("q", location);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("limit", "1");
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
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
    const area = {
      south,
      west,
      north,
      east,
      name: result.display_name,
      osmType: result.osm_type,
      osmId: Number(result.osm_id),
    };
    geocodeCache.set(cacheKey, area);
    return area;
  });
  geocodeQueue = geocodeTask.catch(() => {});
  return geocodeTask;
}

async function searchOpenStreetMap(query) {
  const searchMatch = query.match(/^restaurantes?\s+em\s+(.+)$/i);
  if (!searchMatch) throw new Error("Use o formato “Restaurantes em cidade, estado”.");

  const location = searchMatch[1].trim();
  const cacheKey = normalizeText(location);
  if (searchCache.has(cacheKey)) return searchCache.get(cacheKey);

  const area = await geocodeLocation(location);
  const bbox = `${area.south},${area.west},${area.north},${area.east}`;
  const hasBoundaryRelation = area.osmType === "relation" && Number.isSafeInteger(area.osmId);
  const boundary = hasBoundaryRelation ? `area(${3600000000 + area.osmId})->.searchArea;` : "";
  const regionFilter = hasBoundaryRelation ? "(area.searchArea)" : `(${bbox})`;
  const noWebsite = '["website"!~"."]["contact:website"!~"."]["url"!~"."]["contact:url"!~"."]';
  const overpassQuery = [
    "[out:json][timeout:35];",
    boundary,
    `nwr["amenity"="restaurant"]["name"]["contact:whatsapp"]${noWebsite}${regionFilter};`,
    "out center 200;",
  ].join("");

  let overpassData;
  let lastError = "";
  for (const endpoint of [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
  ]) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: new URLSearchParams({ data: overpassQuery }),
        signal: AbortSignal.timeout(50000),
      });
      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        if (response.status < 500 && response.status !== 429) break;
        continue;
      }

      const body = await response.text();
      try {
        overpassData = JSON.parse(body);
        break;
      } catch {
        lastError = "resposta inválida do serviço";
      }
    } catch (error) {
      lastError = error.message;
    }
  }
  if (!overpassData) {
    throw new Error(`Os serviços do OpenStreetMap estão indisponíveis (${lastError || "sem resposta"}). Tente novamente mais tarde.`);
  }
  if (overpassData.remark) throw new Error(`O Overpass não concluiu a consulta: ${overpassData.remark}`);

  const uniquePlaces = new Map();
  for (const element of overpassData.elements || []) {
    const tags = element.tags || {};
    const whatsapp = tags["contact:whatsapp"] || "";
    const whatsappDigits = whatsapp.replace(/\D/g, "");
    const phone = whatsappDigits.length >= 8 ? whatsapp : tags["contact:phone"] || tags.phone || "";
    const phoneDigits = phone.split(";")[0].replace(/\D/g, "");
    const hasWebsite = Boolean(tags.website || tags["contact:website"] || tags.url || tags["contact:url"]);
    if (!tags.name || hasWebsite || !whatsapp || phoneDigits.length < 8) continue;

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
    const place = {
      id: `${element.type}/${element.id}`,
      name: tags.name,
      address: addressParts.join(", ") || area.name,
      phone,
      hasWhatsapp: true,
      cuisine: tags.cuisine || "",
      openingHours: tags.opening_hours || "",
      hasOrdering,
      score,
      mapsUrl: `https://www.google.com/maps/search/?api=1&query=${mapsQuery}`,
      osmUrl: `https://www.openstreetmap.org/${element.type}/${element.id}`,
    };
    const existing = uniquePlaces.get(phoneDigits);
    if (!existing || place.score > existing.score) uniquePlaces.set(phoneDigits, place);
  }

  const places = [...uniquePlaces.values()].sort((a, b) => b.score - a.score);
  searchCache.set(cacheKey, places);
  return places;
}

async function searchPlaces(query) {
  if (location.hostname.endsWith(".github.io")) return searchOpenStreetMap(query);

  const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("Não foi possível acessar a busca. Inicie o servidor com `npm start` e abra http://localhost:3000.");
  }
  if (!response.ok) throw new Error(data.error || "Não foi possível concluir a busca.");
  return data.places;
}

function digitsForWhatsApp(phone) {
  const primaryPhone = phone.split(";")[0].trim();
  const digits = primaryPhone.replace(/\D/g, "");
  if (primaryPhone.startsWith("+")) return digits;
  if (digits.startsWith("00")) return digits.slice(2);
  if (digits.startsWith("55")) return digits;
  return `55${digits}`;
}

function renderPlace(place) {
  const article = document.createElement("article");
  article.className = "business-card";

  const initial = document.createElement("div");
  initial.className = "business-avatar";
  initial.textContent = place.name.trim().charAt(0).toUpperCase() || "?";

  const main = document.createElement("div");
  main.className = "business-main";
  const title = document.createElement("h3");
  title.textContent = place.name;
  const address = document.createElement("p");
  address.className = "business-address";
  address.textContent = place.address;
  const tags = document.createElement("div");
  tags.className = "tags";
  const siteTag = document.createElement("span");
  siteTag.className = "tag tag-no-site";
  siteTag.textContent = "◉ Sem site listado no OSM";
  const phoneTag = document.createElement("span");
  phoneTag.className = "tag tag-phone";
  phoneTag.textContent = `☎ ${place.phone}`;
  const whatsappTag = document.createElement("span");
  whatsappTag.className = "tag tag-phone";
  whatsappTag.textContent = "WhatsApp informado no OSM";
  tags.append(siteTag, phoneTag, whatsappTag);
  if (place.cuisine) {
    const cuisineTag = document.createElement("span");
    cuisineTag.className = "tag tag-detail";
    cuisineTag.textContent = place.cuisine.replace(/;/g, " · ");
    tags.append(cuisineTag);
  }
  if (place.hasOrdering) {
    const orderingTag = document.createElement("span");
    orderingTag.className = "tag tag-detail";
    orderingTag.textContent = "Delivery/retirada";
    tags.append(orderingTag);
  }
  main.append(title, address, tags);

  const meta = document.createElement("div");
  meta.className = "business-meta";
  const score = document.createElement("div");
  score.className = "score";
  const scoreValue = document.createElement("strong");
  scoreValue.textContent = place.score;
  const scoreLabel = document.createElement("span");
  scoreLabel.textContent = "PERFIL";
  score.append(scoreValue, scoreLabel);
  const scoreHint = document.createElement("span");
  scoreHint.className = "score-hint";
  scoreHint.textContent = "DADOS";
  meta.append(score, scoreHint);

  const actions = document.createElement("div");
  actions.className = "business-actions";
  const whatsapp = document.createElement("a");
  whatsapp.className = "contact-button";
  whatsapp.href = `https://wa.me/${digitsForWhatsApp(place.phone)}`;
  whatsapp.target = "_blank";
  whatsapp.rel = "noopener noreferrer";
  whatsapp.textContent = "↗ WhatsApp";
  whatsapp.setAttribute("aria-label", `Tentar contato com ${place.name} pelo WhatsApp`);
  const maps = document.createElement("a");
  maps.className = "maps-link";
  maps.href = place.mapsUrl;
  maps.target = "_blank";
  maps.rel = "noopener noreferrer";
  maps.textContent = "Ver no Google Maps ↗";
  const osm = document.createElement("a");
  osm.className = "maps-link";
  osm.href = place.osmUrl;
  osm.target = "_blank";
  osm.rel = "noopener noreferrer";
  osm.textContent = "Ver ficha OSM ↗";
  const contacted = document.createElement("button");
  contacted.className = "contacted-button";
  contacted.type = "button";
  contacted.textContent = "Já contatei";
  contacted.addEventListener("click", () => {
    contactedIds.add(place.id);
    try {
      localStorage.setItem(contactedStorageKey, JSON.stringify([...contactedIds]));
    } catch (error) {
      contactedIds.delete(place.id);
      console.error("Não foi possível salvar o histórico de contatos:", error);
      showMessage("Não foi possível salvar que este restaurante já foi contatado.", "error-state");
      return;
    }

    article.remove();
    const remaining = resultsElement.querySelectorAll(".business-card").length;
    countElement.textContent = `(${remaining} disponíveis)`;
    if (remaining === 0) {
      showMessage("Você já marcou todos os restaurantes desta busca como contatados.", "empty-state");
    }
  });
  actions.append(whatsapp, maps, osm, contacted);

  article.append(initial, main, meta, actions);
  return article;
}

function showMessage(text, kind) {
  messageElement.className = `message ${kind}`;
  messageElement.replaceChildren();
  const content = document.createElement("span");
  content.textContent = text;
  messageElement.append(content);
  messageElement.hidden = false;
}

try {
  const storedIds = JSON.parse(localStorage.getItem(contactedStorageKey) || "[]");
  if (!Array.isArray(storedIds) || storedIds.some((id) => typeof id !== "string")) {
    throw new Error("Formato de histórico inválido.");
  }
  contactedIds = new Set(storedIds);
} catch (error) {
  console.error("Não foi possível carregar o histórico de contatos:", error);
  showMessage("Não foi possível ler o histórico local de contatos. Limpe os dados do site para continuar.", "error-state");
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = queryInput.value.trim();
  resultsElement.replaceChildren();
  countElement.textContent = "";
  searchButton.disabled = true;
  searchButton.innerHTML = "<span>Buscando...</span><span aria-hidden=\"true\">…</span>";
  showMessage("Buscando restaurantes no OpenStreetMap…", "loading-state");

  try {
    const places = await searchPlaces(query);

    messageElement.hidden = true;
    const availablePlaces = places.filter((place) => !contactedIds.has(place.id));
    if (availablePlaces.length === 0) {
      const emptyText = places.length
        ? "Você já marcou todos os restaurantes desta busca como contatados."
        : "Nenhum restaurante com WhatsApp informado e sem site listado foi encontrado no OpenStreetMap. Tente outra região.";
      showMessage(emptyText, "empty-state");
      return;
    }

    countElement.textContent = `(${availablePlaces.length} disponíveis)`;
    const fragment = document.createDocumentFragment();
    availablePlaces.forEach((place) => fragment.append(renderPlace(place)));
    resultsElement.append(fragment);
  } catch (error) {
    showMessage(error.message, "error-state");
  } finally {
    searchButton.disabled = false;
    searchButton.innerHTML = "<span>Buscar empresas</span><span aria-hidden=\"true\">→</span>";
  }
});

document.querySelectorAll(".hint").forEach((button) => {
  button.addEventListener("click", () => {
    queryInput.value = button.dataset.query;
    form.requestSubmit();
  });
});
const form = document.querySelector("#search-form");
const queryInput = document.querySelector("#query");
const searchButton = document.querySelector("#search-button");
const resultsElement = document.querySelector("#results");
const messageElement = document.querySelector("#message");
const countElement = document.querySelector("#result-count");
const contactedStorageKey = "mapa-oportunidades-contatados";
let contactedIds = new Set();

function digitsForWhatsApp(phone) {
  const primaryPhone = phone.split(";")[0].trim();
  const digits = primaryPhone.replace(/\D/g, "");
  if (primaryPhone.startsWith("+")) return digits;
  if (digits.startsWith("00")) return digits.slice(2);
  if (digits.startsWith("55")) return digits;
  return `55${digits}`;
}

function renderPlace(place) {
  const article = document.createElement("article");
  article.className = "business-card";

  const initial = document.createElement("div");
  initial.className = "business-avatar";
  initial.textContent = place.name.trim().charAt(0).toUpperCase() || "?";

  const main = document.createElement("div");
  main.className = "business-main";
  const title = document.createElement("h3");
  title.textContent = place.name;
  const address = document.createElement("p");
  address.className = "business-address";
  address.textContent = place.address;
  const tags = document.createElement("div");
  tags.className = "tags";
  const siteTag = document.createElement("span");
  siteTag.className = "tag tag-no-site";
  siteTag.textContent = "◉ Sem site listado no OSM";
  const phoneTag = document.createElement("span");
  phoneTag.className = "tag tag-phone";
  phoneTag.textContent = `☎ ${place.phone}`;
  const whatsappTag = document.createElement("span");
  whatsappTag.className = "tag tag-phone";
  whatsappTag.textContent = "WhatsApp informado no OSM";
  tags.append(siteTag, phoneTag, whatsappTag);
  if (place.cuisine) {
    const cuisineTag = document.createElement("span");
    cuisineTag.className = "tag tag-detail";
    cuisineTag.textContent = place.cuisine.replace(/;/g, " · ");
    tags.append(cuisineTag);
  }
  if (place.hasOrdering) {
    const orderingTag = document.createElement("span");
    orderingTag.className = "tag tag-detail";
    orderingTag.textContent = "Delivery/retirada";
    tags.append(orderingTag);
  }
  main.append(title, address, tags);

  const meta = document.createElement("div");
  meta.className = "business-meta";
  const score = document.createElement("div");
  score.className = "score";
  const scoreValue = document.createElement("strong");
  scoreValue.textContent = place.score;
  const scoreLabel = document.createElement("span");
  scoreLabel.textContent = "PERFIL";
  score.append(scoreValue, scoreLabel);
  const scoreHint = document.createElement("span");
  scoreHint.className = "score-hint";
  scoreHint.textContent = "DADOS";
  meta.append(score, scoreHint);

  const actions = document.createElement("div");
  actions.className = "business-actions";
  const whatsapp = document.createElement("a");
  whatsapp.className = "contact-button";
  whatsapp.href = `https://wa.me/${digitsForWhatsApp(place.phone)}`;
  whatsapp.target = "_blank";
  whatsapp.rel = "noopener noreferrer";
  whatsapp.textContent = "↗ WhatsApp";
  whatsapp.setAttribute("aria-label", `Tentar contato com ${place.name} pelo WhatsApp`);
  const maps = document.createElement("a");
  maps.className = "maps-link";
  maps.href = place.mapsUrl;
  maps.target = "_blank";
  maps.rel = "noopener noreferrer";
  maps.textContent = "Ver no Google Maps ↗";
  const osm = document.createElement("a");
  osm.className = "maps-link";
  osm.href = place.osmUrl;
  osm.target = "_blank";
  osm.rel = "noopener noreferrer";
  osm.textContent = "Ver ficha OSM ↗";
  const contacted = document.createElement("button");
  contacted.className = "contacted-button";
  contacted.type = "button";
  contacted.textContent = "Já contatei";
  contacted.addEventListener("click", () => {
    contactedIds.add(place.id);
    try {
      localStorage.setItem(contactedStorageKey, JSON.stringify([...contactedIds]));
    } catch (error) {
      contactedIds.delete(place.id);
      console.error("Não foi possível salvar o histórico de contatos:", error);
      showMessage("Não foi possível salvar que este restaurante já foi contatado.", "error-state");
      return;
    }

    article.remove();
    const remaining = resultsElement.querySelectorAll(".business-card").length;
    countElement.textContent = `(${remaining} disponíveis)`;
    if (remaining === 0) {
      showMessage("Você já marcou todos os restaurantes desta busca como contatados.", "empty-state");
    }
  });
  actions.append(whatsapp, maps, osm, contacted);

  article.append(initial, main, meta, actions);
  return article;
}

function showMessage(text, kind) {
  messageElement.className = `message ${kind}`;
  messageElement.replaceChildren();
  const content = document.createElement("span");
  content.textContent = text;
  messageElement.append(content);
  messageElement.hidden = false;
}

try {
  const storedIds = JSON.parse(localStorage.getItem(contactedStorageKey) || "[]");
  if (!Array.isArray(storedIds) || storedIds.some((id) => typeof id !== "string")) {
    throw new Error("Formato de histórico inválido.");
  }
  contactedIds = new Set(storedIds);
} catch (error) {
  console.error("Não foi possível carregar o histórico de contatos:", error);
  showMessage("Não foi possível ler o histórico local de contatos. Limpe os dados do site para continuar.", "error-state");
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = queryInput.value.trim();
  resultsElement.replaceChildren();
  countElement.textContent = "";
  searchButton.disabled = true;
  searchButton.innerHTML = "<span>Buscando...</span><span aria-hidden=\"true\">…</span>";
  showMessage("Buscando restaurantes no OpenStreetMap…", "loading-state");

  try {
    const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("Não foi possível acessar a busca. Inicie o servidor com `npm start` e abra http://localhost:3000.");
    }
    if (!response.ok) throw new Error(data.error || "Não foi possível concluir a busca.");

    messageElement.hidden = true;
    const availablePlaces = data.places.filter((place) => !contactedIds.has(place.id));
    if (availablePlaces.length === 0) {
      const emptyText = data.places.length
        ? "Você já marcou todos os restaurantes desta busca como contatados."
        : "Nenhum restaurante com WhatsApp informado e sem site listado foi encontrado no OpenStreetMap. Tente outra região.";
      showMessage(emptyText, "empty-state");
      return;
    }

    countElement.textContent = `(${availablePlaces.length} disponíveis)`;
    const fragment = document.createDocumentFragment();
    availablePlaces.forEach((place) => fragment.append(renderPlace(place)));
    resultsElement.append(fragment);
  } catch (error) {
    showMessage(error.message, "error-state");
  } finally {
    searchButton.disabled = false;
    searchButton.innerHTML = "<span>Buscar empresas</span><span aria-hidden=\"true\">→</span>";
  }
});

document.querySelectorAll(".hint").forEach((button) => {
  button.addEventListener("click", () => {
    queryInput.value = button.dataset.query;
    form.requestSubmit();
  });
});
