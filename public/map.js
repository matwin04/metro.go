// =========================
// MetroGO! live map (Leaflet)
// Route lines + stops: static GTFS via node-gtfs (/api/gtfs/...)
// Vehicles, predictions, alerts: GTFS-realtime (/api/gtfsrt/..., /api/vehicle/..., /api/stop/...)
// =========================

const ICON_BASE = "https://lacmta.github.io/metro-iconography/";

// Metro Rail lines get their official round letter icons.
const ROUTES = {
  801: { name: "A Line", letter: "A", color: "#0072BC", icon: ICON_BASE + "Service_ALine.svg" },
  802: { name: "B Line", letter: "B", color: "#EB131B", icon: ICON_BASE + "Service_BLine.svg" },
  803: { name: "C Line", letter: "C", color: "#58A738", icon: ICON_BASE + "Service_CLine.svg" },
  804: { name: "E Line", letter: "E", color: "#FDB913", icon: ICON_BASE + "Service_ELine2.svg" },
  805: { name: "D Line", letter: "D", color: "#A05DA5", icon: ICON_BASE + "Service_DLine.svg" },
  807: { name: "K Line", letter: "K", color: "#E56DB1", icon: ICON_BASE + "Service_KLine.svg" }
};

const VEHICLE_POLL_MS = 15000;
const ALERT_POLL_MS = 60000;
const PANEL_POLL_MS = 15000;
const STALE_SECONDS = 10 * 60; // hide vehicles not heard from in this long
const MAX_STOPS_DRAWN = 4000;
const DEFAULT_OFF = new Set(["lametro-bus"]); // ~2,000 buses: opt in
const STORAGE_KEY = "metrogo.agencies";

// =========================
// HELPERS
// =========================

async function getJson(url) {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${url} returned ${res.status}`);
  return body;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

const clock = (sec) => (sec ? new Date(sec * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "—");

function untilText(sec, nowSec) {
  if (!sec) return "—";
  const min = Math.round((sec - nowSec) / 60);
  return min <= 0 ? "Now" : `${min} min`;
}

function delayInfo(delay) {
  if (delay == null) return null;
  const min = Math.round(delay / 60);
  if (min === 0) return { text: "On time", cls: "on-time" };
  return min > 0 ? { text: `${min} min late`, cls: min >= 10 ? "very-late" : "late" } : { text: `${-min} min early`, cls: "early" };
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

const isRail = (routeType) => routeType != null && Number(routeType) !== 3;

// Line badge HTML, the same everywhere: Metro Rail icon, round rail badge, or square bus badge.
function lineBadge(agencyId, route, size = "md") {
  const metro = agencyId === "lametro-rail" && ROUTES[route?.route_id ?? route?.id];
  if (metro) return `<img class="line-icon line-${size}" src="${metro.icon}" alt="${metro.name}" title="${metro.name}">`;
  const label = route?.short_name || route?.long_name?.split(" ")[0] || route?.route_id || "?";
  const shape = isRail(route?.type ?? route?.route_type) ? "line-round" : "line-square";
  return `<span class="line-badge ${shape} line-${size}" style="background:${route?.color || "#555"};color:${route?.text_color || "#fff"}" title="${escapeHtml(route?.long_name || label)}">${escapeHtml(label)}</span>`;
}

function lineName(agencyId, route) {
  const metro = agencyId === "lametro-rail" && ROUTES[route?.route_id];
  if (metro) return metro.name;
  if (isRail(route?.type)) return route?.long_name || route?.short_name || "Train";
  return route?.short_name ? `Line ${route.short_name}` : route?.long_name || "Bus";
}

// =========================
// MAP
// =========================

const map = L.map("map", { zoomControl: false, preferCanvas: true }).setView([34.05, -118.25], 11);
L.control.zoom({ position: "bottomright" }).addTo(map);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
}).addTo(map);

map.createPane("routes").style.zIndex = 350;
map.createPane("stops").style.zIndex = 450;
const routeRenderer = L.canvas({ pane: "routes", padding: 0.3 });
const stopRenderer = L.canvas({ pane: "stops", padding: 0.3 });

// =========================
// AGENCIES
// =========================

let agencies = []; // from /api/map/agencies, plus layers + state

function enabledAgencies() {
  return agencies.filter((a) => a.enabled);
}

function routeInfo(agency, routeId) {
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

function markAgencyStatus(agency, text) {
  const el = document.querySelector(`[data-agency-status="${agency.id}"]`);
  if (el) el.textContent = text;
}

async function loadAgencyStatic(agency) {
  if (agency.staticLoaded) return;
  agency.staticLoaded = true;
  agency.routes = new Map();
  agency.stops = [];
  agency.routeLayer = L.layerGroup();
  agency.stopLayer = L.layerGroup();
  agency.vehicleLayer = L.layerGroup();
  agency.markers = new Map();
  if (agency.enabled) showAgencyLayers(agency, true);

  try {
    const routes = await getJson(`/api/gtfs/${agency.id}/routes.geojson`);
    for (const f of routes.features) {
      const p = f.properties;
      agency.routes.set(String(p.route_id), p);
      const short = String(p.route_id).split("-")[0];
      if (!agency.routes.has(short)) agency.routes.set(short, p);
    }
    const rail = agency.id === "lametro-rail" || agency.id === "metrolink";
    L.geoJSON(routes, {
      renderer: routeRenderer,
      pane: "routes",
      interactive: false,
      style: (f) => ({
        color: f.properties.color,
        weight: isRail(f.properties.route_type) || rail ? 5 : 3,
        opacity: isRail(f.properties.route_type) || rail ? 0.85 : 0.45
      })
    }).addTo(agency.routeLayer);

    const stops = await getJson(`/api/gtfs/${agency.id}/stops.geojson`);
    agency.stops = stops.features.map((f) => ({ ...f.properties, lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] }));
    agency.stopMinZoom = rail ? 12 : 15;
    drawStops();
  } catch (err) {
    console.error(`${agency.name} map data error:`, err);
    markAgencyStatus(agency, "Lines unavailable");
  }
}

function showAgencyLayers(agency, visible) {
  for (const layer of [agency.routeLayer, agency.stopLayer, agency.vehicleLayer]) {
    if (!layer) continue;
    if (visible) layer.addTo(map);
    else layer.remove();
  }
}

// Stops are drawn only for the visible area, and only zoomed in far enough.
function drawStops() {
  const bounds = map.getBounds().pad(0.2);
  const zoom = map.getZoom();
  for (const agency of agencies) {
    if (!agency.stopLayer) continue;
    agency.stopLayer.clearLayers();
    if (!agency.enabled || zoom < (agency.stopMinZoom ?? 99)) continue;
    let drawn = 0;
    for (const s of agency.stops) {
      if (drawn >= MAX_STOPS_DRAWN) break;
      if (!bounds.contains([s.lat, s.lng])) continue;
      drawn++;
      L.circleMarker([s.lat, s.lng], {
        renderer: stopRenderer,
        pane: "stops",
        radius: s.station ? 6 : zoom >= 17 ? 5 : 4,
        color: s.station ? "#111827" : "#6b7280",
        weight: s.station ? 2.5 : 1.5,
        fillColor: "#ffffff",
        fillOpacity: 1
      })
        .on("click", () => openStopPanel(agency.id, s.stop_id))
        .addTo(agency.stopLayer);
    }
  }
}
map.on("moveend", drawStops);

// =========================
// VEHICLES
// =========================

function vehicleIcon(agency, route, routeId) {
  const metro = agency.id === "lametro-rail" && ROUTES[route?.route_id ?? routeId];
  if (metro) {
    return L.divIcon({ className: "vehicle-marker", html: `<img class="vehicle-rail-icon" src="${metro.icon}" alt="${metro.name}">`, iconSize: [30, 30] });
  }
  const label = route?.short_name || String(routeId ?? "").split("-")[0] || "•";
  const shape = isRail(route?.route_type) ? "vehicle-round" : "vehicle-square";
  const html = `<span class="vehicle-badge ${shape}" style="background:${route?.color || agency.color};color:${route?.text_color || "#fff"}">${escapeHtml(label.slice(0, 5))}</span>`;
  return L.divIcon({ className: "vehicle-marker", html, iconSize: null });
}

async function pollAgency(agency) {
  if (!agency.enabled || !agency.vehicles) return;
  try {
    const feed = await getJson(`/api/gtfsrt/${agency.id}/vehicles`);
    const nowSec = Date.now() / 1000;
    const seen = new Set();
    for (const e of feed.entity || []) {
      const v = e.vehicle;
      const lat = Number(v?.position?.latitude);
      const lng = Number(v?.position?.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;
      const ts = Number(v.timestamp) || 0;
      if (ts && nowSec - ts > STALE_SECONDS) continue;
      const id = String(v.vehicle?.id || e.id);
      const routeId = v.trip?.routeId;
      const route = routeInfo(agency, routeId);
      seen.add(id);

      let m = agency.markers.get(id);
      if (!m) {
        m = L.marker([lat, lng], { icon: vehicleIcon(agency, route, routeId), riseOnHover: true, keyboard: false });
        m.on("click", () => openVehiclePanel(agency.id, id));
        m.addTo(agency.vehicleLayer);
        agency.markers.set(id, m);
      } else {
        m.setLatLng([lat, lng]);
        if (m.routeId !== routeId) m.setIcon(vehicleIcon(agency, route, routeId));
      }
      m.routeId = routeId;
      m.setZIndexOffset(agency.id === "lametro-rail" || agency.id === "metrolink" ? 1000 : 0);
    }
    for (const [id, m] of agency.markers) {
      if (!seen.has(id)) {
        m.remove();
        agency.markers.delete(id);
      }
    }
    markAgencyStatus(agency, String(agency.markers.size));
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
  setText("vehicle-count", String(enabledAgencies().reduce((sum, a) => sum + (a.markers?.size || 0), 0)));
}

function setUpdateTime() {
  setText("update-time", `Updated at ${new Date().toLocaleTimeString()}`);
}

// =========================
// AGENCY TOGGLES
// =========================

async function toggleAgency(agency, on) {
  agency.enabled = on;
  saveEnabled();
  if (on) {
    await loadAgencyStatic(agency);
    showAgencyLayers(agency, true);
    pollAgency(agency);
  } else {
    showAgencyLayers(agency, false);
    markAgencyStatus(agency, agency.vehicles ? "" : "No live key");
  }
  drawStops();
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
  await Promise.all(enabledAgencies().map(loadAgencyStatic));
  pollAll();
  loadAlerts();
}

// =========================
// SERVICE ALERTS
// =========================

function alertHtml(agency, a) {
  const routeIds = [...new Set((a.informedEntity || []).map((ie) => ie.routeId).filter(Boolean))];
  const badges = routeIds
    .map((r) => {
      const info = routeInfo(agency, r);
      return lineBadge(agency.id, info ? { ...info, type: info.route_type } : { route_id: r, short_name: String(r).split("-")[0], color: agency.color }, "sm");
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
    if (r.status !== "fulfilled") return failed++;
    for (const e of r.value.entity || []) {
      if (e.alert && isActive(e.alert, nowSec)) html.push(alertHtml(shown[i], e.alert));
    }
  });
  if (html.length) list.innerHTML = html.join("");
  else if (failed === shown.length) list.innerHTML = `<p class="text-muted small mb-0">Alerts unavailable right now.</p>`;
  else list.innerHTML = `<p class="text-muted small mb-0">No active alerts.</p>`;
}

// =========================
// SIDE PANEL: station arrivals or vehicle trip
// =========================

let panel = null; // { kind, agencyId, id, timer }
let selectedMarker = null;

function panelEl() {
  return document.getElementById("sidepanel");
}

function closePanel() {
  if (panel) clearInterval(panel.timer);
  panel = null;
  selectedMarker?.getElement()?.classList.remove("is-selected");
  selectedMarker = null;
  panelEl().hidden = true;
}

function openPanel(kind, agencyId, id) {
  closePanel();
  const el = panelEl();
  el.hidden = false;
  el.innerHTML = `<div class="sp-loading">Loading…</div>`;
  panel = { kind, agencyId, id: String(id), timer: setInterval(refreshPanel, PANEL_POLL_MS) };
  if (kind === "vehicle") {
    selectedMarker = agencies.find((a) => a.id === agencyId)?.markers?.get(String(id)) || null;
    selectedMarker?.getElement()?.classList.add("is-selected");
  }
  refreshPanel();
}

const openStopPanel = (agencyId, stopId) => openPanel("stop", agencyId, stopId);
const openVehiclePanel = (agencyId, vehicleId) => openPanel("vehicle", agencyId, vehicleId);

async function refreshPanel() {
  if (!panel) return;
  const { kind, agencyId, id } = panel;
  const url = kind === "stop" ? `/api/stop/${encodeURIComponent(agencyId)}/${encodeURIComponent(id)}` : `/api/vehicle/${encodeURIComponent(agencyId)}/${encodeURIComponent(id)}`;
  try {
    const d = await getJson(url);
    if (panel?.id !== id) return;
    panelEl().innerHTML = kind === "stop" ? stopPanelHtml(d) : vehiclePanelHtml(d);
  } catch (err) {
    if (panel?.id !== id) return;
    panelEl().innerHTML = `
      <div class="sp-head"><div class="sp-heading"><h2 class="sp-title">${kind === "stop" ? "Stop" : "Vehicle"} ${escapeHtml(id)}</h2></div>
      <button type="button" class="sp-close" aria-label="Close">&times;</button></div>
      <p class="sp-empty">${escapeHtml(err.message)}</p>`;
  }
}

function agencyMark(agency) {
  const letter = agency.id.startsWith("lametro") ? "M" : agency.name[0];
  const bg = agency.id.startsWith("lametro") ? "#1f2937" : agency.color;
  return `<span class="sp-agency" style="background:${bg}">${escapeHtml(letter)}</span>`;
}

function stopPanelHtml(d) {
  const kind = d.stop.station ? "station" : "stop";
  const sub = `${d.agency.name} ${kind}${d.stop.code && d.stop.code !== d.stop.id ? ` · #${d.stop.code}` : ""}`;
  const rows = d.arrivals
    .map((a) => {
      const vehicleWord = isRail(a.route.type) ? "Car" : "Bus";
      const meta = [lineName(d.agency.id, a.route), a.vehicle ? `${vehicleWord} ${a.vehicle}` : null].filter(Boolean).join(" · ");
      return `
        <li class="sp-row">
          ${lineBadge(d.agency.id, a.route)}
          <div class="sp-row-main">
            <div class="sp-row-title">${a.headsign ? `To ${escapeHtml(a.headsign)}` : escapeHtml(lineName(d.agency.id, a.route))}</div>
            <div class="sp-row-sub">${escapeHtml(meta)}</div>
          </div>
          <div class="sp-row-time"><strong>${untilText(a.time, d.now)}</strong><small>${clock(a.time)}</small></div>
        </li>`;
    })
    .join("");
  return `
    <div class="sp-head">
      ${agencyMark(d.agency)}
      <div class="sp-heading">
        <h2 class="sp-title">${escapeHtml(d.stop.name)}</h2>
        <div class="sp-sub">${escapeHtml(sub)}</div>
      </div>
      <button type="button" class="sp-close" aria-label="Close">&times;</button>
    </div>
    ${d.lines.length ? `<div class="sp-lines">${d.lines.map((l) => lineBadge(d.agency.id, l)).join("")}</div>` : ""}
    <div class="sp-label">Next arrivals</div>
    ${
      rows
        ? `<ol class="sp-list">${rows}</ol>`
        : `<p class="sp-empty">${d.live ? "No arrivals predicted right now." : "Live predictions aren't available for this agency right now."}</p>`
    }
    <div class="sp-foot">${d.live ? `Predictions from ${escapeHtml(d.source)}` : ""}</div>`;
}

function vehiclePanelHtml(d) {
  const r = { ...d.route, route_id: d.route.id };
  const title = `${lineName(d.agency.id, r)}${d.trip.headsign ? ` to ${d.trip.headsign}` : ""}`;
  const sub = [r.type === 3 ? r.long_name : d.agency.name, `${d.vehicle.kind} ${d.vehicle.label}`].filter(Boolean).join(" · ");
  const next = d.next_stop;
  const status = delayInfo(next?.delay);
  const progress = d.progress.done != null && d.progress.total ? `${d.progress.done} of ${d.progress.total} stops done` : "—";
  const statusLabel = d.live ? "Live predictions" : d.schedule ? "Scheduled times" : "Location only";
  const statusCls = d.live ? status?.cls || "on-time" : "unknown";
  const rows = d.upcoming
    .map((s, i) => {
      const dl = delayInfo(s.delay);
      return `
        <li class="sp-row sp-stop${i === 0 ? " is-next" : ""}${s.skipped ? " is-skipped" : ""}" data-stop="${escapeHtml(s.stop_id || "")}">
          <span class="sp-stop-num">${i + 1}.</span>
          <div class="sp-row-main">
            <div class="sp-row-title">${escapeHtml(s.name)}</div>
            ${dl && dl.cls !== "on-time" ? `<div class="sp-row-sub sp-delay ${dl.cls}">${dl.text}</div>` : ""}
          </div>
          <div class="sp-row-time"><strong>${s.skipped ? "Skipped" : untilText(s.time, d.now)}</strong><small>${clock(s.time)}</small></div>
        </li>`;
    })
    .join("");
  return `
    <div class="sp-head" style="--route:${r.color}">
      ${lineBadge(d.agency.id, r, "lg")}
      <div class="sp-heading">
        <h2 class="sp-title">${escapeHtml(title)}</h2>
        <div class="sp-sub">${escapeHtml(sub)}</div>
      </div>
      <button type="button" class="sp-close" aria-label="Close">&times;</button>
    </div>
    <div class="sp-status ${statusCls}">
      <span class="sp-status-label">${statusLabel}</span>
      <span class="sp-status-detail">${d.live && status ? escapeHtml(status.text) : ""}</span>
    </div>
    <div class="sp-trip">
      <div class="sp-label">Current trip</div>
      <div class="sp-trip-name">${escapeHtml(r.desc || r.long_name || title)}</div>
      <div class="sp-row-sub">Trip ${escapeHtml(d.trip.id || "—")}</div>
    </div>
    <dl class="sp-meta">
      <div><dt>Progress</dt><dd title="${escapeHtml(progress)}">${escapeHtml(progress)}</dd></div>
      <div><dt>Started</dt><dd>${clock(d.trip.started)}</dd></div>
      <div><dt>Next stop</dt><dd title="${escapeHtml(next?.name || "")}">${next ? `${escapeHtml(next.name)} · ${untilText(next.time, d.now)}` : "—"}</dd></div>
      <div><dt>Speed</dt><dd>${d.vehicle.speed_mph != null ? `${d.vehicle.speed_mph} mph` : "—"}</dd></div>
      <div><dt>Stops left</dt><dd>${d.progress.left ?? "—"}</dd></div>
      <div><dt>Updated</dt><dd>${clock(d.vehicle.updated)}</dd></div>
    </dl>
    <div class="sp-label">Upcoming stops</div>
    ${rows ? `<ol class="sp-list">${rows}</ol>` : `<p class="sp-empty">No upcoming stops in the feed for this vehicle.</p>`}
    <div class="sp-foot">${d.live ? `Predictions from ${escapeHtml(agencies.find((a) => a.id === d.agency.id)?.source || d.agency.name)}` : ""}</div>`;
}

panelEl().addEventListener("click", (e) => {
  if (e.target.closest(".sp-close")) return closePanel();
  const stopRow = e.target.closest(".sp-stop[data-stop]");
  if (stopRow?.dataset.stop && panel) openStopPanel(panel.agencyId, stopRow.dataset.stop);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closePanel();
});

// =========================
// LAX OVERLAY
// =========================

function addLaxLayer() {
  fetch("/public/data/LAX.geojson")
    .then((r) => r.json())
    .then((data) => {
      L.geoJSON(data, {
        pane: "routes",
        style: (f) => ({
          color: f.properties.stroke || "#374151",
          weight: 1.5,
          fillColor: f.properties.fill || "#6b7280",
          fillOpacity: 0.2
        }),
        pointToLayer: (f, latlng) =>
          L.circleMarker(latlng, {
            pane: "stops",
            radius: 5,
            color: "#fff",
            weight: 1.5,
            fillColor: f.properties["marker-color"] || "#111827",
            fillOpacity: 1
          }),
        onEachFeature: (f, layer) => {
          const name = f.properties.name ?? f.properties.Name;
          if (name) layer.bindPopup(`<strong>${escapeHtml(name)}</strong>`);
        }
      }).addTo(map);
    })
    .catch((err) => console.error("LAX overlay error:", err));
}

// =========================
// START
// =========================

addLaxLayer();
initAgencies();
setInterval(pollAll, VEHICLE_POLL_MS);
setInterval(loadAlerts, ALERT_POLL_MS);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) pollAll();
});
