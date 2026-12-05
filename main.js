import express from "express";
import path from "path";
import dotenv from "dotenv";
import { engine } from "express-handlebars";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";
import fs from "node:fs/promises";
import { fetchAllTrains } from "amtrak";
import session from "express-session";
//import { sql, setupDB } from "./db.js";
//import gtfsRealtime from "gtfs-realtime";
//import {runAll} from "./gtfsrt.js";
import {getAllEvents, getEvent, getRouteInfo, getRealtimeVehiclesForRoute, getAgencyRoutes} from "./catenary.js"
import { AGENCIES, FEED_TYPES, FeedError, agencyForRoute, getFeed, getRouteVehicles, isConfigured } from "./gtfsrt.js";
import { STATIC_FEEDS, getMapData } from "./gtfsstatic.js";
import { getStopArrivals, getVehicleTrip } from "./vehicletrip.js";
dotenv.config();

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VIEWS_DIR = path.join(__dirname, "views");
const PARTIALS_DIR = path.join(VIEWS_DIR, "partials");
//const DB_PATH = path.join(__dirname, "public", "data.db");
//const FEEDS_PATH = path.join(__dirname, "public", "data","feeds");
// =============================================
// DATABASE INITIALIZATION
// =============================================

//const db = new Database(DB_PATH);
//setupDB();
//setInterval(runAll, 10000);
// =============================================
// VIEW & STATIC CONFIG
// =============================================

//setInterval(runAll, 15000);
app.engine(
    "html",
    engine({
        extname: ".html",
        defaultLayout: false,
        partialsDir: PARTIALS_DIR,

        helpers: {
            formatTime(timestamp) {
                if (!timestamp) return "—";

                return new Date(timestamp * 1000).toLocaleTimeString(
                    "en-US",
                    {
                        timeZone: "America/Los_Angeles",
                        hour: "numeric",
                        minute: "2-digit"
                    }
                );
            }
        }
    })
);
app.set("view engine", "html");
app.set("views", VIEWS_DIR);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use("/public", express.static(path.join(__dirname, "public")));
app.use("/views", express.static(path.join(__dirname, "views")));

app.get("/", async (req, res) => {
    res.render("index");
});
app.get("/departures_stop/:chateau_id/:stop_id", async (req, res) => {
    try {
        const { chateau_id, stop_id } = req.params;
        const url =
            `https://birchdeparturesfromstop.catenarymaps.org/departures_at_stop` +
            `?stop_id=${encodeURIComponent(stop_id)}` +
            `&chateau_id=${encodeURIComponent(chateau_id)}` +
            `&include_shapes=true`;
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`Catenary API returned ${response.status}`);
        }
        const data = await response.json();
        res.render("stops", {
            stop: data.stop,
            events: data.events || []
        });
    } catch (err) {
        console.error("Departure error:", err);
        res.status(500).render("stops", {
            error: err.message,
            stop: null,
            events: []
        });
    }
});
app.get("/departures/:osm_station_id", async (req, res) => {
    try {
        const { osm_station_id } = req.params;
        const url =
            `https://birch.catenarymaps.org/departures_at_osm_station` +
            `?osm_station_id=${encodeURIComponent(osm_station_id)}` +
            `&include_shapes=true`;
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`Catenary API returned ${response.status}`);
        }
        const data = await response.json();
        res.render("station", {
            station: data.osm_station,
            stops: data.stops,
            events: data.events || []
        });

    } catch (err) {
        console.error("Departure error:", err);
        res.status(500).render("station", {
            error: err.message,
            station: null,
            stops: [],
            events: []
        });
    }
});
app.get("/agencies/:chateau_id", async (req, res) => {
    try {
        const {chateau_id} = req.params;
        const data = await getAgencyRoutes(chateau_id);


        res.render("agencies", {
            routes: data,
        });
    } catch (err) {
        console.error("Departure error:", err);
    }
})
app.get("/route/:chateau/:route_id", async (req, res) => {
    try {
        const { chateau, route_id } = req.params;
        const data = await getRouteInfo(chateau, route_id);

        const stops = data.stops || {};

        res.render("routeinfo", {
            route: data,
          stops: data.stops,
                routeJson: JSON.stringify(data),
            connections_per_stop: data.connections_per_stop,
            chateau,
            route_id,
            error: null
        });
    } catch (err) {
        console.error("Route info error:", err);
        res.status(500).render("routeinfo", {
            route: null,
            stops: {},
            platformStops: [],
            routeJson: "null",
            chateau: req.params.chateau,
            route_id: req.params.route_id,
            error: err.message
        });
    }
});
app.get("/api/catenarymaps/departures/:osm_station_id",async (req,res) => {
  try {
    const osm_station_id = req.params.osm_station_id;
    console.log(osm_station_id);
    const url = `https://birch.catenarymaps.org/departures_at_osm_station?osm_station_id=${osm_station_id}&include_shapes=false`;
    const response = await fetch(url);
    const data = await response.json();
    res.json(data);
    console.log(data.osm_station.name);
    console.log(data.osm_station.mode_type);
    console.log("---");
    console.log(data.stops);
    console.log("Backend is Catenary Maps");
  } catch (err) {
    console.error(err);
  }
})
app.get("/api/catenarymaps/departures/:osm_station_id/:n", async (req, res) => {
    try {
        const { osm_station_id, n } = req.params;
        const nNum = parseInt(n, 10);

        if (isNaN(nNum) || nNum < 1) {
            return res.status(400).json({ error: "n must be a positive integer (1, 2, 3...)" });
        }

        const greaterThanTime = Math.floor(Date.now() / 1000);
        const result = await getEvent(osm_station_id, nNum - 1, { greaterThanTime });
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});
app.get("/api/catenarymaps/vehicles/:chateau/:route_id", async (req, res) => {
    try {
        const { chateau, route_id } = req.params;
        const data = await getRealtimeVehiclesForRoute(chateau, route_id);
        res.json(data);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// =============================================
// LIVE DATA: official GTFS-realtime feeds (see gtfsrt.js)
// =============================================

function sendFeedError(res, err) {
    console.error("GTFS-RT error:", err.message);
    const status = err instanceof FeedError ? err.status : 502;
    res.status(status).json({ error: err.message });
}

// List of agencies and feeds, and whether each one's API key is configured.
app.get("/api/gtfsrt", (req, res) => {
    res.json(Object.entries(AGENCIES).map(([id, a]) => ({
        id,
        name: a.name,
        feeds: FEED_TYPES.filter((t) => a.urls[t]),
        configured: isConfigured(a),
    })));
});

// Raw feed as JSON: /api/gtfsrt/lametro-rail/vehicles, /api/gtfsrt/metrolink/alerts, ...
app.get("/api/gtfsrt/:agency/:feed", async (req, res) => {
    try {
        res.json(await getFeed(req.params.agency, req.params.feed));
    } catch (err) {
        sendFeedError(res, err);
    }
});

// Vehicles on one route, with delays from trip updates.
app.get("/api/gtfsrt/:agency/routes/:route_id/vehicles", async (req, res) => {
    try {
        res.json(await getRouteVehicles(req.params.agency, req.params.route_id));
    } catch (err) {
        sendFeedError(res, err);
    }
});

// Route page vehicles: GTFS-RT for LA Metro and Metrolink, Catenary for anything else.
app.get("/api/vehicles/:chateau/:route_id", async (req, res) => {
    const { chateau, route_id } = req.params;
    const agency = agencyForRoute(chateau, route_id);
    try {
        if (agency) return res.json(await getRouteVehicles(agency, route_id));
        res.json(await getRealtimeVehiclesForRoute(chateau, route_id));
    } catch (err) {
        sendFeedError(res, err);
    }
});

// Everything the map's vehicle panel shows: trip, progress, next and upcoming stops.
app.get("/api/vehicle/:agency/:vehicle_id", async (req, res) => {
    try {
        res.json(await getVehicleTrip(req.params.agency, req.params.vehicle_id));
    } catch (err) {
        sendFeedError(res, err);
    }
});

// Station / stop panel: lines serving the stop and its next arrivals.
app.get("/api/stop/:agency/:stop_id", async (req, res) => {
    try {
        res.json(await getStopArrivals(req.params.agency, req.params.stop_id));
    } catch (err) {
        sendFeedError(res, err);
    }
});

// =============================================
// MAP DATA: route lines + stops from static GTFS (see gtfsstatic.js)
// =============================================

// Agencies the home map can show, with their colors and which live feeds work.
app.get("/api/map/agencies", (req, res) => {
    res.json(Object.entries(STATIC_FEEDS).map(([id, feed]) => {
        const rt = AGENCIES[id];
        return {
            id,
            name: feed.name,
            color: feed.color,
            source: rt?.source || feed.name,
            vehicles: Boolean(rt?.urls.vehicles) && isConfigured(rt),
            alerts: Boolean(rt?.urls.alerts) && (isConfigured(rt) || Boolean(rt.noKey?.includes("alerts"))),
        };
    }));
});

// /api/gtfs/:agency/routes.geojson and /api/gtfs/:agency/stops.geojson
app.get("/api/gtfs/:agency/:layer", async (req, res) => {
    const layer = { "routes.geojson": "routes", "stops.geojson": "stops" }[req.params.layer];
    if (!layer) return res.status(404).json({ error: "Use routes.geojson or stops.geojson" });
    try {
        const data = await getMapData(req.params.agency);
        // Static GTFS changes rarely: let the CDN keep it for a day.
        res.set("Cache-Control", "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800");
        res.type("application/geo+json").send(JSON.stringify(data[layer]));
    } catch (err) {
        console.error("Static GTFS error:", err.message);
        res.status(err.status || 502).json({ error: err.message });
    }
});

// Only one map exists today (the live Metro Rail map on the home page),
// so the old /maps URLs point there instead of rendering missing views.
app.get(["/maps", "/maps/transit"], (req, res) => {
    res.redirect(302, "/");
});

app.get("/departures", async (req, res) => {
    res.render("station");
});

app.get("/about", (req, res) => {
    res.render("about");
});

// =============================================
// DATA MANAGEMENT ENDPOINTS
// =============================================

/**
 * Get all transit sources from database
 * GET /api/sources/transit
 */

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain && !process.env.VERCEL && !process.env.NOW_REGION) {
    const PORT = process.env.PORT || 8088;
    app.listen(PORT, () => {
        console.log(`Server running: http://localhost:${PORT}`);
    });
}

export default app;
