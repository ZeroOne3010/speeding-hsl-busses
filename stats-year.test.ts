import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { once } from "events";
import Database from "better-sqlite3";
import { BskyAgent, RichText } from "@atproto/api";
import { loadImage } from "canvas";
import { createPeriod, readReport } from "./stats";
import {
  createYearPeriod,
  getLatestCompletedYear,
  backfillYearSnapshots,
  loadYearSnapshot,
  exportYearSnapshots
} from "./stats-year";
import { startStatsServer } from "./stats-server";
import { publishReportFiles } from "./stats-static";
import {
  createSummaryRecordKey,
  createSummaryChart,
  createYearChart,
  createYearSummaryText,
  getPublishablePeriods,
  getPublishableYear,
  publishYearReport
} from "./stats-bluesky";

test("year boundary follows Helsinki midnight and collector grace; weekly and yearly publication are independent", () => {
  const before = Date.parse("2026-12-31T22:14:59Z");
  const after = Date.parse("2026-12-31T22:15:00Z");
  assert.equal(getLatestCompletedYear(before).start, "2025-01-01");
  assert.equal(getLatestCompletedYear(after).start, "2026-01-01");
  assert.equal(getPublishableYear("2027-01-01", before), null);
  const year = getPublishableYear("2027-01-01", after)!;
  assert.equal(year.end, "2027-01-01");
  assert.deepEqual(getPublishablePeriods("2027-01-04", after), []);
  assert.equal(getPublishableYear("2027-01-01", Date.parse("2027-12-31T22:15:00Z"))?.start, "2027-01-01");
  const month = createPeriod("month", "2026-12-01");
  assert.equal(year.to, month.to);
  assert.notEqual(createSummaryRecordKey(year), createSummaryRecordKey(month));
  const leap = createYearPeriod("2024-01-01");
  assert.equal(leap.to - leap.from, 366 * 86400);
  assert.throws(() => createYearPeriod("2026-02-01"));
});

test("yearly report uses frozen monthly histograms and exact month-level schedule groups; no early year, immutable JSON and two-image post", async () => {
  const dir = mkdtempSync(join(tmpdir(), "year-test-"));
  const dbPath = join(dir, "buses.db");
  const cache = join(dir, "cache");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE buses(id INTEGER PRIMARY KEY, line TEXT, direction TEXT, max_speed_kph REAL, first_observed_at INTEGER);
    CREATE TABLE observations(id INTEGER PRIMARY KEY, bus_id INTEGER, timestamp INTEGER, latitude REAL, gps INTEGER,
      speed_kph REAL, offset_from_schedule INTEGER);
  `);
  const bus = db.prepare("INSERT INTO buses(line,direction,max_speed_kph,first_observed_at) VALUES('61','N',?,?)");
  const point = db.prepare(
    "INSERT INTO observations(bus_id,timestamp,latitude,gps,speed_kph,offset_from_schedule) VALUES(?,?,60.245,1,?,0)"
  );
  const add = (speed: number, time: number) => {
    const id = bus.run(speed, time).lastInsertRowid;
    point.run(id, time, speed);
  };
  const nov = createPeriod("month", "2026-11-01");
  const dec = createPeriod("month", "2026-12-01");
  const publicDir = join(dir, "public");
  publishReportFiles(dbPath, publicDir, cache);
  const server = startStatsServer(publicDir, 0);
  try {
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const url = "http://127.0.0.1:" + addr.port + "/data/year-v1/";
    for (let i = 0; i < 5; i++) add(28 + i * 2, nov.from + i * 86400);
    for (let i = 0; i < 20; i++) add(40, dec.from + i * 86400);
    add(101, dec.from + 100);
    const frozenReports = new Map([nov, dec].map((p) => [p.start, readReport(dbPath, p)]));
    const loadMonth = (start: string) => frozenReports.get(start) ?? null;
    const before = Date.parse("2026-12-30T12:00:00Z");
    const after = Date.parse("2027-01-01T04:00:00Z");
    assert.equal((await backfillYearSnapshots(dbPath, [nov, dec], cache, loadMonth, before)).generated, 0);
    assert.deepEqual(await (await fetch(url + "index.json")).json(), []);
    assert.equal((await fetch(url + "2026-01-01.json")).status, 404);
    assert.equal((await backfillYearSnapshots(dbPath, [nov, dec], cache, loadMonth, after)).generated, 1);
    const report = loadYearSnapshot(dbPath, "2026-01-01", cache)!;
    assert.equal(report.total.n, 25);
    assert.equal(report.total.median, 40); // not the average of monthly medians (36)
    assert.equal(report.total.p25, 40);
    assert.equal(report.total.p75, 40);
    assert.equal(report.total.p95, 40);
    assert.equal(report.total.over33, 22);
    assert.equal(report.daysObserved, 25);
    assert.equal(report.daysInPeriod, 365);
    assert.equal(report.excludedOutliers, 1);
    assert.equal(report.months[0], null);
    assert.equal(report.months[10]?.n, 5);
    assert.equal(report.months[10]?.p25, 30);
    assert.equal(report.months[10]?.p75, 34);
    assert.equal(report.months[10]?.p95, null);
    assert.equal(report.months[11]?.p95, 40);
    assert.deepEqual(
      report.cells.map(({ slot, n, median }) => [slot, n, median]),
      [
        [10, 5, 32],
        [11, 20, 40]
      ]
    );
    add(100, dec.from + 20);
    assert.equal((await backfillYearSnapshots(dbPath, [nov, dec], cache, loadMonth, after + 1000)).generated, 0);
    assert.equal((await fetch(url + "2026-01-01.json")).status, 404);
    publishReportFiles(dbPath, publicDir, cache);
    const response = await fetch(url + "2026-01-01.json");
    assert.match(response.headers.get("cache-control")!, /immutable/);
    assert.deepEqual(await response.json(), report);
    assert.equal(((await (await fetch(url + "index.json")).json()) as unknown[]).length, 1);
    assert.equal(exportYearSnapshots(dbPath, cache, cache), 3);
    db.close();
    rmSync(dbPath);
    assert.deepEqual(await (await fetch(url + "2026-01-01.json")).json(), report);

    for (const png of [await createYearChart(report), await createSummaryChart(report)]) {
      const decoded = await loadImage(png);
      assert.equal(decoded.width, 1200);
      assert.equal(decoded.height, 900);
      assert.ok(png.length < 1000000);
    }
    const { createScheduleGrid } = require("./stats-site/schedule-grid.js");
    assert.equal((createScheduleGrid(report, "median").match(/<circle /g) ?? []).length, 2);
    assert.equal((createScheduleGrid(report, "p95").match(/<circle /g) ?? []).length, 1);
    const { createYearOverview } = require("./stats-site/year-overview.js");
    assert.match(createYearOverview(report), /P95, km\/h/);
    assert.doesNotMatch(createYearOverview(report), /Yli 30 km\/h/);
    assert.match(createYearOverview(report), /Yli 33 km\/h ajaneiden osuus/);
    assert.match(createYearOverview(report), /P25–P75 \(50 %\)/);
    assert.equal((createYearOverview(report).match(/<polygon /g) ?? []).length, 1);
    const gap = { ...report, months: [...report.months] };
    gap.months[9] = gap.months[11];
    gap.months[10] = null;
    assert.equal((createYearOverview(gap).match(/<polygon /g) ?? []).length, 0);
    assert.match(createYearOverview(report, true, false), /viewBox="0 210 1200 690"/);

    let uploads = 0;
    let record: any;
    const agent = {
      session: { did: "did:plc:test" },
      api: {
        com: {
          atproto: {
            repo: {
              getRecord: async () => {
                if (!record) throw { error: "RecordNotFound" };
                return record;
              },
              createRecord: async ({ record: newRecord }: any) => {
                record = newRecord;
              }
            }
          }
        }
      },
      uploadBlob: async () => {
        uploads++;
        return { data: { blob: {} } };
      }
    } as unknown as BskyAgent;
    const chart = async () => Buffer.from("chart");
    await publishYearReport(agent, report, "https://speeding-hsl-busses.fly.dev", chart, chart);
    await publishYearReport(agent, report, "https://speeding-hsl-busses.fly.dev", chart, chart);
    assert.equal(uploads, 2);
    assert.equal(record.embed.images.length, 2);
    const tag = record.facets.find((f: any) => f.features[0].tag === "PuksunBussit_vuositilasto");
    assert.ok(tag);
    assert.equal(
      Buffer.from(record.text).subarray(tag.index.byteStart, tag.index.byteEnd).toString(),
      "#PuksunBussit_vuositilasto"
    );
    assert.ok(
      new RichText({ text: createYearSummaryText(report, "https://speeding-hsl-busses.fly.dev") }).graphemeLength < 300
    );
  } finally {
    server.close();
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
