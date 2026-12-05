// Map data from the prebuilt static files: scripts/build_static.py turns a tiny
// fixture GTFS zip into data/<agency>/ for every agency but OCTA.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { buildStaticData } from "./helpers/static-data.js";

const dataDir = await buildStaticData(["octa"]);

const realFetch = globalThis.fetch;
let fetches = 0;
globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("http://127.0.0.1")) return realFetch(input, init);
    fetches++;
    return new Response("offline", { status: 503 });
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
    await rm(dataDir, { recursive: true, force: true });
});

async function get(route) {
    const res = await realFetch(base + route, { signal: AbortSignal.timeout(5000) });
    return { status: res.status, headers: res.headers, body: await res.json() };
}

const readData = async (agency, file) => JSON.parse(await readFile(path.join(dataDir, agency, file), "utf8"));

test("the build script writes one folder per agency", async () => {
    const routes = await readData("foothill", "routes.json");
    assert.equal(routes.agency, "foothill");
    assert.equal(routes.name, "Foothill Transit");
    assert.match(routes.generated, /^\d{4}-\d\d-\d\dT/);
    // Headsign per direction: trip_headsign, else the last stop of the trip.
    assert.deepEqual(routes.routes.R1, { short: "1", long: "Main St", desc: "", type: 3, color: "#FF0000", text: "#FFFFFF", to: { 0: "Union Station Platform" } });
    assert.equal(routes.routes.R2.color, "#00843D"); // no route_color: agency color

    const stops = await readData("foothill", "stops.json");
    // Served stops only, platforms folded into their station, entrances dropped.
    assert.deepEqual(stops.stops, [
        ["B1", "Main / 1st", 34.01, -118.01, ["R1"], 0, "101"],
        ["B2", "Main / 2nd", 34.02, -118.02, ["R1"], 0, "102"],
        ["ST", "Union Station", 34.056, -118.234, ["R1"], 1, ""],
    ]);
    assert.deepEqual(stops.platforms, { P1: "ST" });
    assert.deepEqual(stops.aliases, { 101: "B1", 102: "B2" });
});

test("routes.geojson has one line per route and direction, using the most-used shape", async () => {
    const { status, headers, body } = await get("/api/gtfs/lametro-rail/routes.geojson");
    assert.equal(status, 200);
    assert.match(headers.get("cache-control"), /s-maxage=86400/);
    assert.equal(body.type, "FeatureCollection");
    const lines = body.features.map((f) => [f.properties.route_id, f.geometry.coordinates.length]);
    // R1 direction 0 uses shA (2 trips) over shB (1 trip); bus routes come before rail.
    assert.deepEqual(lines, [["R1", 3], ["R1", 2], ["R2", 2]]);
    // Points are ordered by shape_pt_sequence and rounded to 5 decimals.
    assert.deepEqual(body.features[0].geometry.coordinates, [[-118.1, 34.1], [-118, 34], [-118.1, 34.1]]);
});

test("feeds without shapes get a line through the stops of the longest trip", async () => {
    const { body } = await get("/api/gtfs/metrolink/routes.geojson");
    // Only t1 (R1, direction 0) has stop_times; its platform P1 is drawn at its station.
    assert.deepEqual(
        body.features.map((f) => [f.properties.route_id, f.geometry.coordinates]),
        [["R1", [[-118.01, 34.01], [-118.02, 34.02], [-118.234, 34.056]]]]
    );
});

test("route colors come from the feed, with the agency color as fallback", async () => {
    const { body } = await get("/api/gtfs/lametro-rail/routes.geojson");
    const byRoute = Object.fromEntries(body.features.map((f) => [f.properties.route_id, f.properties]));
    assert.equal(byRoute.R1.color, "#FF0000");
    assert.equal(byRoute.R1.short_name, "1");
    assert.equal(byRoute.R1.route_type, 3);
    assert.equal(byRoute.R2.color, "#0072BC");
    assert.equal(byRoute.R2.long_name, "Gold Line");
});

test("stops.geojson has stations and standalone stops", async () => {
    const { status, body } = await get("/api/gtfs/lametro-rail/stops.geojson");
    assert.equal(status, 200);
    assert.deepEqual(
        body.features.map((f) => [f.properties.stop_id, f.properties.station, f.properties.code]),
        [["B1", false, "101"], ["B2", false, "102"], ["ST", true, ""]]
    );
    assert.deepEqual(body.features[2].geometry.coordinates, [-118.234, 34.056]);
});

test("static data is read from disk, never downloaded", async () => {
    await get("/api/gtfs/foothill/routes.geojson");
    await get("/api/gtfs/foothill/stops.geojson");
    assert.equal(fetches, 0);
});

test("unknown agencies and layers answer 404, agencies not built yet 503", async () => {
    assert.equal((await get("/api/gtfs/nope/routes.geojson")).status, 404);
    assert.equal((await get("/api/gtfs/foothill/trips.geojson")).status, 404);
    const octa = await get("/api/gtfs/octa/routes.geojson");
    assert.equal(octa.status, 503);
    assert.match(octa.body.error, /build_static/);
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
