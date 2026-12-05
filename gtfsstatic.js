// gtfsstatic.js
// Static GTFS for each agency, loaded with node-gtfs (https://github.com/BlinkTagInc/node-gtfs)
// into one SQLite database per agency. Used for the map's route lines and
// stops, and for the vehicle panel (trip headsigns, stop names, schedules).
//
// Databases live in the OS temp dir (the only writable place on Vercel) and
// are rebuilt after a day. stop_times.txt is imported only when it is small
// enough: LA Metro Bus's is ~300 MB, too big for a serverless temp dir, so
// its panel relies on GTFS-realtime trip updates for the upcoming stops.
import { importGtfs, openDb, closeDb, getRoutes, getTrips, getShapes, getStops, getStoptimes } from "gtfs";
import StreamZip from "node-stream-zip";
import { randomUUID } from "node:crypto";
import { rename, rm, stat, writeFile } from "node:fs/promises";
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

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Import stop_times.txt only up to this uncompressed size.
const MAX_STOP_TIMES_BYTES = 80 * 1024 * 1024;
// Files the app never reads; skipping them keeps imports fast and small.
const ALWAYS_EXCLUDE = ["calendar_dates", "fare_attributes", "fare_rules", "transfers", "frequencies", "feed_info"];

const cacheDir = () => process.env.GTFS_CACHE_DIR || os.tmpdir();
const dbs = new Map(); // agency -> { at, promise<{ db, hasStopTimes }> }
const mapData = new Map(); // agency -> { db, data }

export class StaticFeedError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

const round = (n) => Math.round(Number(n) * 1e5) / 1e5;

function hexColor(value, fallback) {
    return /^[0-9a-f]{6}$/i.test(value || "") ? `#${value.toUpperCase()}` : fallback;
}

async function download(url, file) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: ${res.status} ${res.statusText}`);
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
}

async function stopTimesSize(zipFile) {
    const zip = new StreamZip.async({ file: zipFile });
    try {
        const entry = Object.values(await zip.entries()).find((e) => path.basename(e.name) === "stop_times.txt");
        return entry ? entry.size : 0;
    } finally {
        await zip.close();
    }
}

// Imports a GTFS zip into a new SQLite file with node-gtfs.
export async function importZip(zipFile, sqlitePath) {
    const includeStopTimes = (await stopTimesSize(zipFile)) <= MAX_STOP_TIMES_BYTES;
    const tmpPath = `${sqlitePath}.${randomUUID()}.tmp`;
    try {
        await importGtfs({
            sqlitePath: tmpPath,
            verbose: false,
            ignoreErrors: true,
            ignoreDuplicates: true,
            agencies: [{ path: zipFile, exclude: includeStopTimes ? ALWAYS_EXCLUDE : [...ALWAYS_EXCLUDE, "stop_times"] }],
        });
        closeDb(openDb({ sqlitePath: tmpPath }));
        await rename(tmpPath, sqlitePath);
    } catch (err) {
        await rm(tmpPath, { force: true });
        throw err;
    }
}

async function loadDb(agencyId) {
    const feed = STATIC_FEEDS[agencyId];
    const sqlitePath = path.join(cacheDir(), `gtfs-${agencyId}.sqlite`);
    let fresh = false;
    try {
        fresh = Date.now() - (await stat(sqlitePath)).mtimeMs < MAX_AGE_MS;
    } catch {
        // not imported yet
    }
    if (!fresh) {
        const zipFile = path.join(cacheDir(), `gtfs-${agencyId}-${randomUUID()}.zip`);
        try {
            await download(feed.url, zipFile);
            await importZip(zipFile, sqlitePath);
        } finally {
            await rm(zipFile, { force: true });
        }
    }
    const db = openDb({ sqlitePath });
    const hasStopTimes = db.prepare("SELECT 1 FROM stop_times LIMIT 1").get() !== undefined;
    return { db, hasStopTimes };
}

// The agency's node-gtfs database, imported on first use and refreshed daily.
export async function getDb(agencyId) {
    if (!STATIC_FEEDS[agencyId]) throw new StaticFeedError(`Unknown agency "${agencyId}"`, 404);
    const hit = dbs.get(agencyId);
    if (hit && Date.now() - hit.at < MAX_AGE_MS) return hit.promise;
    if (hit) hit.promise.then(({ db }) => closeDb(db)).catch(() => {});
    const promise = loadDb(agencyId);
    dbs.set(agencyId, { at: Date.now(), promise });
    promise.catch(() => dbs.delete(agencyId));
    return promise;
}

// Route lines (most-used shape per route + direction) and stops as GeoJSON.
export function buildMapData(db, defaultColor = "#555555") {
    const opts = { db };
    const routes = new Map(getRoutes({}, [], [], opts).map((r) => [r.route_id, r]));

    const shapeUse = new Map(); // "route|dir" -> Map(shape_id -> count)
    for (const t of getTrips({}, ["route_id", "direction_id", "shape_id"], [], opts)) {
        if (!t.shape_id || !routes.has(t.route_id)) continue;
        const key = `${t.route_id}|${t.direction_id ?? 0}`;
        const counts = shapeUse.get(key) || new Map();
        counts.set(t.shape_id, (counts.get(t.shape_id) || 0) + 1);
        shapeUse.set(key, counts);
    }
    const shapeRoute = new Map();
    for (const [key, counts] of shapeUse) {
        shapeRoute.set([...counts].sort((a, b) => b[1] - a[1])[0][0], key.split("|")[0]);
    }

    const points = new Map();
    if (shapeRoute.size) {
        const rows = getShapes(
            { shape_id: [...shapeRoute.keys()] },
            ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"],
            [["shape_id", "ASC"], ["shape_pt_sequence", "ASC"]],
            opts
        );
        for (const s of rows) {
            const list = points.get(s.shape_id) || [];
            const lng = round(s.shape_pt_lon);
            const lat = round(s.shape_pt_lat);
            const last = list[list.length - 1];
            if (!last || last[0] !== lng || last[1] !== lat) list.push([lng, lat]);
            points.set(s.shape_id, list);
        }
    }

    const routeFeatures = [];
    for (const [shapeId, coords] of points) {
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
    // Bus lines first, so rail is drawn on top of them.
    routeFeatures.sort((a, b) => (b.properties.route_type === 3) - (a.properties.route_type === 3));

    // Stations, plus stops that don't belong to a station.
    const stopFeatures = [];
    const stopFields = ["stop_id", "stop_code", "stop_name", "stop_lat", "stop_lon", "location_type", "parent_station"];
    for (const s of getStops({}, stopFields, [], opts)) {
        const type = Number(s.location_type || 0);
        if (type > 1 || (type === 0 && s.parent_station)) continue;
        if (!Number.isFinite(s.stop_lat) || !Number.isFinite(s.stop_lon)) continue;
        stopFeatures.push({
            type: "Feature",
            properties: { stop_id: s.stop_id, name: s.stop_name || "", code: s.stop_code || "", station: type === 1 },
            geometry: { type: "Point", coordinates: [round(s.stop_lon), round(s.stop_lat)] },
        });
    }

    return {
        routes: { type: "FeatureCollection", features: routeFeatures },
        stops: { type: "FeatureCollection", features: stopFeatures },
    };
}

export async function getMapData(agencyId) {
    const { db } = await getDb(agencyId);
    const hit = mapData.get(agencyId);
    if (hit && hit.db === db) return hit.data;
    const data = buildMapData(db, STATIC_FEEDS[agencyId].color);
    mapData.set(agencyId, { db, data });
    return data;
}

function findRoute(db, routeId) {
    if (routeId == null) return null;
    const exact = getRoutes({ route_id: String(routeId) }, [], [], { db })[0];
    if (exact) return exact;
    // Some realtime feeds drop the "-13201" style suffix static route_ids carry.
    return getRoutes({}, [], [], { db }).find((r) => r.route_id.split("-")[0] === String(routeId)) || null;
}

// Static details for one trip: route, trip and (when imported) its stop_times.
export async function getTripStatic(agencyId, tripId, routeId) {
    const { db, hasStopTimes } = await getDb(agencyId);
    const trip = tripId ? getTrips({ trip_id: String(tripId) }, [], [], { db })[0] || null : null;
    const route = findRoute(db, trip?.route_id ?? routeId);
    const stopTimes =
        hasStopTimes && trip
            ? getStoptimes(
                  { trip_id: trip.trip_id },
                  ["stop_id", "stop_sequence", "arrival_time", "departure_time"],
                  [["stop_sequence", "ASC"]],
                  { db }
              )
            : [];
    return { db, route, trip, stopTimes, hasStopTimes };
}

export function getStopNames(db, stopIds) {
    const ids = [...new Set(stopIds.filter(Boolean).map(String))];
    if (!ids.length) return new Map();
    return new Map(getStops({ stop_id: ids }, ["stop_id", "stop_name"], [], { db }).map((s) => [s.stop_id, s.stop_name]));
}
