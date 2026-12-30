import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { once } from "events";
import Database from "better-sqlite3";
import { loadImage } from "canvas";
import { createPeriod } from "./stats";
import { getScheduleCategory } from "./constants";
import {
  backfillScheduleSnapshots,
  exportScheduleSnapshots,
  loadScheduleSnapshot,
  readScheduleReports
} from "./stats-schedule";
import { backfillSnapshots } from "./stats-store";
import { createSummaryChart } from "./stats-bluesky";
import { startStatsServer } from "./stats-server";
import { publishReportFiles } from "./stats-static";

const fixture = () => {
  const directory = mkdtempSync(join(tmpdir(), "schedule-test-"));
  const dbPath = join(directory, "data.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE buses(id INTEGER PRIMARY KEY, line TEXT, direction TEXT, max_speed_kph REAL, first_observed_at INTEGER);
    CREATE TABLE observations(id INTEGER PRIMARY KEY, bus_id INTEGER, timestamp INTEGER, latitude REAL, gps INTEGER,
      speed_kph REAL, offset_from_schedule INTEGER);
  `);
  const bus = db.prepare("INSERT INTO buses(line,direction,max_speed_kph,first_observed_at) VALUES(?,?,?,?)");
  const point = db.prepare(
    "INSERT INTO observations(bus_id,timestamp,latitude,gps,speed_kph,offset_from_schedule) VALUES(?,?,?,1,?,?)"
  );
  const add = (
    line: string,
    direction: string | null,
    peak: number,
    time: number,
    offset: number | null,
    north = true
  ) => {
    const id = Number(bus.run(line, direction, peak, time).lastInsertRowid);
    point.run(id, time, 60.245, 20, 200); // early at entry, whatever the peak category is
    point.run(id, time + 1, north ? 60.246 : 60.244, peak, offset);
    point.run(id, time + 2, north ? 60.247 : 60.243, peak, 200); // tied peak, later offset must not win
  };
  return {
    directory,
    dbPath,
    db,
    add,
    cleanup: () => {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };
};

test("schedule categories have the same exact boundaries as individual graphs", () => {
  assert.deepEqual([-241, -240, -239, -120, -119, 119, 120].map(getScheduleCategory), [
    "very late",
    "very late",
    "late",
    "late",
    "on time",
    "on time",
    "early"
  ]);
});

test("one peak per passing; grouped 61/61N; true directions; Helsinki time slots and DST; no small-group fabricated values", async () => {
  const { dbPath, db, add, cleanup } = fixture();
  try {
    const week = createPeriod("week", "2026-10-19");
    const month = createPeriod("month", "2026-10-01");
    add("69", "N", 31, week.from - 10, -1);
    // Both Sunday 03:xx hours belong to the same wall-clock four-hour slot.
    const first = Date.parse("2026-10-25T00:30:00Z") / 1000;
    const second = Date.parse("2026-10-25T01:30:00Z") / 1000;
    add("61", null, 30, first, -240, false);
    add("61N", "S", 40, second, -241);
    add("69", "N", 38, second, 120);
    add("70", "S", 35, second, -120);
    add("70", "S", 45, second + 4 * 3600, -119);
    add("70", "S", 101, second, -120);
    add("70", "N", 40, second, null);
    add("71", "S", 40, second, -240);
    add("69", "N", 42, week.to, 120);
    db.close();

    const [weekly, monthly] = await readScheduleReports(dbPath, [week, month]);
    const combined = weekly.cells.find(({ line }) => line === "61(N)");
    assert.deepEqual(combined, {
      line: "61(N)",
      direction: "S",
      category: "very late",
      slot: 36,
      n: 2,
      median: 35,
      p95: 39.5
    });
    assert.equal(monthly.cells.find(({ line }) => line === "61(N)")?.slot, 24);
    assert.deepEqual(
      weekly.cells.filter(({ line }) => line === "70").map(({ slot, category }) => [slot, category]),
      [
        [36, "late"],
        [37, "on time"]
      ]
    );
    assert.equal(
      weekly.cells.reduce((n, cell) => n + cell.n, 0),
      5
    );
    assert.equal(
      monthly.cells.reduce((n, cell) => n + cell.n, 0),
      7
    );
  } finally {
    cleanup();
  }
});

test("schedule snapshots are immutable, cacheable, and served without calculating on request", async () => {
  const { directory, dbPath, db, add, cleanup } = fixture();
  const cache = join(directory, "cache");
  const period = createPeriod("week", "2026-12-21");
  const publicDir = join(directory, "public");
  publishReportFiles(dbPath, publicDir, cache);
  const server = startStatsServer(publicDir, 0);
  try {
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const url = "http://127.0.0.1:" + addr.port + "/data/schedule-v1/week/" + period.start + ".json";
    assert.equal((await fetch(url)).status, 404);
    for (let i = 0; i < 20; i++) add("61", "N", 30 + i, period.from + 7200, -1);
    assert.equal(await backfillScheduleSnapshots(dbPath, [period], cache), 1);
    await backfillSnapshots(dbPath, cache, Date.parse("2026-12-28T01:00:00Z"));
    publishReportFiles(dbPath, publicDir, cache);
    const response = await fetch(url);
    assert.match(response.headers.get("cache-control")!, /immutable/);
    const snapshot = (await response.json()) as NonNullable<ReturnType<typeof loadScheduleSnapshot>>;
    assert.equal(snapshot.cells[0].median, 39.5);
    assert.equal(snapshot.cells[0].p95, 48.05);
    add("61", "N", 70, period.from + 7200, -1);
    assert.equal(await backfillScheduleSnapshots(dbPath, [period], cache), 0);
    assert.deepEqual(await (await fetch(url)).json(), snapshot);
    assert.equal(exportScheduleSnapshots(dbPath, [period], cache, cache), 1);
    db.close();
    rmSync(dbPath);
    assert.deepEqual(await (await fetch(url)).json(), snapshot);
    const image = await createSummaryChart(snapshot);
    const decoded = await loadImage(image);
    assert.equal(decoded.width, 1200);
    assert.equal(decoded.height, 900);
    assert.ok(image.length < 1000000);
  } finally {
    server.close();
    cleanup();
  }
});

test("SVG bridges sparse slots with dashed segments and never invents points", () => {
  const { createScheduleGrid } = require("./stats-site/schedule-grid.js");
  const period = createPeriod("week", "2026-12-21");
  const cells = [
    { line: "61(N)", direction: "N", category: "late", slot: 1, n: 20, median: 35, p95: 44 },
    { line: "61(N)", direction: "N", category: "late", slot: 2, n: 4, median: 35, p95: 44 },
    { line: "61(N)", direction: "N", category: "late", slot: 3, n: 20, median: 36, p95: 45 },
    { line: "61(N)", direction: "N", category: "early", slot: 4, n: 5, median: 31, p95: 48 },
    { line: "61(N)", direction: "N", category: "late", slot: 4, n: 20, median: 36.5, p95: 45 }
  ];
  const median = createScheduleGrid({ period, cells }, "median");
  assert.equal((median.match(/<circle /g) ?? []).length, 4);
  assert.equal((median.match(/stroke-width="2.5"/g) ?? []).length, 2);
  assert.equal((median.match(/stroke-dasharray="6 5"/g) ?? []).length, 1);
  const p95 = createScheduleGrid({ period, cells }, "p95");
  assert.equal((p95.match(/<circle /g) ?? []).length, 3);
  assert.equal((p95.match(/stroke-dasharray="6 5"/g) ?? []).length, 1);
  assert.equal((p95.match(/>45<\/text>/g) ?? []).length, 6);
});

test("SVG always shows the 30 km/h reference when the shared axis expands to 15–50", () => {
  const { createScheduleGrid } = require("./stats-site/schedule-grid.js");
  const period = createPeriod("week", "2026-12-21");
  const cells = [
    { line: "61(N)", direction: "S", category: "on time", slot: 1, n: 20, median: 19, p95: 19 },
    { line: "69", direction: "N", category: "late", slot: 1, n: 20, median: 49, p95: 49 }
  ];
  const svg = createScheduleGrid({ period, cells }, "median");
  assert.equal((svg.match(/stroke="#aa8121" stroke-width="2"/g) ?? []).length, 6);
  assert.equal((svg.match(/>15<\/text>/g) ?? []).length, 6);
  assert.equal((svg.match(/>50<\/text>/g) ?? []).length, 6);
});
