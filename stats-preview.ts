import { DEFAULT_STATS_CACHE_DIR, backfillSnapshots, loadSnapshot } from "./stats-store";
import { backfillScheduleSnapshots } from "./stats-schedule";
import { backfillYearSnapshots } from "./stats-year";
import { publicDataDirectory, publishReportFiles } from "./stats-static";
import { publishCalendar } from "./stats-calendar";
import { startStatsServer } from "./stats-server";

const dbPath = process.argv[2];
if (!dbPath) throw new Error("Specify a copy of the database to preview.");
backfillSnapshots(dbPath).then(async (result) => {
  await backfillScheduleSnapshots(dbPath, result.periods, DEFAULT_STATS_CACHE_DIR);
  await backfillYearSnapshots(dbPath, result.periods, DEFAULT_STATS_CACHE_DIR, (start) => loadSnapshot(dbPath, "month", start));
  const directory = publicDataDirectory(dbPath);
  publishReportFiles(dbPath, directory);
  await publishCalendar(dbPath, directory);
  startStatsServer(directory, 3000);
});
