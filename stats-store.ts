import Database from "better-sqlite3";
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from "fs";
import path from "path";
import {
  PERIOD_KINDS,
  PeriodKind,
  StatsReport,
  StatsPeriod,
  createPeriod,
  getCompletedPeriodsSince,
  getLatestCompletedPeriod,
  getLocalDate,
  histogramQuantile,
  readReports
} from "./stats";
import { inferMissingDirections } from "./stats-directions";
import { setImmediate } from "node:timers/promises";
import { backfillScheduleSnapshots } from "./stats-schedule";
import { backfillYearSnapshots } from "./stats-year";

export type StatsSnapshot = StatsReport & { schemaVersion: 4; generatedAt: string };
type SnapshotRow = { kind: PeriodKind; start_date: string; json: string };

export const DEFAULT_STATS_CACHE_DIR = path.join(process.cwd(), "stats-cache", "v4");
const SNAPSHOT_SCHEMA = `CREATE TABLE IF NOT EXISTS stats_snapshots_v4 (
  kind TEXT NOT NULL CHECK(kind IN ('week','month')),
  start_date TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY(kind,start_date)
)`;

const getSnapshotPath = (cacheDir: string, kind: PeriodKind, startDate: string): string =>
  path.join(cacheDir, kind, startDate + ".json");

const getSnapshotId = (kind: PeriodKind, startDate: string): string => kind + ":" + startDate;

const tableExists = (db: Database.Database, tableName: string): boolean =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));

const parseSnapshot = (json: string, kind: PeriodKind, startDate: string): StatsSnapshot => {
  const snapshot = JSON.parse(json) as StatsSnapshot;
  const period = createPeriod(kind, startDate);
  if (
    snapshot.schemaVersion !== 4 ||
    snapshot.period.kind !== kind ||
    snapshot.period.start !== startDate ||
    snapshot.period.end !== period.end ||
    !Array.isArray(snapshot.lines) ||
    !Array.isArray(snapshot.timeOfDay) ||
    !Array.isArray(snapshot.lineHours) ||
    !Array.isArray(snapshot.hourly) ||
    !snapshot.total ||
    !Number.isInteger(snapshot.excludedOutliers) ||
    snapshot.excludedOutliers < 0 ||
    typeof snapshot.generatedAt !== "string"
  ) {
    throw new Error("Invalid statistics snapshot");
  }
  return snapshot;
};

const readCachedSnapshot = (cacheDir: string, kind: PeriodKind, startDate: string): StatsSnapshot | null => {
  const filePath = getSnapshotPath(cacheDir, kind, startDate);
  return existsSync(filePath) ? parseSnapshot(readFileSync(filePath, "utf8"), kind, startDate) : null;
};

/** A bundled JSON file takes precedence; a cache hit never opens SQLite. */
export const loadSnapshot = (
  dbPath: string,
  kind: PeriodKind,
  startDate: string,
  cacheDir = DEFAULT_STATS_CACHE_DIR
): StatsSnapshot | null => {
  createPeriod(kind, startDate);
  const cachedSnapshot = readCachedSnapshot(cacheDir, kind, startDate);
  if (cachedSnapshot) {
    return cachedSnapshot;
  }
  if (!existsSync(dbPath)) {
    return null;
  }

  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    if (!tableExists(db, "stats_snapshots_v4")) {
      return null;
    }
    const row = db
      .prepare("SELECT json FROM stats_snapshots_v4 WHERE kind = ? AND start_date = ?")
      .get(kind, startDate) as Pick<SnapshotRow, "json"> | undefined;
    return row ? parseSnapshot(row.json, kind, startDate) : null;
  } finally {
    db.close();
  }
};

function* readCachedSnapshots(cacheDir: string): Generator<StatsSnapshot> {
  for (const kind of PERIOD_KINDS) {
    const directory = path.join(cacheDir, kind);
    if (!existsSync(directory)) {
      continue;
    }
    for (const fileName of readdirSync(directory)) {
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(fileName)) {
        continue;
      }
      const snapshot = readCachedSnapshot(cacheDir, kind, fileName.slice(0, -5));
      if (snapshot) {
        yield snapshot;
      }
    }
  }
}

const listSnapshotValues = <T extends { period: StatsReport["period"] }>(
  dbPath: string,
  cacheDir: string,
  project: (snapshot: StatsSnapshot) => T
): T[] => {
  const snapshots = new Map<string, T>();
  for (const snapshot of readCachedSnapshots(cacheDir)) {
    snapshots.set(getSnapshotId(snapshot.period.kind, snapshot.period.start), project(snapshot));
  }
  if (existsSync(dbPath)) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
    try {
      if (tableExists(db, "stats_snapshots_v4")) {
        const rows = db
          .prepare("SELECT kind, start_date, json FROM stats_snapshots_v4")
          .iterate() as Iterable<SnapshotRow>;
        for (const row of rows) {
          const snapshotId = getSnapshotId(row.kind, row.start_date);
          if (!snapshots.has(snapshotId)) {
            snapshots.set(snapshotId, project(parseSnapshot(row.json, row.kind, row.start_date)));
          }
        }
      }
    } finally {
      db.close();
    }
  }
  return [...snapshots.values()].sort(
    (first, second) =>
      first.period.start.localeCompare(second.period.start) || first.period.kind.localeCompare(second.period.kind)
  );
};

export const listSnapshots = (dbPath: string, cacheDir = DEFAULT_STATS_CACHE_DIR): StatsSnapshot[] =>
  listSnapshotValues(dbPath, cacheDir, (snapshot) => snapshot);

export const listSnapshotIndex = (dbPath: string, cacheDir = DEFAULT_STATS_CACHE_DIR) =>
  listSnapshotValues(dbPath, cacheDir, ({ period, total, daysObserved, daysInPeriod, excludedOutliers }) => {
    const { peakSpeeds, ...counts } = total;
    return {
      period,
      total: { ...counts, p95: total.n >= 20 ? histogramQuantile(peakSpeeds, total.n, 0.95) : null },
      daysObserved,
      daysInPeriod,
      excludedOutliers
    };
  });

/** Generate only missing completed periods. INSERT OR IGNORE never rewrites a snapshot. */
export const backfillSnapshots = async (
  dbPath: string,
  cacheDir = DEFAULT_STATS_CACHE_DIR,
  now = Date.now()
): Promise<{ ready: boolean; generated: number; periods: StatsPeriod[] }> => {
  if (!existsSync(dbPath)) {
    return { ready: false, generated: 0, periods: [] };
  }
  const db = new Database(dbPath, { fileMustExist: true, timeout: 1000 });
  try {
    if (!tableExists(db, "buses")) {
      return { ready: false, generated: 0, periods: [] };
    }
    const firstPassing = db
      .prepare("SELECT MIN(first_observed_at) AS first FROM buses WHERE max_speed_kph > 0")
      .get() as { first: number | null };
    if (firstPassing.first === null) {
      return { ready: false, generated: 0, periods: [] };
    }

    db.exec(SNAPSHOT_SCHEMA);
    const existingSnapshots = new Set<string>();
    for (const snapshot of readCachedSnapshots(cacheDir)) {
      existingSnapshots.add(getSnapshotId(snapshot.period.kind, snapshot.period.start));
    }
    const storedPeriods = db.prepare("SELECT kind, start_date FROM stats_snapshots_v4").iterate() as Iterable<
      Pick<SnapshotRow, "kind" | "start_date">
    >;
    for (const storedPeriod of storedPeriods) {
      existingSnapshots.add(getSnapshotId(storedPeriod.kind, storedPeriod.start_date));
    }

    const firstDate = getLocalDate(firstPassing.first * 1000);
    const insertSnapshot = db.prepare(
      "INSERT OR IGNORE INTO stats_snapshots_v4(kind, start_date, json) VALUES (?, ?, ?)"
    );
    const periods = PERIOD_KINDS.flatMap((kind) => getCompletedPeriodsSince(kind, firstDate, now));
    const missingPeriods = periods.filter((period) => !existingSnapshots.has(getSnapshotId(period.kind, period.start)));
    const inferredDirections = await inferMissingDirections(dbPath, missingPeriods);
    let generated = 0;
    for (const period of missingPeriods) {
      const [report] = readReports(dbPath, [period], inferredDirections);
      const snapshot: StatsSnapshot = { schemaVersion: 4, generatedAt: new Date(now).toISOString(), ...report };
      generated += insertSnapshot.run(period.kind, period.start, JSON.stringify(snapshot)).changes;
      await setImmediate();
    }
    return { ready: true, generated, periods };
  } finally {
    db.close();
  }
};

export const startSnapshotJob = (dbPath: string, cacheDir = DEFAULT_STATS_CACHE_DIR, onReady?: () => void): NodeJS.Timeout => {
  let lastCompletedPeriods = "";
  let running = false;
  const generateMissingSnapshots = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const now = Date.now();
      const completedPeriods = PERIOD_KINDS.map((kind) => getLatestCompletedPeriod(kind, now).start).join(":");
      if (lastCompletedPeriods === completedPeriods) {
        return;
      }
      const result = await backfillSnapshots(dbPath, cacheDir, now);
      if (result.ready) {
        const scheduleCount = await backfillScheduleSnapshots(dbPath, result.periods, cacheDir, now);
        if (scheduleCount) console.log("Created " + scheduleCount + " schedule snapshots");
        const years = await backfillYearSnapshots(dbPath, result.periods, cacheDir, (start) => loadSnapshot(dbPath, "month", start, cacheDir), now);
        if (years.generated) console.log("Created " + years.generated + " yearly snapshots");
        if (years.ready) {
          onReady?.();
          lastCompletedPeriods = completedPeriods;
        }
      }
      if (result.generated) {
        console.log("Created " + result.generated + " statistics snapshots");
      }
    } catch (error) {
      console.error("Statistics snapshot generation failed", error);
    } finally {
      running = false;
    }
  };
  generateMissingSnapshots();
  return setInterval(generateMissingSnapshots, 15 * 60 * 1000);
};

/** Copy frozen snapshots without modifying existing files or generating reports. */
export const exportSnapshots = (dbPath: string, destination: string, cacheDir = DEFAULT_STATS_CACHE_DIR): number => {
  const snapshots = listSnapshots(dbPath, cacheDir);
  for (const snapshot of snapshots) {
    const { kind, start } = snapshot.period;
    const directory = path.join(destination, kind);
    mkdirSync(directory, { recursive: true });
    const filePath = getSnapshotPath(destination, kind, start);
    if (existsSync(filePath)) {
      const existingSnapshot = parseSnapshot(readFileSync(filePath, "utf8"), kind, start);
      if (JSON.stringify(existingSnapshot) !== JSON.stringify(snapshot)) {
        throw new Error("Conflicting snapshot: " + filePath);
      }
    } else {
      writeFileSync(filePath, JSON.stringify(snapshot) + "\n", { flag: "wx" });
    }
  }
  return snapshots.length;
};
