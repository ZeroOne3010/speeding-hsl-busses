import Database from "better-sqlite3";
import { createReadStream, existsSync, readFileSync, readdirSync, unlinkSync } from "fs";
import path from "path";
import { createGunzip } from "zlib";
import { createInterface } from "readline";
import { setImmediate } from "node:timers/promises";
import { addDays, getLocalDate, getMidnightTimestamp } from "./stats";
import { ensurePassingColumns, isPostId } from "./passing-store";
import { writeJsonFile } from "./stats-static";

// Compact public rows: peak time, route, direction, speed, optional post ID.
export type DailyPassing = [string, string, string, number, string | null];
export type UnmatchedPost = [string, string, string, number | null, string, string | null];
export type DayArchive = { date: string; passings: DailyPassing[]; unmatchedPosts: UnmatchedPost[] };
type DaySummary = { date: string; n: number; over33: number; posted: number };
type BackfillRow = [number, number, number, string | null];
const datePattern = /^\d{4}-\d{2}-\d{2}\.json$/;
const timeFormat = new Intl.DateTimeFormat("fi-FI", {
  timeZone: "Europe/Helsinki",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
});
const dayPath = (directory: string, date: string) => path.join(directory, "day-v1", date + ".json");
const monthStart = (date: string) => date.slice(0, 7) + "-01";

const hasBuses = (db: Database.Database): boolean =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'buses'").get());

// Historical IDs and peak times were matched offline. Import only matching row
// identities, never overwrite a post ID recorded by the live publisher.
export const applyPostBackfill = async (dbPath: string, file: string): Promise<number> => {
  if (!existsSync(file) || !existsSync(dbPath)) return 0;
  const db = new Database(dbPath, { fileMustExist: true, timeout: 1000 });
  try {
    if (!hasBuses(db)) return 0;
    ensurePassingColumns(db);
    const update = db.prepare(`
      UPDATE buses SET peak_observed_at = COALESCE(peak_observed_at, ?),
        bluesky_post_id = COALESCE(bluesky_post_id, ?)
      WHERE id = ? AND first_observed_at = ?
    `);
    const insertBatch = db.transaction((rows: BackfillRow[]) => {
      let count = 0;
      for (const [id, first, peak, post] of rows) count += update.run(peak, post, id, first).changes;
      return count;
    });
    let count = 0;
    let batch: BackfillRow[] = [];
    const input = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of input) {
      const row = JSON.parse(line) as BackfillRow;
      if (
        !Array.isArray(row) ||
        row.length !== 4 ||
        !row.slice(0, 3).every(Number.isInteger) ||
        (row[3] !== null && (typeof row[3] !== "string" || !isPostId(row[3])))
      ) {
        throw new Error("Invalid post backfill row");
      }
      batch.push(row);
      if (batch.length >= 500) {
        count += insertBatch(batch);
        batch = [];
        await setImmediate();
      }
    }
    if (batch.length) count += insertBatch(batch);
    unlinkSync(file);
    return count;
  } finally {
    db.close();
  }
};

const readDay = (directory: string, date: string): DayArchive | null => {
  const file = dayPath(directory, date);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as DayArchive) : null;
};

const readPassings = (db: Database.Database, date: string): DailyPassing[] => {
  const rows = db
    .prepare(
      `
    SELECT line, direction, max_speed_kph AS speed, first_observed_at AS first,
      peak_observed_at AS peak, bluesky_post_id AS post
    FROM buses WHERE first_observed_at >= ? AND first_observed_at < ?
    ORDER BY COALESCE(peak_observed_at, first_observed_at), id
  `
    )
    .all(getMidnightTimestamp(date), getMidnightTimestamp(addDays(date, 1))) as {
    line: string;
    direction: string | null;
    speed: number;
    first: number;
    peak: number | null;
    post: string | null;
  }[];
  return rows.map(({ line, direction, speed, first, peak, post }) => [
    timeFormat.format(new Date((peak ?? first) * 1000)).replace(".", ":"),
    line,
    direction === "N" || direction === "S" ? direction : "?",
    speed,
    post
  ]);
};

const summarizeDay = (day: DayArchive): DaySummary => {
  const included = day.passings.filter((row) => row[3] > 0 && row[3] <= 100);
  const posted = new Set([
    ...day.passings.flatMap((row) => (row[4] ? [row[4]] : [])),
    ...day.unmatchedPosts.map((row) => row[4])
  ]);
  return {
    date: day.date,
    n: included.length,
    over33: included.filter((row) => row[3] > 33).length,
    posted: posted.size
  };
};

const dayDates = (directory: string): string[] => {
  const folder = path.join(directory, "day-v1");
  return existsSync(folder)
    ? readdirSync(folder)
        .filter((file) => datePattern.test(file))
        .map((file) => file.slice(0, -5))
        .sort()
    : [];
};

// Only regenerate today's file and yesterday during the collector's grace
// period. Historical day JSONs are immutable once exported.
export const publishCalendar = async (
  dbPath: string,
  directory: string,
  now = Date.now(),
  refreshPrevious = false
): Promise<void> => {
  const today = getLocalDate(now);
  const yesterday = addDays(today, -1);
  const dirtyMonths = new Set<string>();
  if (existsSync(dbPath)) {
    const db = new Database(dbPath, { fileMustExist: true, timeout: 1000 });
    try {
      if (hasBuses(db)) {
        ensurePassingColumns(db);
        const first = (
          db.prepare("SELECT MIN(first_observed_at) AS first FROM buses").get() as { first: number | null }
        ).first;
        if (first !== null) {
          const firstDate = getLocalDate(first * 1000);
          for (let date = firstDate; date <= today; date = addDays(date, 1)) {
            const file = dayPath(directory, date);
            const refresh =
              date === today ||
              (date === yesterday && (refreshPrevious || now - getMidnightTimestamp(today) * 1000 < 15 * 60 * 1000));
            if (!refresh && existsSync(file)) continue;
            const old = readDay(directory, date);
            const passings = readPassings(db, date);
            const matched = new Set(passings.map((row) => row[4]));
            const unmatchedPosts = (old?.unmatchedPosts ?? []).filter((row) => !matched.has(row[4]));
            if (writeJsonFile(file, { date, passings, unmatchedPosts }, !refresh)) dirtyMonths.add(monthStart(date));
            await setImmediate();
          }
        }
      }
    } finally {
      db.close();
    }
  }
  const dates = dayDates(directory);
  const months = [...new Set(dates.map(monthStart))];
  for (const month of months) {
    const file = path.join(directory, "calendar-v1", month + ".json");
    if (existsSync(file) && !dirtyMonths.has(month)) continue;
    const days = dates
      .filter((date) => monthStart(date) === month)
      .map((date) => summarizeDay(readDay(directory, date)!));
    writeJsonFile(file, { month, days });
  }
  writeJsonFile(path.join(directory, "day-v1", "index.json"), {
    months,
    first: dates[0] ?? null,
    last: dates[dates.length - 1] ?? null
  });
};

export const startCalendarJob = (dbPath: string, directory: string): NodeJS.Timeout => {
  let running = false;
  let finalizedDay = "";
  const update = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const backfill = path.join(path.dirname(dbPath), "puksun-post-backfill.ndjson.gz");
      const imported = await applyPostBackfill(dbPath, backfill);
      if (imported) console.log("Imported historical passing links/times:", imported);
      const now = Date.now();
      const today = getLocalDate(now);
      const afterGrace = now - getMidnightTimestamp(today) * 1000 >= 15 * 60 * 1000;
      await publishCalendar(dbPath, directory, now, imported > 0 || (finalizedDay !== today && afterGrace));
      if (afterGrace) finalizedDay = today;
    } catch (error) {
      console.error("Calendar export failed", error);
    } finally {
      running = false;
    }
  };
  void update();
  return setInterval(update, 15 * 60 * 1000);
};
