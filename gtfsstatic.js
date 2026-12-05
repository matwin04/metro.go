// gtfsstatic.js
// Static GTFS for each agency, read from the prebuilt files in data/<agency>/
// (routes.json, stops.json, lines.geojson). scripts/build_static.py makes them
// from each agency's GTFS zip, and a weekly GitHub Action rebuilds and commits
// them, so nothing is downloaded or imported at runtime.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// `color` is used for routes with no route_color, and for agencies whose
// data folder hasn't been built yet.
export const STATIC_FEEDS = {
    "lametro-rail": { name: "LA Metro Rail", color: "#0072BC" },
    "lametro-bus": { name: "LA Metro Bus", color: "#E16710" },
    metrolink: { name: "Metrolink", color: "#0F4C81" },
    foothill: { name: "Foothill Transit", color: "#00843D" },
    pasadena: { name: "Pasadena Transit", color: "#6D2077" },
    octa: { name: "OCTA", color: "#0067B1" },
};

const DEFAULT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "data");
const dataDir = () => process.env.GTFS_DATA_DIR || DEFAULT_DIR;

export class StaticFeedError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

const cache = new Map(); // `${dir}|${agency}` -> Promise<agency data>

async function readJson(file) {
    return JSON.parse(await readFile(file, "utf8"));
}

async function load(agencyId) {
    const folder = path.join(dataDir(), agencyId);
    let routesFile, stopsFile, lines;
    try {
        [routesFile, stopsFile, lines] = await Promise.all([
            readJson(path.join(folder, "routes.json")),
            readJson(path.join(folder, "stops.json")),
            readJson(path.join(folder, "lines.geojson")),
        ]);
    } catch (err) {
        if (err.code === "ENOENT") throw new StaticFeedError(`No static data for ${agencyId} yet (run scripts/build_static.py)`, 503);
        throw err;
    }

    const routes = new Map();
    const routesByShort = new Map(); // "720" -> route, for feeds that drop the "-13201" suffix
    for (const [id, r] of Object.entries(routesFile.routes)) {
        const route = { route_id: id, ...r };
        routes.set(id, route);
        const bare = id.split("-")[0];
        if (!routesByShort.has(bare)) routesByShort.set(bare, route);
    }

    const stops = new Map();
    const children = new Map(); // station -> platform ids
    for (const [id, name, lat, lng, routeIds, station, code] of stopsFile.stops) {
        stops.set(id, { id, name, lat, lng, routes: routeIds, station: Boolean(station), code: code || "" });
    }
    for (const [platform, station] of Object.entries(stopsFile.platforms || {})) {
        const list = children.get(station) || [];
        list.push(platform);
        children.set(station, list);
    }

    return {
        id: agencyId,
        name: routesFile.name || STATIC_FEEDS[agencyId].name,
        color: routesFile.color || STATIC_FEEDS[agencyId].color,
        generated: routesFile.generated || null,
        routes,
        routesByShort,
        stops,
        children,
        platforms: stopsFile.platforms || {},
        aliases: stopsFile.aliases || {},
        lines,
    };
}

// The agency's static data, read once per process.
export function getAgencyData(agencyId) {
    if (!STATIC_FEEDS[agencyId]) return Promise.reject(new StaticFeedError(`Unknown agency "${agencyId}"`, 404));
    const key = `${dataDir()}|${agencyId}`;
    if (!cache.has(key)) {
        const promise = load(agencyId);
        cache.set(key, promise);
        promise.catch(() => cache.delete(key));
    }
    return cache.get(key);
}

export function clearStaticCache() {
    cache.clear();
}

// ---------- lookups ----------

export function findRoute(data, routeId) {
    if (routeId == null) return null;
    const id = String(routeId);
    return data.routes.get(id) || data.routesByShort.get(id.split("-")[0]) || null;
}

// A stop by id, following aliases (stop codes, folded duplicates).
export function findStop(data, stopId) {
    if (stopId == null) return null;
    const id = String(stopId);
    return data.stops.get(id) || data.stops.get(data.aliases[id]) || null;
}

// The name riders know a stop by: platforms show their station's name.
export function stopName(data, stopId) {
    if (stopId == null) return null;
    const id = String(stopId);
    const stop = findStop(data, id) || findStop(data, data.platforms[id]);
    return stop?.name || null;
}

// Where a route's trips in one direction go, e.g. "Downtown Long Beach Station".
export function headsignFor(route, directionId) {
    if (!route?.to) return null;
    if (directionId != null && route.to[String(directionId)]) return route.to[String(directionId)];
    return null;
}

// Route fields as the API and map use them.
export function lineInfo(data, route) {
    if (!route) return null;
    return {
        route_id: route.route_id,
        short_name: route.short || "",
        long_name: route.long || "",
        desc: route.desc || "",
        type: route.type,
        color: route.color || data.color,
        text_color: route.text || "#FFFFFF",
    };
}

// ---------- map layers ----------

const mapData = new WeakMap(); // agency data -> { routes, stops } GeoJSON

function buildMapData(data) {
    const routes = {
        type: "FeatureCollection",
        features: data.lines.features
            .filter((f) => data.routes.has(f.properties.route_id))
            .map((f) => {
                const r = data.routes.get(f.properties.route_id);
                return {
                    type: "Feature",
                    properties: {
                        route_id: r.route_id,
                        short_name: r.short || "",
                        long_name: r.long || "",
                        route_type: r.type,
                        color: r.color || data.color,
                        text_color: r.text || "#FFFFFF",
                    },
                    geometry: f.geometry,
                };
            }),
    };
    const stops = {
        type: "FeatureCollection",
        features: [...data.stops.values()].map((s) => ({
            type: "Feature",
            properties: { stop_id: s.id, name: s.name, code: s.code, station: s.station },
            geometry: { type: "Point", coordinates: [s.lng, s.lat] },
        })),
    };
    return { routes, stops };
}

// Route lines and stops as GeoJSON for the map.
export async function getMapData(agencyId) {
    const data = await getAgencyData(agencyId);
    if (!mapData.has(data)) mapData.set(data, buildMapData(data));
    return mapData.get(data);
}
