// Map data from static GTFS: a tiny fixture zip stands in for every agency's feed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const fixture = await readFile(new URL("./fixtures/mini-gtfs.zip", import.meta.url));
const cacheDir = await mkdtemp(path.join(os.tmpdir(), "metrogo-test-"));
process.env.GTFS_CACHE_DIR = cacheDir;

const realFetch = globalThis.fetch;
let downloads = 0;
globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
    if (url.includes("octa.net")) return new Response("down", { status: 503, statusText: "Service Unavailable" });
    downloads++;
    return new Response(fixture, { status: 200 });
};

const { default: app } = await import("../main.js");

let server;
let base;
before(async () => {
    await new Promise((resolve) => {
        server = app.listen(0, "127.0.0.1", resolve);
    });
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    server.close();
    globalThis.fetch = realFetch;
    await rm(cacheDir, { recursive: true, force: true });
});

async function get(route) {
    const res = await realFetch(base + route, { signal: AbortSignal.timeout(5000) });
    return { status: res.status, headers: res.headers, body: await res.json() };
}

test("routes.geojson has one line per route and direction, using the most-used shape", async () => {
    const { status, headers, body } = await get("/api/gtfs/lametro-rail/routes.geojson");
    assert.equal(status, 200);
    assert.match(headers.get("cache-control"), /s-maxage=86400/);
    assert.equal(body.type, "FeatureCollection");
    const lines = body.features.map((f) => [f.properties.route_id, f.geometry.coordinates.length]);
    // R1 direction 0 uses shA (2 trips) over shB (1 trip); bus routes come before rail.
    assert.deepEqual(lines, [["R1", 3], ["R1", 2], ["R2", 2]]);
    // Points are ordered by shape_pt_sequence and rounded to 5 decimals.
    assert.deepEqual(body.features[0].geometry.coordinates[1], [-118, 34]);
});

test("route colors come from the feed, with the agency color as fallback", async () => {
    const { body } = await get("/api/gtfs/lametro-rail/routes.geojson");
    const byRoute = Object.fromEntries(body.features.map((f) => [f.properties.route_id, f.properties]));
    assert.equal(byRoute.R1.color, "#FF0000");
    assert.equal(byRoute.R1.short_name, "1");
    assert.equal(byRoute.R2.color, "#0072BC");
    assert.equal(byRoute.R2.long_name, "Gold Line");
});

test("stops.geojson keeps stations and standalone stops, not platforms or entrances", async () => {
    const { status, body } = await get("/api/gtfs/lametro-rail/stops.geojson");
    assert.equal(status, 200);
    assert.deepEqual(
        body.features.map((f) => [f.properties.stop_id, f.properties.station]),
        [["ST", true], ["B1", false], ["B2", false]]
    );
    assert.equal(body.features[0].properties.name, "Union Station");
});

test("each feed is downloaded once and then served from cache", async () => {
    const before = downloads;
    await get("/api/gtfs/foothill/routes.geojson");
    await get("/api/gtfs/foothill/stops.geojson");
    assert.equal(downloads - before, 1);
});

test("unknown agencies and layers answer 404, upstream failures 502", async () => {
    assert.equal((await get("/api/gtfs/nope/routes.geojson")).status, 404);
    assert.equal((await get("/api/gtfs/foothill/trips.geojson")).status, 404);
    assert.equal((await get("/api/gtfs/octa/routes.geojson")).status, 502);
});

test("/api/map/agencies lists every agency with live-feed availability", async () => {
    delete process.env.SWIFTLY_API_KEY;
    delete process.env.METROLINK_API_KEY;
    const { status, body } = await get("/api/map/agencies");
    assert.equal(status, 200);
    const byId = Object.fromEntries(body.map((a) => [a.id, a]));
    assert.deepEqual(Object.keys(byId), ["lametro-rail", "lametro-bus", "metrolink", "foothill", "pasadena", "octa"]);
    assert.equal(byId["lametro-rail"].vehicles, true); // Swiftly key committed in configs/keys.json
    assert.equal(byId.metrolink.vehicles, false); // no Metrolink key
    assert.equal(byId.metrolink.alerts, true); // public alerts feed
    assert.equal(byId.foothill.vehicles, true);
    assert.equal(byId.octa.alerts, false);
});
