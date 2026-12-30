import Database from "better-sqlite3";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "fs";
import path from "path";
import { createPeriod, getLatestCompletedPeriod, StatsPeriod, StatsReport } from "./stats";
import { readScheduleReports, ScheduleCell, ScheduleSnapshot } from "./stats-schedule";

export type YearPeriod = Omit<StatsPeriod, "kind"> & { kind: "year" };
type SpeedSummary = { n: number; over30: number; over33: number; median: number | null; p95: number | null };
type MonthSummary = SpeedSummary & { start: string; daysObserved: number; daysInPeriod: number };
export type YearSnapshot = {
  schemaVersion: 1;
  generatedAt: string;
  period: YearPeriod;
  total: SpeedSummary;
  months: (MonthSummary | null)[];
  daysObserved: number;
  daysInPeriod: number;
  excludedOutliers: number;
  cells: ScheduleCell[];
};
type CacheKind = "month-cells" | "year";
const TABLE = "year_snapshots_v1";

export const createYearPeriod = (start: string): YearPeriod => {
  if (!start.endsWith("-01-01")) throw new Error("Invalid year start");
  const january = createPeriod("month", start);
  const december = createPeriod("month", start.slice(0, 4) + "-12-01");
  return { kind: "year", start, end: december.end, from: january.from, to: december.to };
};

export const getLatestCompletedYear = (now = Date.now()): YearPeriod => {
  const month = getLatestCompletedPeriod("month", now);
  const year = Number(month.start.slice(0, 4)) - (month.start.endsWith("-12-01") ? 0 : 1);
  return createYearPeriod(year + "-01-01");
};

const quantile = (histogram: [number, number][], n: number, probability: number): number => {
  const rank = (n - 1) * probability;
  const speedAt = (index: number) => {
    for (const [speed, count] of histogram) {
      if (index < count) return speed;
      index -= count;
    }
    throw new Error("Invalid speed histogram");
  };
  const lower = speedAt(Math.floor(rank));
  return Math.round((lower + (speedAt(Math.ceil(rank)) - lower) * (rank % 1)) * 100) / 100;
};

const summarize = (n: number, over30: number, over33: number, histogram: [number, number][]): SpeedSummary => ({
  n,
  over30,
  over33,
  median: n >= 5 ? quantile(histogram, n, 0.5) : null,
  p95: n >= 20 ? quantile(histogram, n, 0.95) : null
});

export const createYearSnapshot = (
  period: YearPeriod,
  reports: StatsReport[],
  monthCells: ScheduleSnapshot[],
  now = Date.now()
): YearSnapshot => {
  const months: (MonthSummary | null)[] = Array(12).fill(null);
  const histogram = new Map<number, number>();
  let n = 0,
    over30 = 0,
    over33 = 0,
    daysObserved = 0,
    excludedOutliers = 0;
  for (const report of reports) {
    const { total, daysObserved: observed, daysInPeriod, period: month, excludedOutliers: excluded } = report;
    const slot = Number(month.start.slice(5, 7)) - 1;
    if (month.kind !== "month" || month.start < period.start || month.end > period.end || months[slot]) {
      throw new Error("Invalid annual source month");
    }
    months[slot] = {
      start: month.start,
      ...summarize(total.n, total.over30, total.over33, total.peakSpeeds),
      daysObserved: observed,
      daysInPeriod
    };
    n += total.n;
    over30 += total.over30;
    over33 += total.over33;
    daysObserved += observed;
    excludedOutliers += excluded;
    for (const [speed, count] of total.peakSpeeds) histogram.set(speed, (histogram.get(speed) ?? 0) + count);
  }
  // The monthly cells were calculated from individual passing speeds, not daily percentiles.
  const cells = monthCells.flatMap(({ period: month, cells }) => {
    const slot = Number(month.start.slice(5, 7)) - 1;
    if (!months[slot] || months[slot]?.start !== month.start) throw new Error("Invalid annual schedule month");
    return cells.map((cell) => ({ ...cell, slot }));
  });
  return {
    schemaVersion: 1,
    generatedAt: new Date(now).toISOString(),
    period,
    total: summarize(
      n,
      over30,
      over33,
      [...histogram].sort(([a], [b]) => a - b)
    ),
    months,
    daysObserved,
    daysInPeriod: Math.round((Date.parse(period.end) - Date.parse(period.start)) / 86400000),
    excludedOutliers,
    cells
  };
};

const cachePath = (cacheDir: string, kind: CacheKind, start: string): string =>
  path.join(cacheDir, "year-v1", kind, start + ".json");

const tableExists = (db: Database.Database): boolean =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE));

const loadFrozen = <T>(dbPath: string, cacheDir: string, kind: CacheKind, start: string): T | null => {
  const file = cachePath(cacheDir, kind, start);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as T;
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    if (!tableExists(db)) return null;
    const row = db.prepare(`SELECT json FROM ${TABLE} WHERE kind = ? AND start_date = ?`).get(kind, start) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as T) : null;
  } finally {
    db.close();
  }
};

export const loadYearSnapshot = (dbPath: string, start: string, cacheDir: string): YearSnapshot | null => {
  createYearPeriod(start);
  const snapshot = loadFrozen<YearSnapshot>(dbPath, cacheDir, "year", start);
  if (
    snapshot &&
    (snapshot.schemaVersion !== 1 ||
      snapshot.period.kind !== "year" ||
      snapshot.period.start !== start ||
      snapshot.period.end !== createYearPeriod(start).end ||
      snapshot.months.length !== 12 ||
      !Array.isArray(snapshot.cells))
  )
    throw new Error("Invalid yearly snapshot");
  return snapshot;
};

const loadMonthCells = (dbPath: string, start: string, cacheDir: string): ScheduleSnapshot | null => {
  const snapshot = loadFrozen<ScheduleSnapshot>(dbPath, cacheDir, "month-cells", start);
  if (
    snapshot &&
    (snapshot.schemaVersion !== 1 ||
      snapshot.period.kind !== "month" ||
      snapshot.period.start !== start ||
      snapshot.period.end !== createPeriod("month", start).end ||
      !Array.isArray(snapshot.cells) ||
      snapshot.cells.some((cell) => cell.slot !== 0))
  ) {
    throw new Error("Invalid monthly schedule totals");
  }
  return snapshot;
};

const listStarts = (dbPath: string, cacheDir: string, kind: CacheKind): string[] => {
  const starts = new Set<string>();
  const directory = path.dirname(cachePath(cacheDir, kind, "placeholder"));
  if (existsSync(directory)) {
    for (const file of readdirSync(directory)) {
      if (/^\d{4}-\d{2}-\d{2}\.json$/.test(file)) starts.add(file.slice(0, -5));
    }
  }
  if (existsSync(dbPath)) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
    try {
      if (tableExists(db)) {
        const rows = db.prepare(`SELECT start_date FROM ${TABLE} WHERE kind = ?`).all(kind) as { start_date: string }[];
        for (const { start_date } of rows) starts.add(start_date);
      }
    } finally {
      db.close();
    }
  }
  return [...starts].sort();
};

export const listYearSnapshots = (dbPath: string, cacheDir: string): YearSnapshot[] =>
  listStarts(dbPath, cacheDir, "year").map((start) => loadYearSnapshot(dbPath, start, cacheDir)!);

// Freeze each completed month's schedule totals as it arrives. A year only needs
// the small monthly snapshots, never a scan of a full year's raw observations.
export const backfillYearSnapshots = async (
  dbPath: string,
  periods: StatsPeriod[],
  cacheDir: string,
  loadMonth: (start: string) => StatsReport | null,
  now = Date.now()
): Promise<{ generated: number; ready: boolean }> => {
  const latestMonthEnd = getLatestCompletedPeriod("month", now).end;
  const months = periods.filter(({ kind, end }) => kind === "month" && end <= latestMonthEnd);
  if (!months.length || !existsSync(dbPath)) return { generated: 0, ready: true };
  const db = new Database(dbPath, { fileMustExist: true, timeout: 1000 });
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      kind TEXT NOT NULL CHECK(kind IN ('month-cells','year')), start_date TEXT NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY(kind,start_date)
    )`);
    const insert = db.prepare(`INSERT OR IGNORE INTO ${TABLE}(kind,start_date,json) VALUES(?,?,?)`);
    for (const month of months) {
      if (loadMonthCells(dbPath, month.start, cacheDir)) continue;
      if (!loadMonth(month.start)) return { generated: 0, ready: false };
      const [snapshot] = await readScheduleReports(dbPath, [month], now, "month");
      insert.run("month-cells", month.start, JSON.stringify(snapshot));
    }
    let generated = 0;
    for (const december of months.filter(({ start }) => start.endsWith("-12-01"))) {
      const year = createYearPeriod(december.start.slice(0, 4) + "-01-01");
      if (loadYearSnapshot(dbPath, year.start, cacheDir)) continue;
      const sourceMonths = months.filter(({ start, end }) => start >= year.start && end <= year.end);
      const reports: StatsReport[] = [];
      const cells: ScheduleSnapshot[] = [];
      for (const month of sourceMonths) {
        const report = loadMonth(month.start);
        const schedule = loadMonthCells(dbPath, month.start, cacheDir);
        if (!report || !schedule) return { generated, ready: false };
        reports.push(report);
        cells.push(schedule);
      }
      const snapshot = createYearSnapshot(year, reports, cells, now);
      generated += insert.run("year", year.start, JSON.stringify(snapshot)).changes;
    }
    return { generated, ready: true };
  } finally {
    db.close();
  }
};

export const exportYearSnapshots = (dbPath: string, cacheDir: string, destination: string): number => {
  let exported = 0;
  for (const kind of ["month-cells", "year"] as const) {
    for (const start of listStarts(dbPath, cacheDir, kind)) {
      const snapshot = loadFrozen(dbPath, cacheDir, kind, start);
      const file = cachePath(destination, kind, start);
      if (existsSync(file)) {
        if (JSON.stringify(JSON.parse(readFileSync(file, "utf8"))) !== JSON.stringify(snapshot)) {
          throw new Error("Conflicting snapshot: " + file);
        }
      } else {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(snapshot) + "\n", { flag: "wx" });
      }
      exported++;
    }
  }
  return exported;
};
