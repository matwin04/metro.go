// vehicletrip.js
// Everything the map's vehicle panel shows for one vehicle: its GTFS-realtime
// position and trip update, joined with the static trip from node-gtfs.
import { AGENCIES, FeedError, getFeed } from "./gtfsrt.js";
import { getRoutes, getStops, getTrips } from "gtfs";
import { STATIC_FEEDS, getDb, getStopNames, getTripStatic } from "./gtfsstatic.js";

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

export function serviceDateFor(nowMs, daysBack = 0) {
    const local = new Date(nowMs + tzOffsetMs(nowMs) - daysBack * 86400_000);
    return local.toISOString().slice(0, 10).replaceAll("-", "");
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

    let st = null;
    try {
        st = await getTripStatic(agencyId, tripId || tu?.trip?.tripId, v.trip?.routeId || tu?.trip?.routeId);
    } catch (err) {
        console.error(`Static GTFS for ${agencyId} unavailable:`, err.message);
    }

    const nowSec = Math.floor(nowMs / 1000);
    const updates = tu?.stopTimeUpdate || [];
    const startDate = tu?.trip?.startDate || v.trip?.startDate || null;

    // Pick the service date: the feed's, or whichever of today/yesterday puts the trip nearest now.
    let serviceDate = startDate;
    if (!serviceDate && st?.stopTimes.length) {
        const first = st.stopTimes[0].departure_time || st.stopTimes[0].arrival_time;
        const last = st.stopTimes.at(-1).arrival_time || st.stopTimes.at(-1).departure_time;
        const distance = (date) => {
            const a = serviceTimeToEpoch(date, first);
            const b = serviceTimeToEpoch(date, last);
            return nowSec < a ? a - nowSec : nowSec > b ? nowSec - b : 0;
        };
        serviceDate = [serviceDateFor(nowMs), serviceDateFor(nowMs, 1)].sort((a, b) => distance(a) - distance(b))[0];
    }
    serviceDate ||= serviceDateFor(nowMs);

    // Build the stop list: the full schedule when we have stop_times, else the trip update's stops.
    let stops;
    if (st?.stopTimes.length) {
        let delay = null; // a delay carries forward to later stops until the next update
        stops = st.stopTimes.map((s) => {
            const scheduled = serviceTimeToEpoch(serviceDate, s.arrival_time || s.departure_time);
            const u = updates.find((x) => (x.stopSequence != null && Number(x.stopSequence) === s.stop_sequence) || (x.stopSequence == null && x.stopId === s.stop_id));
            if (u) delay = eventDelay(u) ?? (eventTime(u) && scheduled ? eventTime(u) - scheduled : delay);
            const time = (u && eventTime(u)) || (scheduled != null && delay != null ? scheduled + delay : scheduled);
            return {
                stop_id: s.stop_id,
                sequence: s.stop_sequence,
                scheduled,
                time,
                delay: u || delay != null ? delay : null,
                skipped: u?.scheduleRelationship === "SKIPPED",
            };
        });
    } else {
        stops = updates.map((u, i) => ({
            stop_id: u.stopId || null,
            sequence: u.stopSequence != null ? Number(u.stopSequence) : i + 1,
            scheduled: null,
            time: eventTime(u),
            delay: eventDelay(u),
            skipped: u.scheduleRelationship === "SKIPPED",
        }));
    }

    const names = st ? getStopNames(st.db, stops.map((s) => s.stop_id)) : new Map();
    for (const s of stops) s.name = names.get(s.stop_id) || (s.stop_id ? `Stop ${s.stop_id}` : "Unknown stop");

    // Where is the vehicle along the trip?
    const currentSeq = v.currentStopSequence != null ? Number(v.currentStopSequence) : null;
    let nextIndex = -1;
    if (currentSeq != null) {
        nextIndex = stops.findIndex((s) => s.sequence >= currentSeq);
        if (nextIndex >= 0 && v.currentStatus === "STOPPED_AT" && nextIndex < stops.length - 1 && stops[nextIndex].time && stops[nextIndex].time < nowSec - 60) nextIndex++;
    }
    if (nextIndex < 0 && v.stopId) nextIndex = stops.findIndex((s) => s.stop_id === v.stopId);
    if (nextIndex < 0) nextIndex = stops.findIndex((s) => !s.skipped && s.time != null && s.time >= nowSec - 30);
    if (nextIndex < 0 && !st?.stopTimes.length) nextIndex = 0; // trip updates list only what's left

    const total = st?.stopTimes.length || (stops.length ? Math.max(...stops.map((s) => s.sequence)) : 0);
    const nextSeq = nextIndex >= 0 && stops[nextIndex] ? stops[nextIndex].sequence : null;
    const done = st?.stopTimes.length
        ? Math.max(0, nextIndex >= 0 ? nextIndex : stops.length)
        : nextSeq != null
          ? Math.max(0, nextSeq - 1)
          : null;
    const upcoming = nextIndex >= 0 ? stops.slice(nextIndex) : [];

    const firstStop = st?.stopTimes[0];
    const started =
        serviceTimeToEpoch(serviceDate, firstStop?.departure_time || firstStop?.arrival_time) ??
        serviceTimeToEpoch(startDate, tu?.trip?.startTime || v.trip?.startTime);

    const route = st?.route;
    const lastStop = stops.at(-1);
    const feed = STATIC_FEEDS[agencyId];
    const routeType = route ? Number(route.route_type) : null;
    const speed = v.position?.speed;

    return {
        agency: { id: agencyId, name: feed?.name || rt.name, color: feed?.color || "#555555" },
        vehicle: {
            id: vehicleKey(entity),
            label: v.vehicle?.label || v.vehicle?.id || entity.id,
            kind: routeType == null ? "Vehicle" : routeType === 3 ? "Bus" : "Train",
            lat: v.position?.latitude ?? null,
            lng: v.position?.longitude ?? null,
            bearing: v.position?.bearing ?? null,
            speed_mph: speed != null ? Math.round(Number(speed) * 2.23694) : null,
            updated: Number(v.timestamp) || null,
        },
        route: {
            id: route?.route_id || v.trip?.routeId || null,
            short_name: route?.route_short_name || "",
            long_name: route?.route_long_name || "",
            desc: route?.route_desc || "",
            color: /^[0-9a-f]{6}$/i.test(route?.route_color || "") ? `#${route.route_color}` : feed?.color || "#555555",
            text_color: /^[0-9a-f]{6}$/i.test(route?.route_text_color || "") ? `#${route.route_text_color}` : "#FFFFFF",
            type: routeType,
        },
        trip: {
            id: tripId,
            headsign: st?.trip?.trip_headsign || lastStop?.name || null,
            direction_id: st?.trip?.direction_id ?? v.trip?.directionId ?? null,
            started,
        },
        live: Boolean(tu),
        schedule: Boolean(st?.stopTimes.length),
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

    const { db, hasStopTimes } = await getDb(agencyId);
    const stop = getStops({ stop_id: String(stopId) }, [], [], { db })[0];
    if (!stop) throw new FeedError(`Stop ${stopId} not found`, 404);
    const children = getStops({ parent_station: stop.stop_id }, ["stop_id"], [], { db }).map((s) => s.stop_id);
    const ids = new Set([stop.stop_id, ...children]);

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
    const top = raw.slice(0, limit);

    const tripIds = top.map((a) => a.tu.trip?.tripId).filter(Boolean);
    const staticTrips = tripIds.length ? new Map(getTrips({ trip_id: tripIds }, ["trip_id", "route_id", "trip_headsign"], [], { db }).map((t) => [t.trip_id, t])) : new Map();
    const allRoutes = new Map(getRoutes({}, [], [], { db }).map((r) => [r.route_id, r]));
    const routeFor = (id) => (id == null ? null : allRoutes.get(String(id)) || [...allRoutes.values()].find((r) => r.route_id.split("-")[0] === String(id)) || null);
    const names = getStopNames(db, top.map((a) => a.lastStopId));

    const lineInfo = (r) =>
        r && {
            route_id: r.route_id,
            short_name: r.route_short_name || "",
            long_name: r.route_long_name || "",
            type: Number(r.route_type),
            color: /^[0-9a-f]{6}$/i.test(r.route_color || "") ? `#${r.route_color}` : feed.color,
            text_color: /^[0-9a-f]{6}$/i.test(r.route_text_color || "") ? `#${r.route_text_color}` : "#FFFFFF",
        };

    const arrivals = top.map((a) => {
        const tripId = a.tu.trip?.tripId;
        const st = staticTrips.get(tripId);
        const route = routeFor(st?.route_id ?? a.tu.trip?.routeId);
        return {
            trip_id: tripId || null,
            route: lineInfo(route) || { route_id: a.tu.trip?.routeId || null, short_name: "", long_name: "", type: null, color: feed.color, text_color: "#FFFFFF" },
            headsign: st?.trip_headsign || names.get(a.lastStopId) || null,
            vehicle: a.tu.vehicle?.label || a.tu.vehicle?.id || vehicleByTrip.get(tripId) || null,
            time: a.time,
            delay: a.delay,
        };
    });

    // Lines serving the stop: from the schedule when imported, else from the live arrivals.
    let lines = [];
    if (hasStopTimes) {
        const placeholders = [...ids].map(() => "?").join(",");
        const routeIds = db
            .prepare(`SELECT DISTINCT t.route_id FROM stop_times st JOIN trips t ON t.trip_id = st.trip_id WHERE st.stop_id IN (${placeholders})`)
            .all(...ids)
            .map((r) => r.route_id);
        lines = routeIds.map((id) => lineInfo(allRoutes.get(id))).filter(Boolean);
    } else {
        const seen = new Map(arrivals.map((a) => [a.route.route_id, a.route]));
        lines = [...seen.values()];
    }
    lines.sort((a, b) => String(a.short_name || a.long_name).localeCompare(String(b.short_name || b.long_name), undefined, { numeric: true }));

    return {
        agency: { id: agencyId, name: feed.name, color: feed.color },
        stop: {
            id: stop.stop_id,
            code: stop.stop_code || "",
            name: stop.stop_name || "",
            station: Number(stop.location_type) === 1,
            lat: stop.stop_lat,
            lng: stop.stop_lon,
        },
        lines,
        arrivals,
        live: Boolean(trips),
        source: rt?.source || feed.name,
        now: nowSec,
    };
}
