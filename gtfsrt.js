// gtfsrt.js
// Live data from the agencies' official GTFS-realtime feeds, decoded with
// node-gtfs-realtime (https://github.com/BlinkTagInc/node-gtfs-realtime).
//
// API keys come from environment variables (see .env.example):
//   SWIFTLY_API_KEY   LA Metro rail + bus feeds (Swiftly, "Authorization" header)
//   METROLINK_API_KEY Metrolink vehicles + trip updates ("X-Api-Key" header)
import gtfsRealtime from "gtfs-realtime";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const swiftly = (agencyKey) => ({
    keyEnv: "SWIFTLY_API_KEY",
    header: "Authorization",
    urls: {
        vehicles: `https://api.goswift.ly/real-time/${agencyKey}/gtfs-rt-vehicle-positions`,
        trips: `https://api.goswift.ly/real-time/${agencyKey}/gtfs-rt-trip-updates`,
        alerts: `https://api.goswift.ly/real-time/${agencyKey}/gtfs-rt-alerts`,
    },
});

// Official feed URLs:
// LA Metro: Swiftly (https://goswift.ly/realtime-api-key), as listed by Transitland
// Metrolink: https://metrolinktrains.com/about/gtfs/gtfs-rt-access
export const AGENCIES = {
    "lametro-rail": { name: "LA Metro Rail", ...swiftly("lametro-rail") },
    "lametro-bus": { name: "LA Metro Bus", ...swiftly("lametro") },
    metrolink: {
        name: "Metrolink",
        keyEnv: "METROLINK_API_KEY",
        header: "X-Api-Key",
        urls: {
            vehicles: "https://metrolink-gtfsrt.gbsdigital.us/feed/gtfsrt-vehicles",
            trips: "https://metrolink-gtfsrt.gbsdigital.us/feed/gtfsrt-trips",
            // Metrolink's alerts feed is public and needs no key.
            alerts: "https://cdn.simplifytransit.com/metrolink/alerts/service-alerts.pb",
        },
        noKey: ["alerts"],
    },
};

export const FEED_TYPES = ["vehicles", "trips", "alerts"];

// Catenary chateau ids (used in /route/:chateau/:route_id) -> GTFS-RT agency.
export function agencyForRoute(chateau, routeId) {
    if (chateau === "metrolinktrains") return "metrolink";
    if (chateau === "metro~losangeles") {
        // LA Metro rail lines are routes 801-899; everything else is bus.
        return /^8\d\d$/.test(String(routeId)) ? "lametro-rail" : "lametro-bus";
    }
    return null;
}

export class FeedError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

// Swiftly and Metrolink refresh every few seconds to 30s; caching for 10s keeps
// us well inside their rate limits when many browsers poll at once.
const CACHE_MS = 10_000;
const cache = new Map(); // "agency:type" -> { at, promise }

export function clearCache() {
    cache.clear();
}

async function download(url, headers) {
    // node-gtfs-realtime writes the decoded feed to a JSON file; use a unique
    // temp file (the only writable place on Vercel) and read it back.
    const output = path.join(os.tmpdir(), `gtfsrt-${randomUUID()}.json`);
    try {
        await gtfsRealtime({
            url,
            header: Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
            output,
            logFunction: () => {},
        });
        return JSON.parse(await readFile(output, "utf8"));
    } finally {
        await rm(output, { force: true });
    }
}

export async function getFeed(agencyId, type) {
    const agency = AGENCIES[agencyId];
    if (!agency) throw new FeedError(`Unknown agency "${agencyId}"`, 404);
    const url = agency.urls[type];
    if (!url) throw new FeedError(`Unknown feed "${type}"`, 404);

    const headers = {};
    if (!agency.noKey?.includes(type)) {
        const key = process.env[agency.keyEnv];
        if (!key) throw new FeedError(`${agency.keyEnv} is not set`, 503);
        headers[agency.header] = key;
    }

    const cacheKey = `${agencyId}:${type}`;
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.promise;

    const promise = download(url, headers);
    cache.set(cacheKey, { at: Date.now(), promise });
    promise.catch(() => cache.delete(cacheKey));
    return promise;
}

// Vehicles on one route, each joined with its trip update so we know the delay.
// Shape matches what the route page already renders:
// { vehicle_positions: { [id]: { position, vehicle, trip: { trip_id, route_id, delay } } } }
export async function getRouteVehicles(agencyId, routeId) {
    const [vehicles, trips] = await Promise.all([
        getFeed(agencyId, "vehicles"),
        getFeed(agencyId, "trips").catch(() => ({ entity: [] })),
    ]);

    const delayByTrip = new Map();
    for (const e of trips.entity || []) {
        const tu = e.tripUpdate;
        if (!tu?.trip?.tripId) continue;
        const next = (tu.stopTimeUpdate || []).find((s) => s.arrival?.delay != null || s.departure?.delay != null);
        const delay = tu.delay ?? next?.arrival?.delay ?? next?.departure?.delay ?? null;
        delayByTrip.set(tu.trip.tripId, delay);
    }

    const vehicle_positions = {};
    for (const e of vehicles.entity || []) {
        const v = e.vehicle;
        if (!v?.position || String(v.trip?.routeId) !== String(routeId)) continue;
        const id = v.vehicle?.id || e.id;
        vehicle_positions[id] = {
            position: v.position,
            vehicle: v.vehicle || { id },
            timestamp: v.timestamp,
            stop_id: v.stopId,
            trip: {
                trip_id: v.trip.tripId,
                route_id: v.trip.routeId,
                delay: delayByTrip.get(v.trip.tripId) ?? null,
            },
        };
    }

    return { source: "gtfs-rt", agency: agencyId, vehicle_positions };
}
