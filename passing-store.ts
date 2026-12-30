import { promises as fs } from "fs";
import path from "path";
import { VehicleData } from "./types";
import Database from "better-sqlite3";

export const isPostId = (id: string): boolean => /^[234567][234567abcdefghijklmnopqrstuvwxyz]{12}$/.test(id);

export const ensurePassingColumns = (db: Database.Database): void => {
  const columns = db.prepare("PRAGMA table_info(buses)").all() as { name: string }[];
  if (!columns.length) return;
  if (!columns.some(({ name }) => name === "peak_observed_at")) {
    db.exec("ALTER TABLE buses ADD COLUMN peak_observed_at INTEGER");
  }
  if (!columns.some(({ name }) => name === "bluesky_post_id")) {
    db.exec("ALTER TABLE buses ADD COLUMN bluesky_post_id TEXT");
  }
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS buses_bluesky_post_id ON buses(bluesky_post_id) WHERE bluesky_post_id IS NOT NULL"
  );
};

type PassingStoreOptions = {
  dbPath: string;
};

export const createPassingStore = ({ dbPath }: PassingStoreOptions) => {
  let queue: Promise<void> = Promise.resolve();
  let initAttempted = false;
  let initError: unknown = null;
  let db: Database.Database | null = null;
  let insertBus: Database.Statement<{
    line: string;
    operator_code: number;
    operator_name: string;
    vehicle_number: number;
    start_time: string;
    direction: string;
    observation_count: number;
    max_speed_kph: number;
    first_observed_at: number | null;
    last_observed_at: number | null;
    peak_observed_at: number | null;
  }> | null = null;
  let insertObservation: Database.Statement<{
    bus_id: number;
    timestamp: number;
    latitude: number;
    longitude: number;
    speed_kph: number;
    direction: number;
    acceleration: number;
    offset_from_schedule: number;
    gps: number;
    doors_open: number;
  }> | null = null;

  const init = async (): Promise<void> => {
    if (initAttempted) {
      return;
    }
    initAttempted = true;
    try {
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      db = new Database(dbPath);
      db.pragma("journal_mode = DELETE");
      db.pragma("synchronous = NORMAL");
      db.exec(`
        CREATE TABLE IF NOT EXISTS buses (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          line TEXT NOT NULL,
          operator_code INTEGER NOT NULL,
          operator_name TEXT NOT NULL,
          vehicle_number INTEGER NOT NULL,
          start_time TEXT,
          direction TEXT,
          observation_count INTEGER NOT NULL,
          max_speed_kph REAL NOT NULL,
          first_observed_at INTEGER,
          last_observed_at INTEGER,
          peak_observed_at INTEGER,
          bluesky_post_id TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS observations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          bus_id INTEGER NOT NULL,
          timestamp INTEGER NOT NULL,
          latitude REAL NOT NULL,
          longitude REAL NOT NULL,
          speed_kph REAL NOT NULL,
          direction REAL NOT NULL,
          acceleration REAL NOT NULL,
          offset_from_schedule INTEGER NOT NULL,
          gps INTEGER NOT NULL,
          doors_open INTEGER NOT NULL,
          FOREIGN KEY (bus_id) REFERENCES buses(id) ON DELETE CASCADE
        );
      `);
      const busColumns = db.prepare("PRAGMA table_info(buses)").all() as Array<{ name: string }>;
      const hasDirectionColumn = busColumns.some((column) => column.name === "direction");
      if (!hasDirectionColumn) {
        db.exec("ALTER TABLE buses ADD COLUMN direction TEXT");
      }
      ensurePassingColumns(db);
      insertBus = db.prepare(`
        INSERT INTO buses (
          line,
          operator_code,
          operator_name,
          vehicle_number,
          start_time,
          direction,
          observation_count,
          max_speed_kph,
          first_observed_at,
          last_observed_at,
          peak_observed_at
        ) VALUES (
          @line,
          @operator_code,
          @operator_name,
          @vehicle_number,
          @start_time,
          @direction,
          @observation_count,
          @max_speed_kph,
          @first_observed_at,
          @last_observed_at,
          @peak_observed_at
        )
      `);
      insertObservation = db.prepare(`
        INSERT INTO observations (
          bus_id,
          timestamp,
          latitude,
          longitude,
          speed_kph,
          direction,
          acceleration,
          offset_from_schedule,
          gps,
          doors_open
        ) VALUES (
          @bus_id,
          @timestamp,
          @latitude,
          @longitude,
          @speed_kph,
          @direction,
          @acceleration,
          @offset_from_schedule,
          @gps,
          @doors_open
        )
      `);
    } catch (error) {
      initError = error;
      console.error(`SQLite sink failed to initialize ${dbPath}:`, error);
      try {
        db?.close();
      } catch (closeError) {
        console.error("SQLite sink failed to close database:", closeError);
      } finally {
        db = null;
        insertBus = null;
        insertObservation = null;
      }
    }
  };

  const enqueue = <T>(task: () => Promise<T>): Promise<T | null> => {
    const operation = queue.then(task).catch((error) => {
      console.error("Passing store error:", error);
      return null;
    });
    queue = operation.then(() => undefined);
    return operation;
  };

  return {
    savePassing: (vehicleData: VehicleData): Promise<number | null> =>
      enqueue(async () => {
        await init();
        if (initError || !db || !insertBus || !insertObservation) return null;
        const observations = vehicleData.observations;
        if (!observations.length) return null;
        const peak = observations.reduce((prev, curr) => (curr.speed > prev.speed ? curr : prev));
        const first = observations[0];
        const last = observations[observations.length - 1];
        const insertTransaction = db.transaction(() => {
          const busResult = insertBus!.run({
            line: vehicleData.line,
            operator_code: vehicleData.operatorCode,
            operator_name: vehicleData.operatorName,
            vehicle_number: vehicleData.vehicleNumber,
            start_time: vehicleData.startTime,
            direction: vehicleData.direction === "northbound" ? "N" : "S",
            observation_count: observations.length,
            max_speed_kph: peak.speed,
            first_observed_at: first.timestamp,
            last_observed_at: last.timestamp,
            peak_observed_at: peak.timestamp
          });
          const busId = Number(busResult.lastInsertRowid);
          for (const observation of observations) {
            insertObservation!.run({
              bus_id: busId,
              timestamp: observation.timestamp,
              latitude: observation.latitude,
              longitude: observation.longitude,
              speed_kph: observation.speed,
              direction: observation.direction,
              acceleration: observation.acceleration,
              offset_from_schedule: observation.offsetFromSchedule,
              gps: observation.gps ? 1 : 0,
              doors_open: observation.doorsOpen ? 1 : 0
            });
          }
          return busId;
        });
        return insertTransaction();
      }),
    linkBlueskyPost: async (busId: number, postId: string): Promise<void> => {
      await enqueue(async () => {
        await init();
        if (!db) return;
        if (!isPostId(postId)) throw new Error("Invalid Bluesky post ID");
        db.prepare("UPDATE buses SET bluesky_post_id = ? WHERE id = ? AND bluesky_post_id IS NULL").run(postId, busId);
      });
    }
  };
};
