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

## Weekly and monthly statistics

The existing SQLite `buses` table is sufficient. No schema changes and no extra data collection.
Reports include recorded passings with a positive maximum speed, grouped by the Helsinki calendar
week (Monday–Sunday) or calendar month. The website shows counts, maximum, proportions above 30
and 33 km/h, and the number of local days represented. This is coverage of retained measurements,
not the number of all buses or an enforcement measurement.

### Read-only local preview

With a **copy** of the database and dependencies installed, run:

```sh
npm run build
node -e 'require("./dist/stats").startStatsServer(process.argv[1], 3000)' /path/to/copy.db
```

Open http://localhost:3000. No MQTT connection, credentials, or posting is required for this preview.
The website queries the database read-only and exposes only the resulting aggregate counts and speeds.

### Production

The Fly configuration enables the site on port 3000 of the existing machine, without stopping the
always-running collector. Review the public website and period coverage before enabling posts.
Set `STATS_PUBLIC_URL` to the verified HTTPS base URL for the site and set
`STATS_POST_ENABLED=true` when you want the bot to begin publishing. The same stored
Bluesky credentials are used; do not add them to source control.

Each hourly check considers only the most recent **completed** week and month (15-minute grace
period after midnight). First enablement may send both reports for those periods. Record keys
are based on the period start, so normal retries and restarts do not create duplicate posts.
Periods with no stored passings are not posted. No historical backfill occurs automatically.
Disable by unsetting `STATS_POST_ENABLED`. The existing per-passing reporting is unchanged.
