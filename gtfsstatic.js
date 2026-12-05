// gtfsstatic.js
// Route lines and stops for the map, parsed from each agency's static GTFS feed.
// Only routes, trips, shapes and stops are read (never the huge stop_times.txt).
// Results are cached in memory and in the OS temp dir for a day, and the API
// sends CDN cache headers, so each feed is downloaded and parsed rarely.
import StreamZip from "node-stream-zip";
import { parse } from "csv-parse";
import { randomUUID } from "node:crypto";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Static GTFS URLs from Transitland's feed registry / the agencies' sites.
// `color` is used for routes with no route_color in the feed.
export const STATIC_FEEDS = {
    "lametro-rail": {
        name: "LA Metro Rail",
        url: "https://gitlab.com/LACMTA/gtfs_rail/raw/master/gtfs_rail.zip",
        color: "#0072BC",
    },
    "lametro-bus": {
        name: "LA Metro Bus",
        url: "https://gitlab.com/LACMTA/gtfs_bus/raw/master/gtfs_bus.zip",
        color: "#E16710",
    },
    metrolink: {
        name: "Metrolink",
        url: "https://metrolinktrains.com/globalassets/about/gtfs/gtfs.zip",
        color: "#0F4C81",
    },
    foothill: {
        name: "Foothill Transit",
        url: "https://foothilltransit.rideralerts.com/myStop/GTFS-Zip.ashx",
        color: "#00843D",
    },
    pasadena: {
        name: "Pasadena Transit",
        url: "https://rt.pasadenatransit.net/rtt/public/resource/gtfs.zip",
        color: "#6D2077",
    },
    octa: {
        name: "OCTA",
        url: "https://www.octa.net/current/google_transit.zip",
        color: "#0067B1",
    },
};

const CACHE_MS = 24 * 60 * 60 * 1000;
const cacheDir = () => process.env.GTFS_CACHE_DIR || os.tmpdir();
const memory = new Map(); // agency -> { at, promise }

const round = (n) => Math.round(Number(n) * 1e5) / 1e5;

function hexColor(value, fallback) {
    return /^[0-9a-f]{6}$/i.test(value || "") ? `#${value.toUpperCase()}` : fallback;
}

async function eachRow(zip, name, fn) {
    const entry = Object.values(await zip.entries()).find((e) => path.basename(e.name) === name);
    if (!entry) return false;
    const parser = (await zip.stream(entry.name)).pipe(
        parse({ columns: true, bom: true, skip_empty_lines: true, relax_column_count: true, trim: true })
    );
    for await (const row of parser) fn(row);
    return true;
}

// Parses a GTFS zip on disk into { routes, stops } GeoJSON FeatureCollections.
export async function parseGtfsZip(file, defaultColor = "#555555") {
    const zip = new StreamZip.async({ file });
    try {
        const routes = new Map();
        await eachRow(zip, "routes.txt", (r) => routes.set(r.route_id, r));

        // Most-used shape for each route + direction: one clean line per direction.
        const shapeUse = new Map(); // "route|dir" -> Map(shape_id -> count)
        await eachRow(zip, "trips.txt", (t) => {
            if (!t.shape_id || !routes.has(t.route_id)) return;
            const key = `${t.route_id}|${t.direction_id || "0"}`;
            const counts = shapeUse.get(key) || new Map();
            counts.set(t.shape_id, (counts.get(t.shape_id) || 0) + 1);
            shapeUse.set(key, counts);
        });
        const shapeRoute = new Map(); // shape_id -> route_id
        for (const [key, counts] of shapeUse) {
            const best = [...counts].sort((a, b) => b[1] - a[1])[0][0];
            shapeRoute.set(best, key.split("|")[0]);
        }

        const points = new Map(); // shape_id -> [[seq, lng, lat]]
        await eachRow(zip, "shapes.txt", (s) => {
            if (!shapeRoute.has(s.shape_id)) return;
            const list = points.get(s.shape_id) || [];
            list.push([Number(s.shape_pt_sequence), round(s.shape_pt_lon), round(s.shape_pt_lat)]);
            points.set(s.shape_id, list);
        });

        const routeFeatures = [];
        for (const [shapeId, list] of points) {
            list.sort((a, b) => a[0] - b[0]);
            const coords = [];
            for (const [, lng, lat] of list) {
                const last = coords[coords.length - 1];
                if (!last || last[0] !== lng || last[1] !== lat) coords.push([lng, lat]);
            }
            if (coords.length < 2) continue;
            const r = routes.get(shapeRoute.get(shapeId));
            routeFeatures.push({
                type: "Feature",
                properties: {
                    route_id: r.route_id,
                    short_name: r.route_short_name || "",
                    long_name: r.route_long_name || "",
                    route_type: Number(r.route_type),
                    color: hexColor(r.route_color, defaultColor),
                    text_color: hexColor(r.route_text_color, "#FFFFFF"),
                },
                geometry: { type: "LineString", coordinates: coords },
            });
        }

        // Stations, plus stops that don't belong to a station.
        const stopFeatures = [];
        await eachRow(zip, "stops.txt", (s) => {
            const type = Number(s.location_type || 0);
            if (type > 1 || (type === 0 && s.parent_station)) return;
            const lat = round(s.stop_lat);
            const lng = round(s.stop_lon);
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
            stopFeatures.push({
                type: "Feature",
                properties: { stop_id: s.stop_id, name: s.stop_name || "", code: s.stop_code || "", station: type === 1 },
                geometry: { type: "Point", coordinates: [lng, lat] },
            });
        });

        // Bus lines first, so rail is drawn on top of them.
        routeFeatures.sort((a, b) => (b.properties.route_type === 3) - (a.properties.route_type === 3));

        return {
            routes: { type: "FeatureCollection", features: routeFeatures },
            stops: { type: "FeatureCollection", features: stopFeatures },
        };
    } finally {
        await zip.close();
    }
}

async function download(url, file) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: ${res.status} ${res.statusText}`);
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
}

async function build(agencyId) {
    const feed = STATIC_FEEDS[agencyId];
    const cacheFile = path.join(cacheDir(), `gtfs-map-${agencyId}.json`);
    try {
        const info = await stat(cacheFile);
        if (Date.now() - info.mtimeMs < CACHE_MS) return JSON.parse(await readFile(cacheFile, "utf8"));
    } catch {
        // no cached copy yet
    }

    const zipFile = path.join(cacheDir(), `gtfs-${agencyId}-${randomUUID()}.zip`);
    try {
        await download(feed.url, zipFile);
        const data = await parseGtfsZip(zipFile, feed.color);
        await writeFile(cacheFile, JSON.stringify(data)).catch(() => {});
        return data;
    } finally {
        await rm(zipFile, { force: true });
    }
}

export class StaticFeedError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

export async function getMapData(agencyId) {
    if (!STATIC_FEEDS[agencyId]) throw new StaticFeedError(`Unknown agency "${agencyId}"`, 404);
    const hit = memory.get(agencyId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.promise;
    const promise = build(agencyId);
    memory.set(agencyId, { at: Date.now(), promise });
    promise.catch(() => memory.delete(agencyId));
    return promise;
}

export function clearMapCache() {
    memory.clear();
}
