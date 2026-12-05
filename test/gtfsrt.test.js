// GTFS-realtime endpoints: upstream feeds are stubbed with real protobuf
// FeedMessages so the node-gtfs-realtime decode path runs end to end, offline.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import GtfsRealtimeBindings from "gtfs-realtime-bindings";

const { FeedMessage } = GtfsRealtimeBindings.transit_realtime;
const now = Math.floor(Date.now() / 1000);

function encode(entity) {
    const msg = FeedMessage.fromObject({
        header: { gtfsRealtimeVersion: "2.0", incrementality: "FULL_DATASET", timestamp: now },
        entity,
    });
    return FeedMessage.encode(msg).finish();
}

const feeds = {
    "lametro-rail/gtfs-rt-vehicle-positions": encode([
        {
            id: "v1",
            vehicle: {
                trip: { tripId: "t1", routeId: "801" },
                vehicle: { id: "1001", label: "A Line 1001" },
                position: { latitude: 34.05, longitude: -118.25, speed: 10 },
                stopId: "80101",
                timestamp: now,
            },
        },
        {
            id: "v2",
            vehicle: {
                trip: { tripId: "t2", routeId: "802" },
                vehicle: { id: "2002" },
                position: { latitude: 34.1, longitude: -118.3 },
                timestamp: now,
            },
        },
    ]),
    "lametro-rail/gtfs-rt-trip-updates": encode([
        {
            id: "tu1",
            tripUpdate: {
                trip: { tripId: "t1", routeId: "801" },
                stopTimeUpdate: [{ stopId: "80102", arrival: { delay: 180, time: now + 300 } }],
            },
        },
    ]),
    "lametro-rail/gtfs-rt-alerts": encode([
        {
            id: "a1",
            alert: {
                informedEntity: [{ routeId: "801" }],
                headerText: { translation: [{ text: "A Line delays", language: "en" }] },
            },
        },
    ]),
    "FeedLabel=Foothill&FeedType=VehiclePositions": encode([
        {
            id: "f1",
            vehicle: {
                trip: { tripId: "ft1", routeId: "486" },
                vehicle: { id: "2401" },
                position: { latitude: 34.07, longitude: -117.9 },
                timestamp: now,
            },
        },
    ]),
    "metrolink/alerts/service-alerts.pb": encode([
        { id: "m1", alert: { headerText: { translation: [{ text: "Metrolink alert" }] } } },
    ]),
};

const realFetch = globalThis.fetch;
const requests = [];
globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
    requests.push({ url, headers: init?.headers || {} });
    const key = Object.keys(feeds).find((k) => url.endsWith(k));
    if (!key) return new Response("not found", { status: 404, statusText: "Not Found" });
    return new Response(feeds[key], { status: 200 });
};

process.env.SWIFTLY_API_KEY = "test-swiftly-key";
delete process.env.METROLINK_API_KEY;

const { default: app } = await import("../main.js");
const { clearCache } = await import("../gtfsrt.js");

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
beforeEach(() => {
    clearCache();
    requests.length = 0;
});

async function get(route) {
    const res = await realFetch(base + route, { signal: AbortSignal.timeout(5000) });
    return { status: res.status, body: await res.json() };
}

test("vehicle positions are decoded from the Swiftly feed with the API key", async () => {
    const { status, body } = await get("/api/gtfsrt/lametro-rail/vehicles");
    assert.equal(status, 200);
    assert.equal(body.entity.length, 2);
    assert.equal(body.entity[0].vehicle.trip.routeId, "801");
    assert.equal(body.entity[0].vehicle.position.latitude.toFixed(2), "34.05");
    assert.equal(requests[0].url, "https://api.goswift.ly/real-time/lametro-rail/gtfs-rt-vehicle-positions");
    assert.equal(requests[0].headers.Authorization, "test-swiftly-key");
});

test("alerts are decoded", async () => {
    const { status, body } = await get("/api/gtfsrt/lametro-rail/alerts");
    assert.equal(status, 200);
    assert.equal(body.entity[0].alert.headerText.translation[0].text, "A Line delays");
});

test("feeds are cached between requests", async () => {
    await get("/api/gtfsrt/lametro-rail/vehicles");
    await get("/api/gtfsrt/lametro-rail/vehicles");
    assert.equal(requests.length, 1);
});

test("route vehicles are filtered by route and joined with trip update delays", async () => {
    const { status, body } = await get("/api/gtfsrt/lametro-rail/routes/801/vehicles");
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body.vehicle_positions), ["1001"]);
    assert.equal(body.vehicle_positions["1001"].trip.delay, 180);
    assert.equal(body.vehicle_positions["1001"].vehicle.label, "A Line 1001");
});

test("route page vehicles use GTFS-RT for LA Metro", async () => {
    const { status, body } = await get("/api/vehicles/metro~losangeles/801");
    assert.equal(status, 200);
    assert.equal(body.source, "gtfs-rt");
    assert.equal(body.agency, "lametro-rail");
});

test("a missing API key answers 503 without calling upstream", async () => {
    const { status, body } = await get("/api/gtfsrt/metrolink/vehicles");
    assert.equal(status, 503);
    assert.match(body.error, /METROLINK_API_KEY/);
    assert.equal(requests.length, 0);
});

test("Metrolink alerts are public and need no key", async () => {
    const { status, body } = await get("/api/gtfsrt/metrolink/alerts");
    assert.equal(status, 200);
    assert.equal(body.entity[0].alert.headerText.translation[0].text, "Metrolink alert");
    assert.equal(requests[0].headers["X-Api-Key"], undefined);
});

test("unknown agencies and feeds answer 404", async () => {
    assert.equal((await get("/api/gtfsrt/nope/vehicles")).status, 404);
    assert.equal((await get("/api/gtfsrt/lametro-rail/nope")).status, 404);
});

test("upstream failures answer 502", async () => {
    const { status } = await get("/api/gtfsrt/lametro-bus/vehicles");
    assert.equal(status, 502);
});

test("/api/gtfsrt lists agencies and whether keys are set", async () => {
    const { status, body } = await get("/api/gtfsrt");
    assert.equal(status, 200);
    const byId = Object.fromEntries(body.map((a) => [a.id, a]));
    assert.equal(byId["lametro-rail"].configured, true);
    assert.equal(byId.metrolink.configured, false);
});

test("Foothill Transit feeds need no key and route pages use them", async () => {
    const { status, body } = await get("/api/vehicles/foothilltransit/486");
    assert.equal(status, 200);
    assert.equal(body.agency, "foothill");
    assert.deepEqual(Object.keys(body.vehicle_positions), ["2401"]);
    const vp = requests.find((r) => r.url.includes("FeedType=VehiclePositions"));
    assert.equal(vp.url, "https://gtfs-rt.myavail.cloud/GtfsProtoBuf?FeedLabel=Foothill&FeedType=VehiclePositions");
    assert.deepEqual(vp.headers, {});
});

test("Pasadena Transit and OCTA are listed as configured without keys", async () => {
    const { body } = await get("/api/gtfsrt");
    const byId = Object.fromEntries(body.map((a) => [a.id, a]));
    assert.equal(byId.pasadena.configured, true);
    assert.equal(byId.octa.configured, true);
    assert.deepEqual(byId.octa.feeds, ["vehicles", "trips"]);
});

test("OCTA has no alerts feed", async () => {
    assert.equal((await get("/api/gtfsrt/octa/alerts")).status, 404);
});

test("the committed Swiftly key is used when the env var is unset", async () => {
    const saved = process.env.SWIFTLY_API_KEY;
    delete process.env.SWIFTLY_API_KEY;
    try {
        const { apiKey } = await import("../gtfsrt.js");
        const committed = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../configs/keys.json", import.meta.url), "utf8"));
        assert.ok(committed.SWIFTLY_API_KEY);
        assert.equal(apiKey("SWIFTLY_API_KEY"), committed.SWIFTLY_API_KEY);
        process.env.SWIFTLY_API_KEY = "override";
        assert.equal(apiKey("SWIFTLY_API_KEY"), "override");
    } finally {
        process.env.SWIFTLY_API_KEY = saved;
    }
});
