import { exportSnapshots } from "./stats-store";
const dbPath = process.argv[2] ?? process.env.SQLITE_DB_PATH ?? "/data/hsl-bus-observations.db";
const output = process.argv[3] ?? "stats-cache";
console.log("Exported " + exportSnapshots(dbPath, output) + " snapshots to " + output);
