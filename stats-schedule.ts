import Database from "better-sqlite3";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { setImmediate } from "node:timers/promises";
import { getScheduleCategory, ScheduleCategory, MAX_PLAUSIBLE_SPEED_KPH } from "./constants";
import { directionFromMovement } from "./stats-directions";
import { createPeriod, localDateAndHour, parseDate, PassingDirection, PeriodKind, StatsPeriod } from "./stats";

export type ScheduleLine = "61(N)" | "69" | "70";
type ScheduleDirection = Exclude<PassingDirection, "unknown">;
export type ScheduleCell = {
  line: ScheduleLine;
  direction: ScheduleDirection;
  category: ScheduleCategory;
  slot: number;
  n: number;
  median: number;
  p95: number;
};
export type ScheduleSnapshot = {
  schemaVersion: 1;
  generatedAt: string;
  period: StatsPeriod;
  cells: ScheduleCell[];
};
type Passing = {
  id: number;
  line: string;
  direction: string | null;
  speed: number;
  timestamp: number;
};
type ObservationRow = {
  id: number;
  bus_id: number;
  timestamp: number;
  latitude: number;
  gps: number;
  speed_kph: number;
  offset_from_schedule: number | null;
};
type CellAccumulator = Omit<ScheduleCell, "n" | "median" | "p95"> & { speeds: number[] };
const TABLE = "schedule_snapshots_v1";
const BATCH_SIZE = 2048;

const groupedLine = (line: string): ScheduleLine => (line === "69" || line === "70" ? line : "61(N)");

const quantile = (sorted: number[], probability: number): number => {
  const rank = (sorted.length - 1) * probability;
  const lower = sorted[Math.floor(rank)];
  return Math.round((lower + (sorted[Math.ceil(rank)] - lower) * (rank % 1)) * 100) / 100;
};

// The SQLite sink inserts one bus and its contiguous observations in a single
// serialized transaction. Locate the relevant row-id range without a large index.
const firstObservationId = (db: Database.Database, busId: number, lastId: number): number => {
  const probe = db.prepare("SELECT id, bus_id FROM observations WHERE id >= ? ORDER BY id LIMIT 1");
  let low = 1;
  let high = lastId + 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const row = probe.get(middle) as { id: number; bus_id: number } | undefined;
    if (row && row.id <= lastId && row.bus_id < busId) low = row.id + 1;
    else high = middle;
  }
  return low;
};

// Read raw observations only when generating missing frozen companion reports.
// Each passing contributes once, in the category of its earliest peak-speed sample.
export const readScheduleReports = async (
  dbPath: string,
  periods: StatsPeriod[],
  now = Date.now(),
  grouping: "period" | "month" = "period"
): Promise<ScheduleSnapshot[]> => {
  if (!periods.length) return [];
  if (grouping === "month" && periods.some(({ kind }) => kind !== "month")) throw new Error("Monthly totals require monthly periods");
  const groups = periods.map(() => new Map<string, CellAccumulator>());
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    const passings = db
      .prepare(
        `SELECT id, line, direction, max_speed_kph AS speed, first_observed_at AS timestamp
       FROM buses WHERE first_observed_at >= ? AND first_observed_at < ?
       AND line IN ('61','61N','69','70') AND max_speed_kph > 0 AND max_speed_kph <= ?
       ORDER BY id`
      )
      .all(
        Math.min(...periods.map((p) => p.from)),
        Math.max(...periods.map((p) => p.to)),
        MAX_PLAUSIBLE_SPEED_KPH
      ) as Passing[];
    if (passings.length) {
      const lastId = (db.prepare("SELECT MAX(id) AS id FROM observations").get() as { id: number | null }).id ?? 0;
      const fromId = firstObservationId(db, passings[0].id, lastId);
      const toId = firstObservationId(db, passings[passings.length - 1].id + 1, lastId);
      const byDate = new Map<string, { index: number; day: number }[]>();
      const localHours = new Map<number, ReturnType<typeof localDateAndHour>>();
      for (let index = 0; index < periods.length; index++) {
        const { start, end } = periods[index];
        let day = 0;
        for (let date = parseDate(start); date < parseDate(end); date.setUTCDate(date.getUTCDate() + 1), day++) {
          const key = date.toISOString().slice(0, 10);
          const indexes = byDate.get(key) ?? [];
          indexes.push({ index, day });
          byDate.set(key, indexes);
        }
      }

      let passing: Passing | undefined;
      let passingIndex = 0;
      let currentBusId = 0;
      let firstTime = Infinity,
        lastTime = -Infinity;
      let firstLatitude = 0,
        lastLatitude = 0;
      let peakTime = Infinity;
      let peakOffset: number | null = null;
      const finishPassing = () => {
        if (!passing || peakOffset === null) return;
        const direction =
          passing.direction === "N" || passing.direction === "S"
            ? passing.direction
            : directionFromMovement(firstLatitude, lastLatitude);
        if (direction === "unknown") return;
        const hourStart = Math.floor(passing.timestamp / 3600) * 3600;
        let localTime = localHours.get(hourStart);
        if (!localTime) {
          localTime = localDateAndHour(hourStart * 1000);
          localHours.set(hourStart, localTime);
        }
        const { date, hour } = localTime;
        const line = groupedLine(passing.line);
        const category = getScheduleCategory(peakOffset);
        for (const { index, day } of byDate.get(date) ?? []) {
          const slot = grouping === "month" ? 0 : periods[index].kind === "week" ? day * 6 + Math.floor(hour / 4) : day;
          const key = JSON.stringify([line, direction, category, slot]);
          let group = groups[index].get(key);
          if (!group) {
            group = { line, direction, category, slot, speeds: [] };
            groups[index].set(key, group);
          }
          group.speeds.push(passing.speed);
        }
      };
      const readBatch = db.prepare(
        `SELECT id, bus_id, timestamp, latitude, gps, speed_kph, offset_from_schedule
         FROM observations WHERE id >= ? AND id < ? ORDER BY id LIMIT ?`
      );
      let nextId = fromId;
      while (nextId < toId) {
        const batchStart = nextId;
        for (const row of readBatch.iterate(nextId, toId, BATCH_SIZE) as Iterable<ObservationRow>) {
          nextId = row.id + 1;
          if (row.bus_id !== currentBusId) {
            if (row.bus_id < currentBusId) throw new Error("Observation bus IDs are not ordered");
            finishPassing();
            currentBusId = row.bus_id;
            while (passingIndex < passings.length && passings[passingIndex].id < currentBusId) passingIndex++;
            passing = passings[passingIndex]?.id === currentBusId ? passings[passingIndex] : undefined;
            firstTime = Infinity;
            lastTime = -Infinity;
            firstLatitude = lastLatitude = 0;
            peakTime = Infinity;
            peakOffset = null;
          }
          if (!passing) continue;
          if (row.gps && Number.isFinite(row.latitude)) {
            if (row.timestamp < firstTime) {
              firstTime = row.timestamp;
              firstLatitude = row.latitude;
            }
            if (row.timestamp >= lastTime) {
              lastTime = row.timestamp;
              lastLatitude = row.latitude;
            }
          }
          if (row.speed_kph === passing.speed && row.timestamp < peakTime) {
            peakTime = row.timestamp;
            peakOffset = Number.isFinite(row.offset_from_schedule) ? row.offset_from_schedule : null;
          }
        }
        if (nextId === batchStart) break;
        await setImmediate();
      }
      finishPassing();
    }
    return periods.map((period, index) => ({
      schemaVersion: 1,
      generatedAt: new Date(now).toISOString(),
      period,
      cells: [...groups[index].values()].map(({ speeds, ...cell }) => {
        speeds.sort((a, b) => a - b);
        return { ...cell, n: speeds.length, median: quantile(speeds, 0.5), p95: quantile(speeds, 0.95) };
      })
    }));
  } finally {
    db.close();
  }
};

const snapshotPath = (cacheDir: string, kind: PeriodKind, start: string): string =>
  path.join(cacheDir, "schedule-v1", kind, start + ".json");

const parseSnapshot = (json: string, kind: PeriodKind, start: string): ScheduleSnapshot => {
  const snapshot = JSON.parse(json) as ScheduleSnapshot;
  if (
    snapshot.schemaVersion !== 1 ||
    snapshot.period.kind !== kind ||
    snapshot.period.start !== start ||
    snapshot.period.end !== createPeriod(kind, start).end ||
    !Array.isArray(snapshot.cells)
  ) {
    throw new Error("Invalid schedule snapshot");
  }
  return snapshot;
};

const tableExists = (db: Database.Database): boolean =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE));

export const loadScheduleSnapshot = (
  dbPath: string,
  kind: PeriodKind,
  start: string,
  cacheDir: string
): ScheduleSnapshot | null => {
  createPeriod(kind, start);
  const cached = snapshotPath(cacheDir, kind, start);
  if (existsSync(cached)) return parseSnapshot(readFileSync(cached, "utf8"), kind, start);
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    if (!tableExists(db)) return null;
    const row = db.prepare(`SELECT json FROM ${TABLE} WHERE kind = ? AND start_date = ?`).get(kind, start) as
      | { json: string }
      | undefined;
    return row ? parseSnapshot(row.json, kind, start) : null;
  } finally {
    db.close();
  }
};

export const backfillScheduleSnapshots = async (
  dbPath: string,
  periods: StatsPeriod[],
  cacheDir: string,
  now = Date.now()
): Promise<number> => {
  if (!periods.length || !existsSync(dbPath)) return 0;
  const db = new Database(dbPath, { fileMustExist: true, timeout: 1000 });
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      kind TEXT NOT NULL CHECK(kind IN ('week','month')), start_date TEXT NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY(kind,start_date)
    )`);
    const exists = db.prepare(`SELECT 1 FROM ${TABLE} WHERE kind = ? AND start_date = ?`);
    const missing = periods.filter(
      ({ kind, start }) => !existsSync(snapshotPath(cacheDir, kind, start)) && !exists.get(kind, start)
    );
    const insert = db.prepare(`INSERT OR IGNORE INTO ${TABLE}(kind,start_date,json) VALUES(?,?,?)`);
    let generated = 0;
    // Keep historical backfill bounded on the small Fly machine, and commit
    // each month-sized batch so an interrupted backfill can resume.
    const byMonth = new Map<string, StatsPeriod[]>();
    for (const period of missing) {
      const month = period.start.slice(0, 7);
      const batch = byMonth.get(month) ?? [];
      batch.push(period);
      byMonth.set(month, batch);
    }
    for (const batch of byMonth.values()) {
      for (const snapshot of await readScheduleReports(dbPath, batch, now)) {
        generated += insert.run(snapshot.period.kind, snapshot.period.start, JSON.stringify(snapshot)).changes;
        await setImmediate();
      }
    }
    return generated;
  } finally {
    db.close();
  }
};

export const exportScheduleSnapshots = (
  dbPath: string,
  periods: StatsPeriod[],
  cacheDir: string,
  destination: string
): number => {
  let exported = 0;
  for (const { kind, start } of periods) {
    const snapshot = loadScheduleSnapshot(dbPath, kind, start, cacheDir);
    if (!snapshot) continue;
    const file = snapshotPath(destination, kind, start);
    if (existsSync(file)) {
      if (JSON.stringify(parseSnapshot(readFileSync(file, "utf8"), kind, start)) !== JSON.stringify(snapshot)) {
        throw new Error("Conflicting snapshot: " + file);
      }
    } else {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(snapshot) + "\n", { flag: "wx" });
    }
    exported++;
  }
  return exported;
};
