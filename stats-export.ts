import { DEFAULT_STATS_CACHE_DIR, exportSnapshots, listSnapshotIndex } from "./stats-store";
import { exportScheduleSnapshots } from "./stats-schedule";
import { exportYearSnapshots } from "./stats-year";
const dbPath = process.argv[2] ?? process.env.SQLITE_DB_PATH ?? "/data/hsl-bus-observations.db";
const output = process.argv[3] ?? DEFAULT_STATS_CACHE_DIR;
console.log("Exported " + exportSnapshots(dbPath, output) + " snapshots to " + output);
console.log(
  "Exported " +
    exportScheduleSnapshots(
      dbPath,
      listSnapshotIndex(dbPath).map(({ period }) => period),
      DEFAULT_STATS_CACHE_DIR,
      output
    ) +
    " schedule snapshots to " +
    output
);
console.log("Exported " + exportYearSnapshots(dbPath, DEFAULT_STATS_CACHE_DIR, output) + " yearly statistics files to " + output);
