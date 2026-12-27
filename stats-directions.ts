import Database from "better-sqlite3";
import { PassingDirection, StatsPeriod } from "./stats";
import { setImmediate } from "node:timers/promises";
import { MAX_PLAUSIBLE_SPEED_KPH } from "./constants";

const OBSERVATION_BATCH_SIZE = 8192;
// Roughly 11 metres of north/south movement, rather than stationary GPS jitter.
const MIN_LATITUDE_CHANGE = 0.0001;

type Position = { timestamp: number; latitude: number };
type ObservationRow = Position & { id: number; bus_id: number; gps: number };

export const directionFromMovement = (firstLatitude: number, lastLatitude: number): PassingDirection => {
  const change = lastLatitude - firstLatitude;
  return change > MIN_LATITUDE_CHANGE ? "N" : change < -MIN_LATITUDE_CHANGE ? "S" : "unknown";
};

// Older passings have no stored direction. Read their GPS endpoints in row-id
// batches, releasing the SQLite read lock and yielding to the collector between batches.
export const inferMissingDirections = async (
  dbPath: string,
  periods: StatsPeriod[]
): Promise<Map<number, PassingDirection>> => {
  const directions = new Map<number, PassingDirection>();
  if (!periods.length) return directions;
  const from = Math.min(...periods.map((period) => period.from));
  const to = Math.max(...periods.map((period) => period.to));
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    const ids = db
      .prepare(
        `
      SELECT id FROM buses
      WHERE first_observed_at >= ? AND first_observed_at < ?
        AND max_speed_kph > 0 AND max_speed_kph <= ?
        AND (direction IS NULL OR direction NOT IN ('N','S'))
    `
      )
      .all(from, to, MAX_PLAUSIBLE_SPEED_KPH) as { id: number }[];
    if (!ids.length) return directions;
    // Compact numeric arrays keep the one-time year backfill small on the 256 MB VM.
    const indexById = new Map(ids.map(({ id }, index) => [id, index]));
    const firstTime = new Float64Array(ids.length).fill(Infinity);
    const lastTime = new Float64Array(ids.length).fill(-Infinity);
    const firstLatitude = new Float64Array(ids.length);
    const lastLatitude = new Float64Array(ids.length);
    const lastId = (db.prepare("SELECT MAX(id) AS id FROM observations").get() as { id: number | null }).id ?? 0;
    const readBatch = db.prepare(`
      SELECT id, bus_id, timestamp, latitude, gps FROM observations
      WHERE id > ? AND id <= ? ORDER BY id LIMIT ?
    `);
    let afterId = 0;
    while (afterId < lastId) {
      const rows = readBatch.all(afterId, lastId, OBSERVATION_BATCH_SIZE) as ObservationRow[];
      if (!rows.length) break;
      afterId = rows[rows.length - 1].id;
      for (const { bus_id, timestamp, latitude, gps } of rows) {
        const index = indexById.get(bus_id);
        if (!gps || !Number.isFinite(latitude) || index === undefined) continue;
        if (timestamp < firstTime[index]) {
          firstTime[index] = timestamp;
          firstLatitude[index] = latitude;
        }
        if (timestamp >= lastTime[index]) {
          lastTime[index] = timestamp;
          lastLatitude[index] = latitude;
        }
      }
      await setImmediate();
    }
    for (const [id, index] of indexById) {
      if (Number.isFinite(firstTime[index])) {
        directions.set(id, directionFromMovement(firstLatitude[index], lastLatitude[index]));
      }
    }
    return directions;
  } finally {
    db.close();
  }
};
