import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import path from "path";
import { DEFAULT_STATS_CACHE_DIR, listSnapshotIndex, loadSnapshot } from "./stats-store";
import { loadScheduleSnapshot } from "./stats-schedule";
import { listYearSnapshots } from "./stats-year";

export const publicDataDirectory = (dbPath: string): string =>
  process.env.STATS_PUBLIC_DIR ?? path.join(path.dirname(dbPath), "stats-public");

// Publish atomically. Completed reports are never rewritten; small indexes and
// the current day's calendar can be replaced after background collection.
export const writeJsonFile = (file: string, value: unknown, frozen = false): boolean => {
  if (frozen && existsSync(file)) return false;
  const json = JSON.stringify(value);
  if (existsSync(file) && readFileSync(file, "utf8") === json) return false;
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + ".tmp";
  writeFileSync(temporary, json);
  renameSync(temporary, file);
  return true;
};

export const publishReportFiles = (dbPath: string, directory: string, cacheDir = DEFAULT_STATS_CACHE_DIR): void => {
  const index = listSnapshotIndex(dbPath, cacheDir).map((summary) => ({
    ...summary,
    url: "/data/v4/" + summary.period.kind + "/" + summary.period.start + ".json"
  }));
  for (const { period } of index) {
    const file = path.join(directory, "v4", period.kind, period.start + ".json");
    if (!existsSync(file)) {
      const report = loadSnapshot(dbPath, period.kind, period.start, cacheDir);
      if (report) writeJsonFile(file, report, true);
    }
    const companion = path.join(directory, "schedule-v1", period.kind, period.start + ".json");
    if (!existsSync(companion)) {
      const schedule = loadScheduleSnapshot(dbPath, period.kind, period.start, cacheDir);
      if (schedule) writeJsonFile(companion, schedule, true);
    }
  }
  writeJsonFile(path.join(directory, "v4", "index.json"), index);
  const years = listYearSnapshots(dbPath, cacheDir);
  for (const year of years) writeJsonFile(path.join(directory, "year-v1", year.period.start + ".json"), year, true);
  writeJsonFile(
    path.join(directory, "year-v1", "index.json"),
    years.map(({ period }) => ({
      period,
      url: "/data/year-v1/" + period.start + ".json"
    }))
  );
};
