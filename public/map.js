// =========================
// CONFIG
// =========================

const ICON_BASE = "https://lacmta.github.io/metro-iconography/";

// Only routes listed here are drawn — anything else (missing/unknown route_code) is skipped.
const ROUTES = {
  801: { name: "A Line", letter: "A", color: "#0072BC", icon: ICON_BASE + "Service_ALine.svg" },
  802: { name: "B Line", letter: "B", color: "#EB131B", icon: ICON_BASE + "Service_BLine.svg" },
  803: { name: "C Line", letter: "C", color: "#58A738", icon: ICON_BASE + "Service_CLine.svg" },
  804: { name: "E Line", letter: "E", color: "#FDB913", icon: ICON_BASE + "Service_ELine2.svg" },
  805: { name: "D Line", letter: "D", color: "#A05DA5", icon: ICON_BASE + "Service_DLine.svg" },
  807: { name: "K Line", letter: "K", color: "#E56DB1", icon: ICON_BASE + "Service_KLine.svg" }
};

// Official LA Metro Rail GTFS-realtime feeds, decoded to JSON by our backend.
const VEHICLES_URL = "/api/gtfsrt/lametro-rail/vehicles";
const VEHICLE_POLL_MS = 15000;
const ALERT_POLL_MS = 60000;
const STALE_SECONDS = 120; // ignore positions older than this
const REMOVE_AFTER_MS = 3 * 60000; // drop trains not heard from in this long
const ANIMATION_MS = 1000; // marker glide duration

const vehicles = {}; // id -> { marker, el, popup, routeCode, timestamp, lastSeen, data, anim }
let selectedId = null;

// =========================
// MAP
// =========================

function initMap() {
  const map = new maplibregl.Map({
    container: "map",
    style: "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json",
    center: [-118.25, 34.05],
    zoom: 10,
    minZoom: 8
  });

  map.addControl(new maplibregl.NavigationControl(), "top-left");
  map.on("zoom", resizeMarkers);

  return map;
}

function markerSize() {
  return map.getZoom() >= 14 ? 28 : 18;
}

function resizeMarkers() {
  const size = markerSize();
  for (const id in vehicles) {
    vehicles[id].el.style.width = `${size}px`;
    vehicles[id].el.style.height = `${size}px`;
  }
}

// =========================
// MARKERS
// =========================

function styleMarker(el, route) {
  const size = markerSize();
  el.style.width = `${size}px`;
  el.style.height = `${size}px`;
  el.style.borderRadius = "50%";
  el.style.background = `#fff url(${route.icon}) no-repeat center/cover`;
  el.style.boxShadow = `0 0 0 2px #fff, 0 1px 4px rgba(0,0,0,0.35)`;
  el.style.cursor = "pointer";
}

function popupHtml(id, route, data) {
  const v = data.vehicle;
  const speed = v.position?.speed != null ? `${Math.round(v.position.speed * 2.23694)} mph` : "—";
  const time = v.timestamp ? new Date(parseInt(v.timestamp, 10) * 1000).toLocaleTimeString() : "—";

  return `
    <div style="display:flex;align-items:center;justify-content:center;gap:6px;">
      <img src="${route.icon}" style="width:24px;height:24px;border-radius:50%;">
      <strong>${route.name}</strong>
    </div>
    <div style="text-align:center;margin-top:4px;">
      Train Car #${id}<br>
      Stop: ${v.stopId ?? "—"}<br>
      Speed: ${speed}<br>
      Data from ${time}
    </div>`;
}

function createVehicle(id, route, data, lngLat, ts) {
  const el = document.createElement("div");
  el.className = "marker";
  el.dataset.vehicleId = id;
  el.dataset.route = data.route_code;
  styleMarker(el, route);

  const popup = new maplibregl.Popup({ offset: 12 }).setHTML(popupHtml(id, route, data));

  const marker = new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat(lngLat).setPopup(popup).addTo(map);

  el.addEventListener("click", () => {
    selectedId = id;
    updateCard(id);
  });

  vehicles[id] = {
    marker,
    el,
    popup,
    routeCode: String(data.route_code),
    timestamp: ts,
    lastSeen: Date.now(),
    data,
    anim: null
  };
}

function animateTo(vehicle, target) {
  if (vehicle.anim) cancelAnimationFrame(vehicle.anim);

  // No point animating in a background tab — just jump.
  if (document.hidden) {
    vehicle.marker.setLngLat(target);
    return;
  }

  const start = vehicle.marker.getLngLat();
  const dLng = target[0] - start.lng;
  const dLat = target[1] - start.lat;
  const t0 = performance.now();

  const step = (now) => {
    const p = Math.min((now - t0) / ANIMATION_MS, 1);
    const eased = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
    vehicle.marker.setLngLat([start.lng + dLng * eased, start.lat + dLat * eased]);
    vehicle.anim = p < 1 ? requestAnimationFrame(step) : null;
  };
  vehicle.anim = requestAnimationFrame(step);
}

function removeVehicle(id) {
  const v = vehicles[id];
  if (!v) return;
  if (v.anim) cancelAnimationFrame(v.anim);
  v.marker.remove();
  delete vehicles[id];
  if (selectedId === id) selectedId = null;
}

function pruneVehicles() {
  const now = Date.now();
  for (const id in vehicles) {
    if (now - vehicles[id].lastSeen > REMOVE_AFTER_MS) removeVehicle(id);
  }
}

// =========================
// DATA
// =========================

function handleMessage(data) {
  const v = data?.vehicle;
  if (!v || !v.position || !v.trip) return;

  const route = ROUTES[data.route_code];
  if (!route) return; // skip unknown routes — no more grey dots

  const id = v.vehicle?.id || data.id;
  const lat = Number(v.position.latitude);
  const lng = Number(v.position.longitude);
  if (!id || !Number.isFinite(lat) || !Number.isFinite(lng)) return;

  const ts = parseInt(v.timestamp, 10) || 0;
  if (ts && Date.now() / 1000 - ts > STALE_SECONDS) return;

  const existing = vehicles[id];

  if (!existing) {
    createVehicle(id, route, data, [lng, lat], ts);
  } else {
    if (ts && existing.timestamp && ts <= existing.timestamp) return; // out-of-order/duplicate

    existing.timestamp = ts;
    existing.lastSeen = Date.now();
    existing.data = data;

    if (existing.routeCode !== String(data.route_code)) {
      existing.routeCode = String(data.route_code);
      existing.el.dataset.route = data.route_code;
      styleMarker(existing.el, route);
    }

    animateTo(existing, [lng, lat]);
    existing.popup.setHTML(popupHtml(id, route, data));
  }

  if (selectedId === id) updateCard(id);
  setUpdateTime();
}

function setUpdateTime() {
  const div = document.getElementById("update-time");
  if (!div) return;
  div.textContent = `Updated at ${new Date().toLocaleTimeString()}`;
  div.style.fontSize = "12px";
}

// =========================
// TRAIN CARD
// =========================

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function updateCard(id) {
  const vehicle = vehicles[id];
  if (!vehicle) return;

  const route = ROUTES[vehicle.routeCode];
  const v = vehicle.data.vehicle;

  setText("trainId", id);
  setText("train-headsign", `Metro ${route.name}`);
  setText("train-route", `Trip ${v.trip?.tripId ?? "—"}`);
  setText("nextStop", v.stopId ?? "—");
  setText("trainSpeed", v.position?.speed != null ? `${Math.round(v.position.speed * 2.23694)} mph` : "—");
  setText("trainSchedule", v.trip?.scheduleRelationship ?? "—");
  setText("trainAdherence", "—");

  const badge = document.querySelector("#trainInfoCard .route-badge");
  if (badge) {
    badge.textContent = route.letter;
    badge.style.background = route.color;
  }
}

// =========================
// GTFS-REALTIME FEEDS (served by our backend, see gtfsrt.js)
// =========================

async function getJson(url) {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${url} returned ${res.status}`);
  return body;
}

async function pollVehicles() {
  try {
    const feed = await getJson(VEHICLES_URL);
    for (const entity of feed.entity || []) {
      handleMessage({ ...entity, route_code: entity.vehicle?.trip?.routeId });
    }
    setUpdateTime();
    updateVehicleCount();
    const rail = agencies.find((a) => a.id === "lametro-rail");
    if (rail) markAgencyStatus(rail, String(rail.count));
  } catch (err) {
    console.error("Vehicle feed error:", err);
    const rail = agencies.find((a) => a.id === "lametro-rail");
    if (rail) markAgencyStatus(rail, "No live data");
  }
}

// =========================
// SERVICE ALERTS
// =========================

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function translated(t) {
  const list = t?.translation || [];
  return (list.find((x) => !x.language || x.language.startsWith("en")) || list[0])?.text || "";
}

function isActive(alert, nowSec) {
  const periods = alert.activePeriod || [];
  if (!periods.length) return true;
  return periods.some((p) => (!p.start || Number(p.start) <= nowSec) && (!p.end || Number(p.end) >= nowSec));
}

function alertHtml(agency, a) {
  const routeIds = [...new Set((a.informedEntity || []).map((ie) => ie.routeId).filter(Boolean))];
  const badges = routeIds
    .map((r) => {
      if (agency.id === "lametro-rail" && ROUTES[r]) {
        return `<img src="${ROUTES[r].icon}" alt="${ROUTES[r].name}" title="${ROUTES[r].name}" width="20" height="20">`;
      }
      const info = routeInfo(agency.id, r);
      const label = info?.short_name || info?.long_name || r;
      return `<span class="route-chip" style="background:${info?.color || agency.color}">${escapeHtml(label)}</span>`;
    })
    .join("");
  const desc = translated(a.descriptionText);
  return `
    <div class="alert-item border-bottom py-2">
      <div class="d-flex flex-wrap align-items-center gap-1 mb-1">
        <span class="agency-chip" style="--agency-color:${agency.color}">${escapeHtml(agency.name)}</span>${badges}
      </div>
      <strong class="d-block">${escapeHtml(translated(a.headerText))}</strong>
      ${desc ? `<p class="small mb-0">${escapeHtml(desc)}</p>` : ""}
    </div>`;
}

async function loadAlerts() {
  const list = document.getElementById("alerts-list");
  if (!list) return;
  const shown = enabledAgencies().filter((a) => a.alerts);
  if (!shown.length) {
    list.innerHTML = `<p class="text-muted small mb-0">No agencies with alerts are turned on.</p>`;
    return;
  }

  const nowSec = Date.now() / 1000;
  const results = await Promise.allSettled(shown.map((a) => getJson(`/api/gtfsrt/${a.id}/alerts`)));
  const html = [];
  let failed = 0;
  results.forEach((r, i) => {
    if (r.status !== "fulfilled") {
      failed++;
      return;
    }
    for (const e of r.value.entity || []) {
      if (e.alert && isActive(e.alert, nowSec)) html.push(alertHtml(shown[i], e.alert));
    }
  });

  if (html.length) list.innerHTML = html.join("");
  else if (failed === shown.length) list.innerHTML = `<p class="text-muted small mb-0">Alerts unavailable right now.</p>`;
  else list.innerHTML = `<p class="text-muted small mb-0">No active alerts.</p>`;
}

// =========================
// AGENCIES: route lines + stops (static GTFS) and live vehicles (GTFS-RT)
// =========================

// Metro Rail is drawn with the icon markers above; every other agency's
// vehicles go in a GeoJSON layer, which stays fast with hundreds of buses.
const DEFAULT_OFF = new Set(["lametro-bus"]); // ~2,000 buses: opt in
const STORAGE_KEY = "metrogo.agencies";
let agencies = []; // from /api/map/agencies, plus { enabled, loaded, routes: Map, count }

function enabledAgencies() {
  return agencies.filter((a) => a.enabled);
}

function routeInfo(agencyId, routeId) {
  const agency = agencies.find((a) => a.id === agencyId);
  if (!agency?.routes || routeId == null) return null;
  // Some realtime feeds drop the "-13201" style suffix that static route_ids carry.
  return agency.routes.get(String(routeId)) || agency.routes.get(String(routeId).split("-")[0]) || null;
}

function saveEnabled() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(agencies.map((a) => [a.id, a.enabled]))));
  } catch {
    // private mode: ignore
  }
}

function loadEnabled() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
  } catch {
    return {};
  }
}

const emptyFC = () => ({ type: "FeatureCollection", features: [] });

// Add the agency's sources and layers the first time it is turned on.
async function loadAgencyLayers(agency) {
  if (agency.loaded) return;
  agency.loaded = true;
  const id = agency.id;
  const isRail = id === "lametro-rail" || id === "metrolink";

  map.addSource(`routes-${id}`, { type: "geojson", data: emptyFC() });
  map.addSource(`stops-${id}`, { type: "geojson", data: emptyFC() });
  map.addSource(`vehicles-${id}`, { type: "geojson", data: emptyFC() });

  // Rail lines draw above bus lines; everything draws below the LAX overlay's points.
  const before = map.getLayer("lax-points") ? "lax-points" : undefined;
  map.addLayer(
    {
      id: `routes-${id}`,
      type: "line",
      source: `routes-${id}`,
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": ["get", "color"],
        "line-width": isRail
          ? ["interpolate", ["linear"], ["zoom"], 8, 2, 13, 4, 16, 7]
          : ["interpolate", ["linear"], ["zoom"], 8, 0.6, 13, 2, 16, 4],
        "line-opacity": isRail ? 0.9 : 0.6
      }
    },
    before
  );
  map.addLayer(
    {
      id: `stops-${id}`,
      type: "circle",
      source: `stops-${id}`,
      minzoom: isRail ? 10 : 14,
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, isRail ? 3 : 2, 16, isRail ? 6 : 4],
        "circle-color": "#ffffff",
        "circle-stroke-color": agency.color,
        "circle-stroke-width": isRail ? 2 : 1.5
      }
    },
    before
  );
  if (id !== "lametro-rail") {
    map.addLayer({
      id: `vehicles-${id}`,
      type: "circle",
      source: `vehicles-${id}`,
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 3, 12, 5, 16, 9],
        "circle-color": ["get", "color"],
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 1.5
      }
    });
    if (map.getStyle().glyphs) map.addLayer({
      id: `vehicle-labels-${id}`,
      type: "symbol",
      source: `vehicles-${id}`,
      minzoom: 13,
      layout: {
        "text-field": ["get", "label"],
        "text-size": 11,
        "text-offset": [0, 1.2],
        "text-anchor": "top",
        // Same font stack the Carto Positron basemap uses, so its glyph server has it.
        "text-font": ["Montserrat Medium", "Open Sans Bold", "Noto Sans Regular", "HanWangHeiLight Regular", "NanumBarunGothic Regular"]
      },
      paint: { "text-color": "#111827", "text-halo-color": "#ffffff", "text-halo-width": 1.5 }
    });
    map.on("click", `vehicles-${id}`, (e) => showVehiclePopup(agency, e));
    map.on("mouseenter", `vehicles-${id}`, () => (map.getCanvas().style.cursor = "pointer"));
    map.on("mouseleave", `vehicles-${id}`, () => (map.getCanvas().style.cursor = ""));
  }
  map.on("click", `stops-${id}`, (e) => {
    const p = e.features[0].properties;
    new maplibregl.Popup({ offset: 8 })
      .setLngLat(e.lngLat)
      .setHTML(`<strong>${escapeHtml(p.name)}</strong><br><small>${escapeHtml(agency.name)} · ${escapeHtml(p.code || p.stop_id)}</small>`)
      .addTo(map);
  });

  try {
    const routes = await getJson(`/api/gtfs/${id}/routes.geojson`);
    agency.routes = new Map(routes.features.map((f) => [String(f.properties.route_id), f.properties]));
    for (const f of routes.features) {
      const short = String(f.properties.route_id).split("-")[0];
      if (!agency.routes.has(short)) agency.routes.set(short, f.properties);
    }
    map.getSource(`routes-${id}`).setData(routes);
    map.getSource(`stops-${id}`).setData(await getJson(`/api/gtfs/${id}/stops.geojson`));
  } catch (err) {
    console.error(`${agency.name} map data error:`, err);
    agency.routes = agency.routes || new Map();
    markAgencyStatus(agency, "Lines unavailable");
  }
}

function setAgencyVisible(agency, visible) {
  const v = visible ? "visible" : "none";
  for (const layer of ["routes", "stops", "vehicles", "vehicle-labels"]) {
    if (map.getLayer(`${layer}-${agency.id}`)) map.setLayoutProperty(`${layer}-${agency.id}`, "visibility", v);
  }
  if (agency.id === "lametro-rail") {
    for (const id in vehicles) vehicles[id].el.style.display = visible ? "" : "none";
  }
}

function showVehiclePopup(agency, e) {
  const p = e.features[0].properties;
  const speed = p.speed !== "" && p.speed != null ? `${Math.round(Number(p.speed) * 2.23694)} mph` : "—";
  const time = p.timestamp ? new Date(Number(p.timestamp) * 1000).toLocaleTimeString() : "—";
  new maplibregl.Popup({ offset: 10 })
    .setLngLat(e.features[0].geometry.coordinates)
    .setHTML(
      `<div class="vehicle-popup">
        <span class="route-chip" style="background:${p.color}">${escapeHtml(p.label || "?")}</span>
        <strong>${escapeHtml(p.route_name)}</strong><br>
        <small>${escapeHtml(agency.name)} · Vehicle ${escapeHtml(p.vehicle)}</small><br>
        <small>Speed: ${speed} · Data from ${time}</small>
      </div>`
    )
    .addTo(map);
}

async function pollAgency(agency) {
  if (!agency.enabled || !agency.vehicles) return;
  if (agency.id === "lametro-rail") return pollVehicles();
  try {
    const feed = await getJson(`/api/gtfsrt/${agency.id}/vehicles`);
    const nowSec = Date.now() / 1000;
    const features = [];
    for (const e of feed.entity || []) {
      const v = e.vehicle;
      const lat = Number(v?.position?.latitude);
      const lng = Number(v?.position?.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;
      const ts = Number(v.timestamp) || 0;
      if (ts && nowSec - ts > 10 * 60) continue; // parked or stale
      const info = routeInfo(agency.id, v.trip?.routeId);
      features.push({
        type: "Feature",
        properties: {
          color: info?.color || agency.color,
          label: info?.short_name || v.trip?.routeId || "",
          route_name: info?.long_name || info?.short_name || (v.trip?.routeId ? `Route ${v.trip.routeId}` : "Not in service"),
          vehicle: v.vehicle?.label || v.vehicle?.id || e.id,
          speed: v.position.speed ?? "",
          timestamp: ts
        },
        geometry: { type: "Point", coordinates: [lng, lat] }
      });
    }
    map.getSource(`vehicles-${agency.id}`)?.setData({ type: "FeatureCollection", features });
    agency.count = features.length;
    markAgencyStatus(agency, `${features.length}`);
    updateVehicleCount();
    setUpdateTime();
  } catch (err) {
    console.error(`${agency.name} vehicles error:`, err);
    markAgencyStatus(agency, "No live data");
  }
}

function pollAll() {
  for (const agency of enabledAgencies()) pollAgency(agency);
}

function updateVehicleCount() {
  const rail = agencies.find((a) => a.id === "lametro-rail");
  if (rail) rail.count = Object.keys(vehicles).length;
  const total = enabledAgencies().reduce((sum, a) => sum + (a.count || 0), 0);
  setText("vehicle-count", String(total));
}

function markAgencyStatus(agency, text) {
  const el = document.querySelector(`[data-agency-status="${agency.id}"]`);
  if (el) el.textContent = text;
}

async function toggleAgency(agency, on) {
  agency.enabled = on;
  saveEnabled();
  if (on) {
    await loadAgencyLayers(agency);
    setAgencyVisible(agency, true);
    pollAgency(agency);
  } else {
    setAgencyVisible(agency, false);
    markAgencyStatus(agency, "");
  }
  updateVehicleCount();
  loadAlerts();
}

function renderAgencyControls() {
  const list = document.getElementById("agency-list");
  if (!list) return;
  list.innerHTML = agencies
    .map(
      (a) => `
      <li>
        <label class="agency-toggle">
          <input type="checkbox" data-agency="${a.id}" ${a.enabled ? "checked" : ""}>
          <span class="agency-swatch" style="background:${a.color}"></span>
          <span class="agency-name">${escapeHtml(a.name)}</span>
          <span class="agency-status" data-agency-status="${a.id}">${a.vehicles ? "" : "No live key"}</span>
        </label>
      </li>`
    )
    .join("");
  list.addEventListener("change", (e) => {
    const agency = agencies.find((a) => a.id === e.target.dataset.agency);
    if (agency) toggleAgency(agency, e.target.checked);
  });
}

async function initAgencies() {
  try {
    agencies = await getJson("/api/map/agencies");
  } catch (err) {
    console.error("Agency list error:", err);
    agencies = [];
  }
  const saved = loadEnabled();
  for (const a of agencies) a.enabled = saved[a.id] ?? !DEFAULT_OFF.has(a.id);
  renderAgencyControls();
  // On phones the header shares the screen with the alerts sheet: start collapsed.
  if (window.matchMedia("(max-width: 768px)").matches) document.querySelector(".agencies")?.removeAttribute("open");
  for (const a of enabledAgencies()) loadAgencyLayers(a);
  pollAll();
  loadAlerts();
}

// =========================
// LAX OVERLAY
// =========================

function addLaxLayer() {
  map.addSource("lax", {
    type: "geojson",
    data: "/public/data/LAX.geojson" // served from /public/data/LAX.geojson
  });

  // Polygons (terminals, airfield, etc.)
  map.addLayer({
    id: "lax-fill",
    type: "fill",
    source: "lax",
    filter: ["==", ["geometry-type"], "Polygon"],
    paint: {
      "fill-color": ["coalesce", ["get", "fill"], "#6b7280"],
      "fill-opacity": 0.25
    }
  });

  map.addLayer({
    id: "lax-outline",
    type: "line",
    source: "lax",
    filter: ["in", ["geometry-type"], ["literal", ["Polygon", "LineString"]]],
    paint: {
      "line-color": ["coalesce", ["get", "stroke"], "#374151"],
      "line-width": ["interpolate", ["linear"], ["zoom"], 10, 1, 15, 3]
    }
  });

  // Points (stops, labels, etc.)
  map.addLayer({
    id: "lax-points",
    type: "circle",
    source: "lax",
    filter: ["==", ["geometry-type"], "Point"],
    paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 3, 15, 6],
      "circle-color": ["coalesce", ["get", "marker-color"], "#111827"],
      "circle-stroke-color": "#fff",
      "circle-stroke-width": 1.5
    }
  });

  // Popup with the feature's name on click
  map.on("click", "lax-points", (e) => {
    const p = e.features[0].properties;
    new maplibregl.Popup({ offset: 8 })
      .setLngLat(e.lngLat)
      .setHTML(`<strong>${p.name ?? p.Name ?? "LAX"}</strong>`)
      .addTo(map);
  });
  map.on("mouseenter", "lax-points", () => (map.getCanvas().style.cursor = "pointer"));
  map.on("mouseleave", "lax-points", () => (map.getCanvas().style.cursor = ""));
}
// =========================
// START
// =========================

const map = initMap();
map.on("load", () => {
  addLaxLayer();
  initAgencies();
  setInterval(pollAll, VEHICLE_POLL_MS);
  setInterval(pruneVehicles, 15000);
  setInterval(loadAlerts, ALERT_POLL_MS);
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) pollAll();
});
