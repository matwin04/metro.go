# MetroGO!
## Live Map
metrogo uses LA Metro's WebSocket API to get the most acurate predictions for train locations.
## API keys and configuration
API keys are not stored in the repo. Copy `.env.example` to `.env` and fill in:

- `SWIFTLY_API_KEY`: Swiftly key for LA Metro rail realtime feeds
- `METROLINK_API_KEY`: Metrolink GTFS-RT key

The GTFS config `configs/socal.json` is generated from `configs/socal.template.json`
with `npm run config`, and is git-ignored because it contains the keys.
