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

The home map is a [Leaflet](https://leafletjs.com) map on OpenStreetMap tiles. For every agency
above it draws route lines in each route's color, stops as white dots (rail from zoom 12, bus from
zoom 15), and live vehicles as route-number badges (Metro Rail uses the official line icons).
Agencies can be turned on and off in the header; LA Metro Bus (about 2,000 buses) starts off.

- **Click a station or stop** for its lines and next arrivals, from live trip updates.
- **Click a vehicle** for its trip: headsign, progress, start time, next stop, speed, stops left,
  and every upcoming stop with its predicted time. Click a stop in that list to open it.

Static GTFS is loaded with [node-gtfs](https://github.com/BlinkTagInc/node-gtfs) (`gtfsstatic.js`):
each agency's zip is imported into its own SQLite database in the temp dir on first use and
refreshed daily. `stop_times.txt` is skipped when it is over 80 MB (LA Metro Bus's is ~300 MB),
so those vehicles' panels list the stops from the trip update instead of the full schedule.

- `GET /api/map/agencies`: agencies the map can show, their colors, and which live feeds work
- `GET /api/gtfs/:agency/routes.geojson`, `GET /api/gtfs/:agency/stops.geojson` (CDN-cached for a day)
- `GET /api/vehicle/:agency/:vehicle_id`: the vehicle panel (`vehicletrip.js`)
- `GET /api/stop/:agency/:stop_id`: the station panel

A feed whose key is missing answers `503`. Get keys from
[Swiftly](https://goswift.ly/realtime-api-key) and
[Metrolink](https://metrolinktrains.com/about/gtfs/gtfs-rt-access). On Vercel, set them under
Project Settings > Environment Variables.
## API keys and configuration
The Swiftly key is committed in `configs/keys.json` so the app works with no setup. An environment
variable with the same name overrides it. Other keys are not stored in the repo: copy `.env.example`
to `.env` and fill in:

- `SWIFTLY_API_KEY`: Swiftly key for LA Metro rail realtime feeds
- `METROLINK_API_KEY`: Metrolink GTFS-RT key

The GTFS config `configs/socal.json` is generated from `configs/socal.template.json`
with `npm run config`, and is git-ignored because it contains the keys.
