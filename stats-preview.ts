import { DEFAULT_STATS_CACHE_DIR, backfillSnapshots } from "./stats-store";
import { backfillScheduleSnapshots } from "./stats-schedule";
import { startStatsServer } from "./stats-server";

const dbPath = process.argv[2];
if (!dbPath) throw new Error("Specify a copy of the database to preview.");
backfillSnapshots(dbPath).then(async (result) => {
  await backfillScheduleSnapshots(dbPath, result.periods, DEFAULT_STATS_CACHE_DIR);
  startStatsServer(dbPath, 3000);
});
