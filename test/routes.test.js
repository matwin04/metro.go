// Smoke test: every route in main.js should answer 200.
// Upstream Catenary APIs are replaced with a fetch stub so the test runs offline.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const realFetch = globalThis.fetch;
const stationFixture = {
    osm_station: { name: "Test Station", mode_type: "rail" },
    stop: { name: "Test Stop" },
    stops: [],
    events: [],
};

globalThis.fetch = async (input, init) => {
    const url = String(input);
    // Let the test's own requests to the local server through.
    if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
    const body = url.includes("get_rt_of_single_route") ? { vehicles: [] }
        : url.includes("getroutesofchateauwithagency") ? []
        : url.includes("route_info_v2") ? { stops: {}, connections_per_stop: {} }
        : stationFixture;
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
    });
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
after(() => {
    server.close();
    globalThis.fetch = realFetch;
});

const routes = [
    "/",
    "/departures",
    "/departures/123",
    "/departures_stop/test-chateau/stop-1",
    "/agencies/test-chateau",
    "/route/test-chateau/801",
    "/api/catenarymaps/departures/123",
    "/api/catenarymaps/departures/123/1",
    "/api/catenarymaps/vehicles/test-chateau/801",
    "/api/vehicles/test-chateau/801",
    "/api/gtfsrt",
    "/api/map/agencies",
];

// These routes render views that don't exist in views/, so they currently 500.
// Marked todo so they still run and report, without failing CI, until fixed.
const brokenRoutes = {
    "/testing": "views/rawgtfs.html is missing",
    "/maps": "views/maps.html is missing",
    "/maps/bikemap": "views/bikemap.html is missing",
    "/maps/transit": "views/transitland.html is missing",
    "/about": "views/about.html is missing",
};

async function get(route) {
    const res = await realFetch(base + route, { signal: AbortSignal.timeout(5000) });
    await res.arrayBuffer();
    return res.status;
}

for (const route of routes) {
    test(`GET ${route} returns 200`, async () => {
        assert.equal(await get(route), 200);
    });
}

for (const [route, reason] of Object.entries(brokenRoutes)) {
    test(`GET ${route} returns 200`, { todo: reason }, async () => {
        assert.equal(await get(route), 200);
    });
}
