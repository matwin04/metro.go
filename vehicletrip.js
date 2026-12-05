// vehicletrip.js
// Everything the map's side panels show: a vehicle's GTFS-realtime position
// and trip update, or a stop's next arrivals, joined with the prebuilt static
// data in data/<agency>/ (route names and colours, headsigns, stop names).
import { AGENCIES, FeedError, getFeed } from "./gtfsrt.js";
import { STATIC_FEEDS, findRoute, findStop, getAgencyData, headsignFor, lineInfo, stopName } from "./gtfsstatic.js";

const TIME_ZONE = "America/Los_Angeles"; // every agency on the map

// ---------- time helpers ----------

function tzOffsetMs(instant) {
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat("en-US", {
            timeZone: TIME_ZONE,
            hourCycle: "h23",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
        })
            .formatToParts(instant)
            .map((p) => [p.type, p.value])
    );
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    return asUtc - Math.floor(instant / 1000) * 1000;
}

// GTFS times count from "noon minus 12h" on the service date, and can pass 24:00.
export function serviceTimeToEpoch(serviceDate, gtfsTime) {
    if (!serviceDate || !gtfsTime) return null;
    const [h, m, s] = String(gtfsTime).split(":").map(Number);
    const y = Number(serviceDate.slice(0, 4));
    const mo = Number(serviceDate.slice(4, 6));
    const d = Number(serviceDate.slice(6, 8));
    const noonUtc = Date.UTC(y, mo - 1, d, 12);
    const noonLocal = noonUtc - tzOffsetMs(noonUtc);
    return Math.round((noonLocal - 12 * 3600_000) / 1000) + h * 3600 + m * 60 + (s || 0);
}

// ---------- realtime lookups ----------

const vehicleKey = (e) => String(e.vehicle?.vehicle?.id || e.id);

function eventTime(update) {
    const t = Number(update?.arrival?.time || update?.departure?.time);
    return t > 0 ? t : null;
}

function eventDelay(update) {
    const d = update?.arrival?.delay ?? update?.departure?.delay;
    return d == null ? null : Number(d);
}

// ---------- main ----------

async function staticData(agencyId) {
    try {
        return await getAgencyData(agencyId);
    } catch (err) {
        console.error(`Static data for ${agencyId} unavailable:`, err.message);
        return null;
    }
}

function fallbackLine(feed, routeId) {
    return { route_id: routeId ?? null, short_name: routeId ? String(routeId).split("-")[0] : "", long_name: "", desc: "", type: null, color: feed?.color || "#555555", text_color: "#FFFFFF" };
}

export async function getVehicleTrip(agencyId, vehicleId, nowMs = Date.now()) {
    const rt = AGENCIES[agencyId];
    if (!rt?.urls.vehicles) throw new FeedError(`Unknown agency "${agencyId}"`, 404);

    const vehicles = await getFeed(agencyId, "vehicles");
    const entity = (vehicles.entity || []).find((e) => e.vehicle && vehicleKey(e) === String(vehicleId));
    if (!entity) throw new FeedError(`Vehicle ${vehicleId} is not in the live feed right now`, 404);
    const v = entity.vehicle;
    const tripId = v.trip?.tripId || null;

    const trips = rt.urls.trips ? await getFeed(agencyId, "trips").catch(() => null) : null;
    const tu =
        (trips?.entity || [])
            .map((e) => e.tripUpdate)
            .find((u) => u && ((tripId && u.trip?.tripId === tripId) || (u.vehicle?.id && u.vehicle.id === v.vehicle?.id))) || null;

    const data = await staticData(agencyId);
    const feed = STATIC_FEEDS[agencyId];
    const nowSec = Math.floor(nowMs / 1000);

    // The trip update lists the stops still to come (agencies drop passed stops).
    const stops = (tu?.stopTimeUpdate || []).map((u, i) => ({
        stop_id: u.stopId || null,
        sequence: u.stopSequence != null ? Number(u.stopSequence) : i + 1,
        scheduled: null,
        time: eventTime(u),
        delay: eventDelay(u),
        skipped: u.scheduleRelationship === "SKIPPED",
    }));
    for (const s of stops) s.name = (data && stopName(data, s.stop_id)) || (s.stop_id ? `Stop ${s.stop_id}` : "Unknown stop");

    // Where is the vehicle along the trip?
    const currentSeq = v.currentStopSequence != null ? Number(v.currentStopSequence) : null;
    let nextIndex = -1;
    if (currentSeq != null) {
        nextIndex = stops.findIndex((s) => s.sequence >= currentSeq);
        if (nextIndex >= 0 && v.currentStatus === "STOPPED_AT" && nextIndex < stops.length - 1 && stops[nextIndex].time && stops[nextIndex].time < nowSec - 60) nextIndex++;
    }
    if (nextIndex < 0 && v.stopId) nextIndex = stops.findIndex((s) => s.stop_id === v.stopId);
    if (nextIndex < 0) nextIndex = stops.findIndex((s) => !s.skipped && s.time != null && s.time >= nowSec - 30);
    if (nextIndex < 0 && stops.length) nextIndex = 0;

    const upcoming = nextIndex >= 0 ? stops.slice(nextIndex) : [];
    const total = stops.length ? Math.max(...stops.map((s) => s.sequence)) : 0;
    const nextSeq = upcoming[0]?.sequence ?? null;
    const done = nextSeq != null ? Math.max(0, nextSeq - 1) : null;

    const routeId = v.trip?.routeId || tu?.trip?.routeId || null;
    const route = data && findRoute(data, routeId);
    const line = (data && lineInfo(data, route)) || fallbackLine(feed, routeId);
    const directionId = v.trip?.directionId ?? tu?.trip?.directionId ?? null;
    const startDate = tu?.trip?.startDate || v.trip?.startDate || null;
    const speed = v.position?.speed;

    return {
        agency: { id: agencyId, name: data?.name || feed?.name || rt.name, color: data?.color || feed?.color || "#555555" },
        vehicle: {
            id: vehicleKey(entity),
            label: v.vehicle?.label || v.vehicle?.id || entity.id,
            kind: line.type == null ? "Vehicle" : line.type === 3 ? "Bus" : "Train",
            lat: v.position?.latitude ?? null,
            lng: v.position?.longitude ?? null,
            bearing: v.position?.bearing ?? null,
            speed_mph: speed != null ? Math.round(Number(speed) * 2.23694) : null,
            updated: Number(v.timestamp) || null,
        },
        route: { id: line.route_id, short_name: line.short_name, long_name: line.long_name, desc: line.desc, color: line.color, text_color: line.text_color, type: line.type },
        trip: {
            id: tripId || tu?.trip?.tripId || null,
            headsign: headsignFor(route, directionId) || stops.at(-1)?.name || null,
            direction_id: directionId,
            started: serviceTimeToEpoch(startDate, tu?.trip?.startTime || v.trip?.startTime),
        },
        live: Boolean(tu),
        schedule: false,
        progress: { done, total: total || null, left: total && done != null ? Math.max(0, total - done) : upcoming.length || null },
        next_stop: upcoming[0] || null,
        upcoming,
        now: nowSec,
    };
}

// ---------- station / stop panel ----------

// Next arrivals at a stop (and its platforms), from the agency's live trip updates.
export async function getStopArrivals(agencyId, stopId, nowMs = Date.now(), limit = 12) {
    const feed = STATIC_FEEDS[agencyId];
    if (!feed) throw new FeedError(`Unknown agency "${agencyId}"`, 404);

    const data = await getAgencyData(agencyId);
    const stop = findStop(data, stopId);
    if (!stop) throw new FeedError(`Stop ${stopId} not found`, 404);
    // Realtime feeds may name the stop, one of its platforms, or an alias (stop code).
    const ids = new Set([stop.id, ...(data.children.get(stop.id) || [])]);
    for (const [alias, target] of Object.entries(data.aliases)) if (ids.has(target)) ids.add(alias);

    const rt = AGENCIES[agencyId];
    const nowSec = Math.floor(nowMs / 1000);
    const [trips, vehicles] = await Promise.all([
        rt?.urls.trips ? getFeed(agencyId, "trips").catch(() => null) : null,
        rt?.urls.vehicles ? getFeed(agencyId, "vehicles").catch(() => null) : null,
    ]);

    const vehicleByTrip = new Map();
    for (const e of vehicles?.entity || []) {
        if (e.vehicle?.trip?.tripId) vehicleByTrip.set(e.vehicle.trip.tripId, e.vehicle.vehicle?.label || e.vehicle.vehicle?.id || e.id);
    }

    const raw = [];
    for (const e of trips?.entity || []) {
        const tu = e.tripUpdate;
        if (!tu?.stopTimeUpdate?.length) continue;
        const u = tu.stopTimeUpdate.find((s) => ids.has(s.stopId));
        if (!u || u.scheduleRelationship === "SKIPPED") continue;
        const time = eventTime(u);
        if (!time || time < nowSec - 60) continue;
        raw.push({ tu, time, delay: eventDelay(u), lastStopId: tu.stopTimeUpdate.at(-1)?.stopId });
    }
    raw.sort((a, b) => a.time - b.time);

    const arrivals = raw.slice(0, limit).map((a) => {
        const tripId = a.tu.trip?.tripId;
        const route = findRoute(data, a.tu.trip?.routeId);
        return {
            trip_id: tripId || null,
            route: lineInfo(data, route) || fallbackLine(data, a.tu.trip?.routeId),
            headsign: headsignFor(route, a.tu.trip?.directionId) || stopName(data, a.lastStopId) || null,
            vehicle: a.tu.vehicle?.label || a.tu.vehicle?.id || vehicleByTrip.get(tripId) || null,
            time: a.time,
            delay: a.delay,
        };
    });

    const lines = stop.routes.map((id) => lineInfo(data, data.routes.get(id))).filter(Boolean);
    lines.sort((a, b) => String(a.short_name || a.long_name).localeCompare(String(b.short_name || b.long_name), undefined, { numeric: true }));

    return {
        agency: { id: agencyId, name: data.name, color: data.color },
        stop: { id: stop.id, code: stop.code, name: stop.name, station: stop.station, lat: stop.lat, lng: stop.lng },
        lines,
        arrivals,
        live: Boolean(trips),
        source: rt?.source || data.name,
        now: nowSec,
    };
}
