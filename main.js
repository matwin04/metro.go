
import express from "express";
import path from "path";
import dotenv from "dotenv";
import { engine } from "express-handlebars";
import { fileURLToPath } from "url";
import fs from "node:fs/promises";
import { Gtfs } from "gtfs";
import { exportGeoJSON } from 'gtfs-to-geojson';
dotenv.config();

const app = express();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VIEWS_DIR = path.join(__dirname, "views");
const PARTIALS_DIR = path.join(VIEWS_DIR, "partials");

const CONFIG_PATH = path.join(__dirname, "config.json");

// =============================================
// GTFsS INITIALIZATION
// =============================================

const config = JSON.parse(
    await fs.readFile(CONFIG_PATH, "utf8")
);

const gtfs = new Gtfs(config);

let gtfsReady = false;
let gtfsImportError = null;
const IMPORT_STATE_PATH = path.join(
    __dirname,
    "gtfs-import.json"
);

const IMPORT_INTERVAL = 24 * 60 * 60 * 1000;
async function initializeGTFS() {
    console.log("Checking GTFS database...");

    try {
        let lastImported = 0;

        // Read previous import timestamp
        try {
            const state = JSON.parse(
                await fs.readFile(IMPORT_STATE_PATH, "utf8")
            );

            lastImported = state.lastImported || 0;

        } catch {
            console.log("No previous import record found.");
        }

        const now = Date.now();

        const elapsed = now - lastImported;

        // Check if import is needed
        if (lastImported && elapsed < IMPORT_INTERVAL) {
            const remaining = IMPORT_INTERVAL - elapsed;

            console.log("GTFS database is up to date.");
            console.log(
                `Next import in ${Math.ceil(remaining / 3600000)} hours.`
            );

            gtfsReady = true;
            return;
        }

        console.log("Downloading and importing GTFS feeds...");

        const result = await gtfs.import();

        if (result?.success === false) {
            throw new Error(
                JSON.stringify(result.errors || result)
            );
        }

        // Only update timestamp after successful import
        await fs.writeFile(
            IMPORT_STATE_PATH,
            JSON.stringify({
                lastImported: Date.now()
            }, null, 2)
        );

        gtfsReady = true;
        gtfsImportError = null;

        console.log("GTFS import completed successfully.");

    } catch (err) {
        gtfsImportError = err.message;

        console.error("GTFS initialization failed:", err);

        throw err;
    }
}
// =============================================
// GTFS MIDDLEWARE
// =============================================

function requireGTFS(req, res, next) {
    if (!gtfsReady) {
        return res.status(503).json({
            error: "GTFS database is not ready",
            details: gtfsImportError
        });
    }

    next();
}

// =============================================
// VIEW CONFIGURATION
// =============================================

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

// =============================================
// GTFS STATUS
// =============================================

app.get("/api/gtfs/status", (req, res) => {
    res.json({
        ready: gtfsReady,
        error: gtfsImportError,
        database: config.database.path,
        sources: config.sources.map(source => ({
            sourceId: source.sourceId,
            schedule: !!source.schedule,
            realtime: !!source.realtime
        }))
    });
});

// =============================================
// GTFS AGENCIES
// =============================================

app.get("/api/gtfs/agencies", requireGTFS, async (req, res) => {
    try {
        let query = gtfs.schedule.agency;

        if (req.query.source) {
            query = query.where({
                source_id: req.query.source
            });
        }

        const agencies = await query.all();

        res.json(agencies);

    } catch (err) {
        console.error("Agency error:", err);
        res.status(500).json({ error: err.message });
    }
});

// =============================================
// GTFS ROUTES
// =============================================

app.get("/api/gtfs/routes", requireGTFS, async (req, res) => {
    try {
        let query = gtfs.schedule.routes;

        if (req.query.source) {
            query = query.where({
                source_id: req.query.source
            });
        }

        const routes = await query.all();

        res.json(routes);

    } catch (err) {
        console.error("Routes error:", err);
        res.status(500).json({ error: err.message });
    }
});

// =============================================
// GTFS STOPS
// =============================================

app.get("/api/gtfs/stops", requireGTFS, async (req, res) => {
    try {
        let query = gtfs.schedule.stops;
        if (req.query.source) {
            query = query.where({
                source_id: req.query.source
            });
        }
        const stops = await query.all();
        res.json(stops);
    } catch (err) {
        console.error("Stops error:", err);
        res.status(500).json({ error: err.message });
    }
});

// =============================================
// GTFS TRIPS
// =============================================

app.get("/api/gtfs/trips", requireGTFS, async (req, res) => {
    try {
        let query = gtfs.schedule.trips;
        if (req.query.source) {
            query = query.where({
                source_id: req.query.source
            });
        }
        if (req.query.route_id) {
            query = query.where({
                route_id: req.query.route_id
            });
        }
        const trips = await query.all();
        res.json(trips);
    } catch (err) {
        console.error("Trips error:", err);
        res.status(500).json({ error: err.message });
    }
});

// =============================================
// GTFS SINGLE ROUTE
// =============================================

app.get(
    "/api/gtfs/routes/:sourceId/:routeId",
    requireGTFS,
    async (req, res) => {
        try {
            const { sourceId, routeId } = req.params;

            const route = await gtfs.schedule.routes.first({
                source_id: sourceId,
                route_id: routeId
            });

            if (!route) {
                return res.status(404).json({
                    error: "Route not found"
                });
            }

            res.json(route);

        } catch (err) {
            console.error("Route lookup error:", err);
            res.status(500).json({ error: err.message });
        }
    }
);

// =============================================
// GTFS ROUTE STOPS
// =============================================

app.get(
    "/api/gtfs/routes/:sourceId/:routeId/stops",
    requireGTFS,
    async (req, res) => {
        try {
            const { sourceId, routeId } = req.params;

            let query = gtfs.query.stopsForRoute({
                routeId
            });

            query = query.where({
                source_id: sourceId
            });

            const stops = await query.all();

            res.json(stops);

        } catch (err) {
            console.error("Route stops error:", err);
            res.status(500).json({ error: err.message });
        }
    }
);

// =============================================
// PAGES
// =============================================

app.get("/", (req, res) => {
    res.render("index");
});

app.get("/test", (req, res) => {
    res.render("test");
});

app.get("/maps", (req, res) => {
    res.render("maps");
});

app.get("/maps/bikemap", (req, res) => {
    res.render("bikemap");
});

app.get("/maps/transit", (req, res) => {
    res.render("transitland");
});

app.get("/departures", (req, res) => {
    res.render("station");
});

app.get("/about", (req, res) => {
    res.render("about");
});

// =============================================
// SERVER STARTUP
// =============================================

async function startServer() {
    const PORT = process.env.PORT || 8088;

    try {
        if (!process.env.VERCEL && !process.env.NOW_REGION) {
            await initializeGTFS();
        }

        app.listen(PORT, () => {
            console.log("---------------------------------");
            console.log(`Server running: http://localhost:${PORT}`);
            console.log(`GTFS database: ${config.database.path}`);
            console.log(`GTFS ready: ${gtfsReady}`);
            console.log("---------------------------------");
        });

    } catch (err) {
        console.error("Server startup failed:", err);
        process.exit(1);
    }
}

// =============================================
// SHUTDOWN
// =============================================

async function shutdown() {
    console.log("Closing GTFS database...");

    try {
        await gtfs.close();
    } catch (err) {
        console.error("GTFS shutdown error:", err);
    }

    process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

if (!process.env.VERCEL && !process.env.NOW_REGION) {
    startServer();
}

export default app;
