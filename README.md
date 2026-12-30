# Puksun bussit -Bluesky-botti

Botti, joka kertoo Blueskyhin [@puksunbussit.bluesky.bot](https://bsky.app/profile/puksunbussit.bluesky.bot), jos bussit kaahaavat Pukinmäessä kuvan alueella:

```geojson
{
  "type": "FeatureCollection",
  "features": [
    {
      "type": "Feature",
      "id": 1,
      "properties": {
        "ID": 0
      },
      "geometry": {
        "type": "Polygon",
        "coordinates": [
          [
            [
              24.990907,
              60.247617
            ],
            [
              24.990907,
              60.243575
            ],
            [
              24.994711,
              60.243575
            ],
            [
              24.994711,
              60.247617
            ],
            [
              24.990907,
              60.247617
            ]
          ]
        ]
      }
    }
  ]
}
```

## Techy stuff

Ensure `ts-node` is installed: `npm install -g ts-node`. Then build with `npm install` and run with `npm start` for production or `npm dev` for development. Run tests with `npm test`.
Create an app password for the bot and then fill in the Bluesky secrets into the `.env` file for development mode or environment variables in production mode.
SQLite persistence defaults to `/data/hsl-bus-observations.db` on Fly.io. Override the path locally with `SQLITE_DB_PATH`.

Uses the Digitransit API: https://digitransit.fi/en/developers/apis/5-realtime-api/vehicle-positions/high-frequency-positioning/

Relies on the following libraries:

* MQTT.js: [GitHub](https://github.com/mqttjs/MQTT.js) / [npm](https://www.npmjs.com/package/mqtt)
* AT Protocol API: [GitHub](https://github.com/bluesky-social/atproto) / [npm](https://www.npmjs.com/package/@atproto/api)
* chartjs-node-canvas: [GitHub](https://github.com/SeanSobey/ChartjsNodeCanvas) / [npm](https://www.npmjs.com/package/chartjs-node-canvas)

## Statistics

The bot stores one frozen JSON report per completed Helsinki-time week and month in `stats_snapshots_v4`. Missing historical reports are generated on startup. Reports contain peak-speed distributions by line, direction and time of day, and chronological hourly counts. Older passings without a stored direction use GPS latitude movement; uncertain directions remain unknown. Hours use the start of each passing. Historical passings with stored peaks over 100 km/h are excluded as measurement errors. The website renders these reports in the browser. Schedule comparisons are frozen separately in `schedule_snapshots_v1`: each passing contributes its peak speed, grouped by the schedule offset at that peak, direction, line and four-hour (weekly) or daily (monthly) slot.

Local preview (use a database copy):

```sh
npm run build
node dist/stats-preview.js /path/to/copy.db
```

Open http://localhost:3000. Export JSON files with `node dist/stats-export.js /path/to/copy.db stats-cache/v4`. Bundled files in `stats-cache/v4/week/` and `stats-cache/v4/month/` take precedence over SQLite; schedule reports are in `stats-cache/v4/schedule-v1/` and yearly reports in `stats-cache/v4/year-v1/year/`.

The collector exports report and calendar JSONs into `stats-public/` beside the database (override with `STATS_PUBLIC_DIR`). HTTP serves only static files. New passing records include peak time and the Bluesky post ID when publishing succeeds.

On Fly.io, the site runs on port 3000. For weekly Bluesky summaries, set `STATS_PUBLIC_URL`, `STATS_POST_FROM` (first eligible end date, YYYY-MM-DD) and `STATS_POST_ENABLED=true`. Monthly summaries are optional (`STATS_POST_MONTHLY=true`); yearly summaries use `STATS_POST_YEARLY_FROM` (first eligible year end, YYYY-MM-DD).
