# MetroGO!
## Live Map
Live data comes from the agencies' official GTFS-realtime feeds, fetched and decoded on the
server with [node-gtfs-realtime](https://github.com/BlinkTagInc/node-gtfs-realtime) (`gtfsrt.js`):

| Agency | Vehicles | Trip updates | Alerts | Key |
| --- | --- | --- | --- | --- |
| LA Metro Rail (`lametro-rail`) | Swiftly | Swiftly | Swiftly | `SWIFTLY_API_KEY` |
| LA Metro Bus (`lametro-bus`) | Swiftly | Swiftly | Swiftly | `SWIFTLY_API_KEY` |
| Metrolink (`metrolink`) | Metrolink | Metrolink | Metrolink (public) | `METROLINK_API_KEY` |
| Foothill Transit (`foothill`) | Avail | Avail | Avail | none |
| Pasadena Transit (`pasadena`) | Pasadena Transit | Pasadena Transit | Pasadena Transit | none |
| OCTA (`octa`) | OCTA | OCTA | not published | none |

Endpoints (feeds are cached for 10 seconds):

- `GET /api/gtfsrt`: agencies, their feeds, and whether each key is set
- `GET /api/gtfsrt/:agency/:feed`: a whole feed as JSON (`vehicles`, `trips` or `alerts`)
- `GET /api/gtfsrt/:agency/routes/:route_id/vehicles`: vehicles on one route, with delays
- `GET /api/vehicles/:chateau/:route_id`: used by route pages; GTFS-RT for the agencies above, Catenary for other agencies

### Map

The home map draws every agency above from its static GTFS feed (route lines in each route's
color, plus stops and stations) with live vehicles on top, and lists active service alerts.
Agencies can be turned on and off in the header; LA Metro Bus (about 2,000 buses) starts off.
Static GTFS is parsed on the server by `gtfsstatic.js` (routes, trips, shapes and stops only,
one line per route and direction), cached for a day, and served with CDN cache headers:

- `GET /api/map/agencies`: agencies the map can show, their colors, and which live feeds work
- `GET /api/gtfs/:agency/routes.geojson`, `GET /api/gtfs/:agency/stops.geojson`

A feed whose key is missing answers `503`. Get keys from
[Swiftly](https://goswift.ly/realtime-api-key) and
[Metrolink](https://metrolinktrains.com/about/gtfs/gtfs-rt-access). On Vercel, set them under
Project Settings > Environment Variables.
## API keys and configuration
API keys are not stored in the repo. Copy `.env.example` to `.env` and fill in:

- `SWIFTLY_API_KEY`: Swiftly key for LA Metro rail realtime feeds
- `METROLINK_API_KEY`: Metrolink GTFS-RT key

The GTFS config `configs/socal.json` is generated from `configs/socal.template.json`
with `npm run config`, and is git-ignored because it contains the keys.
