// Vehicle and station panels: prebuilt static data (from the fixture zip)
// joined with stubbed GTFS-realtime vehicle positions and trip updates.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import GtfsRealtimeBindings from "gtfs-realtime-bindings";
import { buildStaticData } from "./helpers/static-data.js";

const { FeedMessage } = GtfsRealtimeBindings.transit_realtime;
const now = Math.floor(Date.now() / 1000);
const encode = (entity) =>
    FeedMessage.encode(FeedMessage.fromObject({ header: { gtfsRealtimeVersion: "2.0", timestamp: now }, entity })).finish();

const dataDir = await buildStaticData();
process.env.SWIFTLY_API_KEY = "test-key";

const feeds = {
    "lametro-rail/gtfs-rt-vehicle-positions": encode([
        {
            id: "e1",
            vehicle: {
                trip: { tripId: "t1", routeId: "R1", directionId: 0 },
                vehicle: { id: "501", label: "Bus 501" },
                position: { latitude: 34.015, longitude: -118.015, speed: 10 },
                currentStopSequence: 2,
                stopId: "B2",
                timestamp: now - 15,
            },
        },
    ]),
    "lametro-rail/gtfs-rt-trip-updates": encode([
        {
            id: "tu1",
            tripUpdate: {
                trip: { tripId: "t1", routeId: "R1" },
                stopTimeUpdate: [
                    { stopSequence: 2, stopId: "B2", arrival: { time: now + 60, delay: 120 } },
                    { stopSequence: 3, stopId: "P1", arrival: { time: now + 600, delay: 180 } },
                ],
            },
        },
    ]),
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
    const key = Object.keys(feeds).find((k) => url.endsWith(k));
    if (key) return new Response(feeds[key], { status: 200 });
    return new Response("nope", { status: 404, statusText: "Not Found" });
};

const { default: app } = await import("../main.js");
const { serviceTimeToEpoch } = await import("../vehicletrip.js");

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
    const res = await realFetch(base + route, { signal: AbortSignal.timeout(15000) });
    return { status: res.status, body: await res.json() };
}

test("GTFS times are converted in Los Angeles time, past midnight too", () => {
    assert.equal(serviceTimeToEpoch("20261205", "08:00:00"), Date.UTC(2026, 11, 5, 16, 0) / 1000);
    assert.equal(serviceTimeToEpoch("20261205", "25:30:00"), Date.UTC(2026, 11, 6, 9, 30) / 1000);
    assert.equal(serviceTimeToEpoch("20260704", "08:00:00"), Date.UTC(2026, 6, 4, 15, 0) / 1000); // PDT
});

test("vehicle panel joins the live trip with the static route and stop names", async () => {
    const { status, body } = await get("/api/vehicle/lametro-rail/501");
    assert.equal(status, 200);
    assert.equal(body.vehicle.label, "Bus 501");
    assert.equal(body.vehicle.kind, "Bus");
    assert.equal(body.vehicle.speed_mph, 22);
    assert.equal(body.route.short_name, "1");
    assert.equal(body.route.color, "#FF0000");
    assert.equal(body.trip.id, "t1");
    assert.equal(body.trip.headsign, "Union Station Platform"); // the route's usual destination for direction 0
    assert.equal(body.live, true);
    assert.equal(body.schedule, false);
    assert.deepEqual(body.progress, { done: 1, total: 3, left: 2 });
    assert.equal(body.next_stop.name, "Main / 2nd");
    assert.deepEqual(
        body.upcoming.map((s) => [s.name, s.time - now, s.delay]),
        [["Main / 2nd", 60, 120], ["Union Station", 600, 180]] // platforms show their station's name
    );
});

test("a vehicle that isn't in the feed answers 404", async () => {
    const { status, body } = await get("/api/vehicle/lametro-rail/999");
    assert.equal(status, 404);
    assert.match(body.error, /999/);
});

test("station panel lists lines and next arrivals at its platforms", async () => {
    const { status, body } = await get("/api/stop/lametro-rail/ST");
    assert.equal(status, 200);
    assert.equal(body.stop.name, "Union Station");
    assert.equal(body.stop.station, true);
    assert.deepEqual(body.lines.map((l) => l.route_id), ["R1"]);
    assert.equal(body.arrivals.length, 1);
    const [a] = body.arrivals;
    assert.equal(a.route.short_name, "1");
    assert.equal(a.headsign, "Union Station"); // no direction in the update: its last stop
    assert.equal(a.vehicle, "Bus 501");
    assert.equal(a.time - now, 600);
    assert.equal(body.source, "Swiftly");
});

test("stops can be looked up by stop code", async () => {
    const { status, body } = await get("/api/stop/lametro-rail/102");
    assert.equal(status, 200);
    assert.equal(body.stop.id, "B2");
    assert.equal(body.stop.code, "102");
    assert.equal(body.arrivals[0].time - now, 60);
});

test("unknown stops answer 404", async () => {
    assert.equal((await get("/api/stop/lametro-rail/NOPE")).status, 404);
});
