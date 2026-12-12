const form = document.querySelector("#search-form");
const queryInput = document.querySelector("#query");
const searchButton = document.querySelector("#search-button");
const resultsElement = document.querySelector("#results");
const messageElement = document.querySelector("#message");
const countElement = document.querySelector("#result-count");
const summaryElement = document.querySelector("#results-summary");
const loadMoreButton = document.querySelector("#load-more");
const contactedStorageKey = "mapa-oportunidades-contatados";
const PAGE_SIZE = 100;
const MINIMUM_RESULTS = 100;
const OVERPASS_ENDPOINTS = [
  "https://ovp.dresel.systems/api-sa/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://maps.vk.com/osm/tools/overpass/api/interpreter",
];
let contactedIds = new Set();
const geocodeCache = new Map();
const searchCache = new Map();
let lastGeocodeRequestAt = 0;
let geocodeQueue = Promise.resolve();
let currentPlaces = [];
let nextPlaceIndex = 0;
let visiblePlaceCount = 0;
let availablePlaceCount = 0;
let currentSearchInfo = { areaLabel: "", expanded: false };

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
    url.searchParams.set("addressdetails", "1");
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
      latitude: Number(result.lat),
      longitude: Number(result.lon),
      address: result.address || {},
    };
    geocodeCache.set(cacheKey, area);
    return area;
  });
  geocodeQueue = geocodeTask.catch(() => {});
  return geocodeTask;
}

function getAreaFilter(area) {
  const hasBoundaryRelation = area.osmType === "relation" && Number.isSafeInteger(area.osmId);
  if (hasBoundaryRelation) {
    return {
      boundary: `area(${3600000000 + area.osmId})->.searchArea;`,
      filter: "(area.searchArea)",
    };
  }
  const bbox = `${area.south},${area.west},${area.north},${area.east}`;
  return { boundary: "", filter: `(${bbox})` };
}

async function fetchOverpass(area) {
  const { boundary, filter } = getAreaFilter(area);
  const noWebsite = '["website"!~"."]["contact:website"!~"."]["url"!~"."]["contact:url"!~"."]';
  const overpassQuery = [
    "[out:json][timeout:35];",
    boundary,
    "(",
    `nwr["amenity"="restaurant"]["name"]["contact:whatsapp"]${noWebsite}${filter};`,
    `nwr["amenity"="restaurant"]["name"]["contact:phone"]${noWebsite}${filter};`,
    `nwr["amenity"="restaurant"]["name"]["phone"]${noWebsite}${filter};`,
    ");",
    "out center 2000;",
  ].join("");

  let overpassData;
  let lastError = "";
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: new URLSearchParams({ data: overpassQuery }),
        signal: AbortSignal.timeout(50000),
      });
      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        continue;
      }

      const body = await response.text();
      let data;
      try {
        data = JSON.parse(body);
      } catch {
        lastError = "resposta inválida do serviço";
        continue;
      }
      if (data.remark) {
        lastError = data.remark;
        continue;
      }
      overpassData = data;
      break;
    } catch (error) {
      lastError = error.message;
    }
  }
  if (!overpassData) {
    throw new Error(`Os serviços do OpenStreetMap estão indisponíveis (${lastError || "sem resposta"}). Tente novamente mais tarde.`);
  }

  return overpassData;
}

function extractPlaces(overpassData, area) {
  const uniquePlaces = new Map();
  for (const element of overpassData.elements || []) {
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
    if (!tags.name || hasWebsite || !phoneContact) continue;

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
      phone: phoneContact.phone,
      hasWhatsapp: phoneContact.hasWhatsapp,
      cuisine: tags.cuisine || "",
      openingHours: tags.opening_hours || "",
      hasOrdering,
      score,
      mapsUrl: `https://www.google.com/maps/search/?api=1&query=${mapsQuery}`,
      osmUrl: `https://www.openstreetmap.org/${element.type}/${element.id}`,
    };
    const existing = uniquePlaces.get(phoneContact.phoneDigits);
    if (
      !existing ||
      (place.hasWhatsapp && !existing.hasWhatsapp) ||
      (place.hasWhatsapp === existing.hasWhatsapp && place.score > existing.score)
    ) {
      uniquePlaces.set(phoneContact.phoneDigits, place);
    }
  }

  return [...uniquePlaces.values()].sort(
    (a, b) => Number(b.hasWhatsapp) - Number(a.hasWhatsapp) || b.score - a.score
  );
}

async function searchOpenStreetMap(query) {
  const searchMatch = query.match(/^restaurantes?\s+em\s+(.+)$/i);
  if (!searchMatch) throw new Error("Use o formato “Restaurantes em cidade, estado”.");

  const location = searchMatch[1].trim();
  const cacheKey = normalizeText(location);
  if (searchCache.has(cacheKey)) return searchCache.get(cacheKey);

  const city = await geocodeLocation(location);
  let cityPlaces = [];
  let citySearchError;
  try {
    cityPlaces = extractPlaces(await fetchOverpass(city), city);
  } catch (error) {
    citySearchError = error;
  }
  if (cityPlaces.length >= MINIMUM_RESULTS) {
    const result = { places: cityPlaces, areaLabel: location, expanded: false };
    searchCache.set(cacheKey, result);
    return result;
  }

  let result;
  let expansionError = "";
  const stateName = city.address.state;
  const countryName = city.address.country;
  if (stateName && countryName) {
    try {
      const state = await geocodeLocation(`${stateName}, ${countryName}`);
      if (state.osmType === "relation" && Number.isSafeInteger(state.osmId)) {
        result = {
          places: extractPlaces(await fetchOverpass(state), state),
          areaLabel: state.address.state || stateName,
          expanded: true,
        };
      } else {
        expansionError = "não encontrei o limite administrativo do estado";
      }
    } catch (error) {
      expansionError = error.message;
    }
  }

  if (!result) {
    if (citySearchError && cityPlaces.length === 0) throw citySearchError;
    result = {
      places: cityPlaces,
      areaLabel: location,
      expanded: false,
      expansionError,
    };
  }

  searchCache.set(cacheKey, result);
  return result;
}

async function searchPlaces(query) {
  return searchOpenStreetMap(query);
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
  whatsappTag.textContent = place.hasWhatsapp
    ? "WhatsApp informado no OSM"
    : "Telefone público; WhatsApp não confirmado";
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
  whatsapp.textContent = place.hasWhatsapp ? "↗ WhatsApp" : "↗ Testar WhatsApp";
  whatsapp.setAttribute(
    "aria-label",
    place.hasWhatsapp
      ? `Tentar contato com ${place.name} pelo WhatsApp`
      : `Testar se o telefone de ${place.name} está disponível no WhatsApp; não confirmado`
  );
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
    availablePlaceCount -= 1;
    visiblePlaceCount -= 1;
    countElement.textContent = `(${availablePlaceCount} disponíveis)`;
    updateResultsSummary();
    if (availablePlaceCount === 0) {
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

function updateResultsSummary() {
  const placeCount = currentPlaces.length;
  const coverage = currentSearchInfo.expanded
    ? `em todo o estado de ${currentSearchInfo.areaLabel}`
    : `em ${currentSearchInfo.areaLabel}`;
  const expansionWarning = currentSearchInfo.expansionError
    ? ` A busca estadual não pôde ser concluída: ${currentSearchInfo.expansionError}.`
    : "";
  const whatsappCount = currentPlaces.filter((place) => place.hasWhatsapp).length;
  const phoneOnlyCount = placeCount - whatsappCount;
  summaryElement.textContent = `Exibindo ${visiblePlaceCount} de ${placeCount} restaurantes encontrados ${coverage}: ${whatsappCount} com WhatsApp listado e ${phoneOnlyCount} com telefone público sem confirmação de WhatsApp. Nenhum número foi validado como conta ativa.${expansionWarning}`;
  summaryElement.hidden = placeCount === 0;
  loadMoreButton.hidden = nextPlaceIndex >= placeCount;
  if (!loadMoreButton.hidden) {
    const remaining = placeCount - nextPlaceIndex;
    loadMoreButton.textContent = `Carregar mais ${Math.min(PAGE_SIZE, remaining)}`;
  }
}

function renderNextPage() {
  const nextPlaces = currentPlaces.slice(nextPlaceIndex, nextPlaceIndex + PAGE_SIZE);
  const fragment = document.createDocumentFragment();
  nextPlaces.forEach((place) => fragment.append(renderPlace(place)));
  resultsElement.append(fragment);
  nextPlaceIndex += nextPlaces.length;
  visiblePlaceCount += nextPlaces.length;
  updateResultsSummary();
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
  summaryElement.hidden = true;
  loadMoreButton.hidden = true;
  currentPlaces = [];
  currentSearchInfo = { areaLabel: "", expanded: false };
  nextPlaceIndex = 0;
  visiblePlaceCount = 0;
  availablePlaceCount = 0;
  searchButton.disabled = true;
  searchButton.innerHTML = "<span>Buscando...</span><span aria-hidden=\"true\">…</span>";
  showMessage("Buscando restaurantes no OpenStreetMap…", "loading-state");

  try {
    const searchResult = await searchPlaces(query);

    messageElement.hidden = true;
    currentPlaces = searchResult.places.filter((place) => !contactedIds.has(place.id));
    currentSearchInfo = {
      areaLabel: searchResult.areaLabel,
      expanded: searchResult.expanded,
      expansionError: searchResult.expansionError || "",
    };
    availablePlaceCount = currentPlaces.length;
    if (availablePlaceCount === 0) {
      const emptyText = searchResult.places.length
        ? "Você já marcou todos os restaurantes desta busca como contatados."
        : searchResult.expansionError
          ? `Não foi possível concluir a busca em todo o estado: ${searchResult.expansionError}. Tente novamente mais tarde.`
          : "Nenhum restaurante sem site listado com telefone público foi encontrado na cidade nem no restante do estado no OpenStreetMap.";
      showMessage(emptyText, "empty-state");
      return;
    }

    countElement.textContent = `(${availablePlaceCount} disponíveis)`;
    renderNextPage();
  } catch (error) {
    showMessage(error.message, "error-state");
  } finally {
    searchButton.disabled = false;
    searchButton.innerHTML = "<span>Buscar empresas</span><span aria-hidden=\"true\">→</span>";
  }
});

loadMoreButton.addEventListener("click", renderNextPage);

document.querySelectorAll(".hint").forEach((button) => {
  button.addEventListener("click", () => {
    queryInput.value = button.dataset.query;
    form.requestSubmit();
  });
});
