import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import Database from "better-sqlite3";
import { BskyAgent } from "@atproto/api";
import { inferMissingDirections, directionFromMovement } from "./stats-directions";
import { createPeriod, getLatestCompletedPeriod, readReport, readReports, getCompletedPeriodsSince, histogramQuantile } from "./stats";
import { StatsSnapshot, backfillSnapshots, loadSnapshot, listSnapshots, listSnapshotIndex, exportSnapshots } from "./stats-store";
import { getPublishablePeriods, createSummaryRecordKey, createSummaryText, publishReport } from "./stats-bluesky";
import { startStatsServer } from "./stats-server";
import { publishReportFiles } from "./stats-static";

const createDatabaseFixture = () => {
  const tempDir = mkdtempSync(join(tmpdir(), "puksun-test-"));
  const dbPath = join(tempDir, "data.db");
  const period = createPeriod("month", "2026-11-01");
  const db = new Database(dbPath);
  db.exec(
    "CREATE TABLE buses(id INTEGER PRIMARY KEY, line TEXT, max_speed_kph REAL, first_observed_at INTEGER, direction TEXT); CREATE TABLE observations(id INTEGER PRIMARY KEY, bus_id INTEGER, timestamp INTEGER, latitude REAL, gps INTEGER)"
  );
  const insert = db.prepare("INSERT INTO buses(line,max_speed_kph,first_observed_at) VALUES(?,?,?)");
  for (const [line, speed, ts] of [
    ["52", 99, period.from - 1],
    ["52", 30, period.from],
    ["52", 30.1, period.from + 1],
    ["61", 33, period.from + 86400],
    ["61", 33.1, period.from + 86401],
    ["<escaped>", 45, period.to - 1],
    ["52", 0, period.to - 1],
    ["61", 99, period.to],
    ["52", 99, null]
  ])
    insert.run(line, speed, ts);
  db.close();
  return { dbPath, period, tempDir, cleanup: () => rmSync(tempDir, { recursive: true, force: true }) };
};

test("complete Helsinki week/month boundaries including DST", () => {
  assert.equal(createPeriod("week", "2026-03-23").to - createPeriod("week", "2026-03-23").from, 167 * 3600);
  assert.equal(createPeriod("week", "2026-10-19").to - createPeriod("week", "2026-10-19").from, 169 * 3600);
  assert.deepEqual(
    [createPeriod("month", "2026-11-01").from, createPeriod("month", "2026-11-01").to],
    [1793484000, 1796076000]
  );
  assert.equal(getLatestCompletedPeriod("week", Date.parse("2026-12-27T22:05:00Z")).start, "2026-12-14");
  assert.equal(getLatestCompletedPeriod("week", Date.parse("2026-12-27T22:15:00Z")).start, "2026-12-21");
  assert.equal(getLatestCompletedPeriod("month", Date.parse("2026-12-31T22:15:00Z")).start, "2026-12-01");
  assert.throws(() => createPeriod("month", "2026-02-30"));
  assert.throws(() => createPeriod("week", "2026-12-22"));
});

test("one retained passing per row; strict threshold and exclusive end; coverage", () => {
  const { dbPath, period, cleanup } = createDatabaseFixture();
  try {
    const report = readReport(dbPath, period);
    assert.deepEqual(report.total, {
      n: 5,
      over30: 4,
      over33: 2,
      max: 45,
      peakSpeeds: [
        [30, 1],
        [30.1, 1],
        [33, 1],
        [33.1, 1],
        [45, 1]
      ]
    });
    assert.equal(report.daysObserved, 3);
    assert.equal(report.daysInPeriod, 30);
    assert.deepEqual(
      report.lines.find((line) => line.line === "52"),
      {
        line: "52",
        n: 2,
        over30: 1,
        over33: 0,
        max: 30.1,
        peakSpeeds: [
          [30, 1],
          [30.1, 1]
        ]
      }
    );
    assert.match(
      createSummaryText(report, "https://puksunbussit.example"),
      /https:\/\/puksunbussit.example\/\?period=month&start=2026-11-01/
    );
    const empty = readReport(dbPath, createPeriod("month", "2026-09-01"));
    assert.equal(empty.total.max, null);
  } finally {
    cleanup();
  }
});

test("historical impossible peak is excluded without changing raw data; 100 is included", () => {
  const { dbPath, period, cleanup } = createDatabaseFixture();
  try {
    const db = new Database(dbPath);
    const insert = db.prepare("INSERT INTO buses(line,max_speed_kph,first_observed_at) VALUES(?,?,?)");
    insert.run("52", 100, period.from + 10);
    insert.run("52", 100.1, period.from + 20);
    insert.run("52", 374.4, period.from + 30);
    db.close();

    const report = readReport(dbPath, period);
    assert.equal(report.total.n, 6);
    assert.equal(report.total.max, 100);
    assert.equal(report.excludedOutliers, 2);
    assert.equal(
      report.total.peakSpeeds.some(([speed]) => speed > 100),
      false
    );
    assert.match(createSummaryText(report, "https://example.com"), /^Marraskuu 2026:/);
    assert.match(createSummaryText(report, "https://example.com"), /hylättyjä ohituksia: 2/);

    const verification = new Database(dbPath, { readonly: true });
    assert.equal(
      (verification.prepare("SELECT COUNT(*) AS n FROM buses WHERE max_speed_kph > 100").get() as { n: number }).n,
      2
    );
    verification.close();
  } finally {
    cleanup();
  }
});

test("peak-speed histograms and chronological counts preserve both DST overlap hours", () => {
  const { dbPath, cleanup } = createDatabaseFixture();
  const period = createPeriod("week", "2026-10-19");
  try {
    const db = new Database(dbPath);
    const insert = db.prepare("INSERT INTO buses(line,max_speed_kph,first_observed_at) VALUES(?,?,?)");
    const firstLocalHour = Date.parse("2026-10-25T00:30:00Z") / 1000;
    const repeatedLocalHour = Date.parse("2026-10-25T01:30:00Z") / 1000;
    insert.run("52", 31, firstLocalHour);
    insert.run("52", 35, firstLocalHour + 1);
    insert.run("61", 35, repeatedLocalHour);
    db.close();
    const report = readReport(dbPath, period);
    assert.deepEqual(report.total.peakSpeeds, [
      [31, 1],
      [35, 2]
    ]);
    assert.deepEqual(report.timeOfDay, [
      {
        hour: 3,
        n: 3,
        over30: 3,
        over33: 2,
        max: 35,
        peakSpeeds: [
          [31, 1],
          [35, 2]
        ]
      }
    ]);
    assert.deepEqual(report.hourly, [
      { start: Math.floor(firstLocalHour / 3600) * 3600, n: 2, over30: 2, over33: 1, max: 35 },
      { start: Math.floor(repeatedLocalHour / 3600) * 3600, n: 1, over30: 1, over33: 1, max: 35 }
    ]);
    assert.equal(report.daysObserved, 1);
    assert.equal(report.daysInPeriod, 7);
    assert.equal(
      report.hourly.reduce((total, hour) => total + hour.n, 0),
      report.total.n
    );
    assert.equal(
      report.timeOfDay.reduce((total, hour) => total + hour.n, 0),
      report.total.n
    );
  } finally {
    cleanup();
  }
});

test("historical archive includes completed periods, the New Year overlap and no current period", () => {
  const now = Date.parse("2026-12-27T16:00:00Z");
  const weeks = getCompletedPeriodsSince("week", "2026-01-01", now),
    months = getCompletedPeriodsSince("month", "2026-01-01", now);
  assert.equal(weeks[0].start, "2025-12-29");
  assert.equal(weeks[weeks.length - 1].start, "2026-12-14");
  assert.equal(months.length, 11);
  assert.equal(months[0].start, "2026-01-01");
  const { dbPath, period, cleanup } = createDatabaseFixture();
  try {
    const reports = readReports(dbPath, months);
    assert.deepEqual(reports[10], readReport(dbPath, period));
    assert.equal(reports[9].total.n, 1); // The row immediately before November
    assert.equal(reports[0].total.n, 0);
    const weekly = readReports(dbPath, weeks);
    assert.equal(
      weekly.reduce((n, r) => n + r.total.n, 0),
      7
    ); // Both edge rows counted only once
    for (const r of weekly) assert.deepEqual(r, readReport(dbPath, r.period));
  } finally {
    cleanup();
  }
});

test("first eligible end date prevents posting historical periods on initial enablement", () => {
  const first = "2026-12-28";
  assert.deepEqual(getPublishablePeriods(first, Date.parse("2026-12-27T16:00:00Z")), []);
  assert.deepEqual(
    getPublishablePeriods(first, Date.parse("2026-12-27T22:15:00Z")).map((p) => [p.kind, p.end]),
    [["week", "2026-12-28"]]
  );
  assert.deepEqual(
    getPublishablePeriods(first, Date.parse("2026-12-31T22:15:00Z"), "2027-01-01").map((p) => [p.kind, p.end]),
    [
      ["week", "2026-12-28"],
      ["month", "2027-01-01"]
    ]
  );
  assert.throws(() => getPublishablePeriods("2026-02-30"));
  const firstWeekly = "2027-01-04";
  assert.deepEqual(getPublishablePeriods(firstWeekly, Date.parse("2026-12-31T22:15:00Z")), []);
  const firstMonthly = "2027-01-01";
  assert.deepEqual(getPublishablePeriods(firstWeekly, Date.parse("2026-12-31T22:14:59Z"), firstMonthly), []);
  assert.deepEqual(
    getPublishablePeriods(firstWeekly, Date.parse("2026-12-31T22:15:00Z"), firstMonthly).map((p) => [p.kind, p.end]),
    [["month", "2027-01-01"]]
  );
  assert.deepEqual(
    getPublishablePeriods(firstWeekly, Date.parse("2027-01-03T22:15:00Z"), firstMonthly).map((p) => [p.kind, p.end]),
    [["week", "2027-01-04"], ["month", "2027-01-01"]]
  );
  assert.throws(() => getPublishablePeriods(firstWeekly, Date.now(), "2027-02-30"));
  assert.deepEqual(getPublishablePeriods(firstWeekly, Date.parse("2027-01-03T22:15:00Z")).map((p) => [p.kind, p.end]), [["week", "2027-01-04"]]);
  assert.deepEqual(getPublishablePeriods(firstWeekly, Date.parse("2027-02-01T10:00:00Z")).map((p) => p.kind), ["week"]);
});

test("stable valid TID per period, including week/month ending at same midnight", () => {
  const week = createPeriod("week", "2026-05-25");
  const month = createPeriod("month", "2026-05-01");
  assert.equal(week.to, month.to);
  assert.match(createSummaryRecordKey(week), /^[234567][234567abcdefghijklmnopqrstuvwxyz]{12}$/);
  assert.notEqual(createSummaryRecordKey(week), createSummaryRecordKey(month));
  assert.equal(createSummaryRecordKey(week), createSummaryRecordKey(createPeriod("week", "2026-05-25")));
});

type MockPostRecord = {
  text: string;
  facets: Array<{ index: { byteStart: number; byteEnd: number }; features: Array<{ uri?: string; tag?: string }> }>;
  embed: { $type: string };
};

test("publishing never duplicates a report on a fresh client and does not post empty periods", async () => {
  const { dbPath, period, tempDir, cleanup } = createDatabaseFixture();
  try {
    const cache = join(tempDir, "cache");
    await backfillSnapshots(dbPath, cache, Date.parse("2026-12-27T16:00:00Z"));
    const report = loadSnapshot(dbPath, "month", period.start, cache)!,
      records = new Map<string, MockPostRecord>();
    let uploads = 0;
    const mock = () =>
      ({
        session: { did: "did:plc:test" },
        api: {
          com: {
            atproto: {
              repo: {
                getRecord: async ({ rkey }: { rkey: string }) => {
                  if (!records.has(rkey)) throw { error: "RecordNotFound" };
                  return records.get(rkey);
                },
                createRecord: async ({ rkey, record }: { rkey: string; record: MockPostRecord }) => {
                  assert.ok(!records.has(rkey));
                  records.set(rkey, record);
                }
              }
            }
          }
        },
        uploadBlob: async () => {
          uploads++;
          return { data: { blob: {} } };
        }
      } as unknown as BskyAgent);
    const chart = async () => Buffer.from("fake test chart");
    const schedule = { schemaVersion: 1 as const, generatedAt: report.generatedAt, period, cells: [] };
    await publishReport(mock(), report, schedule, "https://puksunbussit.example", chart);
    await publishReport(mock(), report, schedule, "https://puksunbussit.example", chart);
    await publishReport(
      mock(),
      readReport(dbPath, createPeriod("month", "2026-09-01")),
      schedule,
      "https://puksunbussit.example",
      chart
    );
    assert.equal(records.size, 1);
    assert.equal(uploads, 1);
    const record = records.get(createSummaryRecordKey(period));
    assert.ok(record);
    const { byteStart, byteEnd } = record.facets[0].index;
    assert.equal(Buffer.from(record.text).subarray(byteStart, byteEnd).toString(), record.facets[0].features[0].uri);
    assert.equal(record.embed.$type, "app.bsky.embed.images");
    const monthlyTag = record.facets.find((facet) => facet.features[0].tag === "PuksunBussit_kuukausitilasto")!;
    assert.ok(monthlyTag);
    assert.equal(Buffer.from(record.text).subarray(monthlyTag.index.byteStart, monthlyTag.index.byteEnd).toString(), "#PuksunBussit_kuukausitilasto");
    assert.match(record.text, /Mediaani 33 km\/h, P95 –/);
    assert.doesNotMatch(record.text, /Yli 30 km\/h/);
    assert.ok(Array.from(record.text).length <= 300);

    const week = createPeriod("week", "2026-11-02");
    const weeklyReport = { ...report, period: week };
    await publishReport(mock(), weeklyReport, { ...schedule, period: week }, "https://puksunbussit.example", chart);
    const weeklyRecord = records.get(createSummaryRecordKey(week))!;
    const hashtagFacet = weeklyRecord.facets.find((facet) => facet.features[0].tag === "PuksunBussit_viikkotilasto")!;
    assert.ok(hashtagFacet);
    assert.equal(Buffer.from(weeklyRecord.text).subarray(hashtagFacet.index.byteStart, hashtagFacet.index.byteEnd).toString(), "#PuksunBussit_viikkotilasto");
    assert.ok(weeklyRecord.text.endsWith("#PuksunBussit_viikkotilasto"));
    assert.ok(Array.from(weeklyRecord.text).length <= 300);
  } finally {
    cleanup();
  }
});

test("frozen snapshots never change after raw observations change; backfill is idempotent and extends", async () => {
  const { dbPath, period, tempDir, cleanup } = createDatabaseFixture();
  const cache = join(tempDir, "cache"),
    now = Date.parse("2026-12-27T16:00:00Z");
  try {
    const previousDb = new Database(dbPath);
    previousDb.exec("CREATE TABLE stats_snapshots_v3(kind TEXT, start_date TEXT, json TEXT)");
    previousDb
      .prepare("INSERT INTO stats_snapshots_v3 VALUES(?,?,?)")
      .run("month", period.start, '{"schemaVersion":3}');
    previousDb.close();
    assert.ok((await backfillSnapshots(dbPath, cache, now)).generated > 0);
    const preservedDb = new Database(dbPath, { readonly: true });
    assert.equal(
      (preservedDb.prepare("SELECT json FROM stats_snapshots_v3").get() as { json: string }).json,
      '{"schemaVersion":3}'
    );
    preservedDb.close();
    const original = loadSnapshot(dbPath, "month", period.start, cache)!;
    assert.equal(original.total.n, 5);
    assert.equal(original.schemaVersion, 4);
    assert.equal(original.generatedAt, new Date(now).toISOString());
    const db = new Database(dbPath);
    db.prepare("INSERT INTO buses(line,max_speed_kph,first_observed_at) VALUES(?,?,?)").run("52", 55, period.from + 10);
    db.prepare("INSERT INTO buses(line,max_speed_kph,first_observed_at) VALUES(?,?,?)").run(
      "52",
      40,
      createPeriod("month", "2026-12-01").from + 20
    );
    db.close();
    assert.equal(readReport(dbPath, period).total.n, 6);
    assert.equal((await backfillSnapshots(dbPath, cache, now)).generated, 0);
    assert.deepEqual(loadSnapshot(dbPath, "month", period.start, cache), original);
    assert.equal(loadSnapshot(dbPath, "month", "2026-12-01", cache), null);
    const january = Date.parse("2027-01-01T10:00:00Z");
    assert.ok((await backfillSnapshots(dbPath, cache, january)).generated > 0);
    assert.equal(loadSnapshot(dbPath, "month", "2026-12-01", cache)!.total.n, 2);
    assert.deepEqual(loadSnapshot(dbPath, "month", period.start, cache), original);
  } finally {
    cleanup();
  }
});

test("exported JSON is preferred without opening SQLite, including after a raw DB change", async () => {
  const { dbPath, period, tempDir, cleanup } = createDatabaseFixture(),
    cache = join(tempDir, "cache");
  try {
    await backfillSnapshots(dbPath, cache, Date.parse("2026-12-27T16:00:00Z"));
    const snapshot = loadSnapshot(dbPath, "month", period.start, cache)!;
    const count = exportSnapshots(dbPath, cache, cache);
    assert.ok(count > 0);
    assert.deepEqual(JSON.parse(readFileSync(join(cache, "month", period.start + ".json"), "utf8")), snapshot);
    const broken = join(tempDir, "not-a-database");
    writeFileSync(broken, "not SQLite");
    assert.deepEqual(loadSnapshot(broken, "month", period.start, cache), snapshot);
    assert.deepEqual(loadSnapshot(join(tempDir, "nonexistent"), "month", period.start, cache), snapshot);
    assert.equal(listSnapshots(join(tempDir, "nonexistent"), cache).length, count);
    assert.equal((await backfillSnapshots(dbPath, cache, Date.parse("2026-12-27T16:00:00Z"))).generated, 0);
    assert.equal(exportSnapshots(dbPath, cache, cache), count);
  } finally {
    cleanup();
  }
});

test("snapshot index publishes weighted P95 without including speed histograms", async () => {
  const { dbPath, period, tempDir, cleanup } = createDatabaseFixture();
  const cache = join(tempDir, "cache");
  try {
    const db = new Database(dbPath);
    const insert = db.prepare("INSERT INTO buses(line,max_speed_kph,first_observed_at) VALUES (?,?,?)");
    for (let i = 0; i < 20; i++) insert.run("69", 31 + i, period.from + 60 + i);
    db.close();
    await backfillSnapshots(dbPath, cache, Date.parse("2026-12-27T16:00:00Z"));
    const report = loadSnapshot(dbPath, "month", period.start, cache)!;
    const summary = listSnapshotIndex(dbPath, cache).find(({ period: p }) => p.kind === "month" && p.start === period.start)!;
    assert.equal(summary.total.p95, histogramQuantile(report.total.peakSpeeds, report.total.n, 0.95));
    assert.equal(histogramQuantile([[30, 19], [50, 1]], 20, 0.95), 31);
    assert.equal("peakSpeeds" in summary.total, false);
  } finally {
    cleanup();
  }
});

test("HTTP serves frozen JSON plus static client, and never generates on a request", async () => {
  const { dbPath, period, tempDir, cleanup } = createDatabaseFixture(),
    cache = join(tempDir, "cache");
  const publicDir = join(tempDir, "public");
  publishReportFiles(dbPath, publicDir, cache);
  const server = startStatsServer(publicDir, 0);
  try {
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = "http://127.0.0.1:" + addr.port;
    const jsonUrl = base + "/data/v4/month/2026-11-01.json";
    assert.equal((await fetch(jsonUrl)).status, 404);
    assert.equal(listSnapshots(dbPath, cache).length, 0);
    const response = await fetch(base + "/?period=month&start=2026-11-01");
    assert.equal(response.status, 200);
    const page = await response.text();
    assert.match(page, /stats.js/);
    assert.match(page, /theme.js/);
    assert.match(page, /theme-options/);
    assert.match(page, /language-options/);
    assert.match(page, /language.js/);
    const languageScript = await fetch(base + "/language.js");
    assert.equal(languageScript.status, 200);
    assert.match(languageScript.headers.get("content-type") ?? "", /javascript/);
    const themeScript = await fetch(base + "/theme.js");
    assert.equal(themeScript.status, 200);
    assert.match(themeScript.headers.get("content-type") ?? "", /javascript/);
    assert.match(await themeScript.text(), /localStorage/);
    const js = await fetch(base + "/stats.js");
    assert.equal(js.status, 200);
    assert.match(await js.text(), /loadCalendarPage/);
    assert.equal((await fetch(base + "/stats.css")).status, 200);
    await backfillSnapshots(dbPath, cache, Date.parse("2026-12-27T16:00:00Z"));
    assert.equal((await fetch(jsonUrl)).status, 404);
    publishReportFiles(dbPath, publicDir, cache);
    const snapshotResponse = await fetch(jsonUrl);
    assert.equal(snapshotResponse.status, 200);
    assert.match(snapshotResponse.headers.get("cache-control") ?? "", /immutable/);
    const snapshot = (await snapshotResponse.json()) as StatsSnapshot;
    assert.equal(snapshot.total.n, 5);
    assert.equal(snapshot.lines.find((line) => line.line === "<escaped>")?.n, 1);
    const index = (await (await fetch(base + "/data/v4/index.json")).json()) as Array<{
      url: string;
      total: Omit<StatsSnapshot["total"], "peakSpeeds"> & { p95: number | null; peakSpeeds?: never };
    }>;
    const monthly = index.find((r) => r.url === "/data/v4/month/2026-11-01.json");
    assert.equal(monthly?.total.n, 5);
    assert.equal(monthly?.total.peakSpeeds, undefined);
    assert.equal(monthly?.total.p95, null);
    assert.equal(
      snapshot.hourly.reduce((total, hour) => total + hour.n, 0),
      5
    );
    assert.equal((await fetch(base + "/data/v4/month/2026-02-30.json")).status, 400);
    assert.equal((await fetch(base + "/data/v4/month/2099-01-01.json")).status, 404);
    assert.equal((await fetch(jsonUrl, { method: "POST" })).status, 405);
    assert.equal((await fetch(base + "/database")).status, 404);
    exportSnapshots(dbPath, cache, cache);
    rmSync(dbPath);
    assert.deepEqual(await (await fetch(jsonUrl)).json(), snapshot);
    assert.equal((await fetch(base + "/data/v4/index.json")).status, 200);
    assert.equal(existsSync(dbPath), false);
  } finally {
    server.close();
    cleanup();
  }
});

test("infer historical GPS direction without mutating measurements; preserve unknown and stored directions", async () => {
  const { dbPath, period, cleanup } = createDatabaseFixture();
  try {
    const db = new Database(dbPath);
    const insertBus = db.prepare("INSERT INTO buses(line,max_speed_kph,first_observed_at,direction) VALUES(?,?,?,?)");
    const insertPosition = db.prepare("INSERT INTO observations(bus_id,timestamp,latitude,gps) VALUES(?,?,?,?)");
    const now = period.from + 7200;
    const north = Number(insertBus.run("52", 40, now, null).lastInsertRowid);
    const south = Number(insertBus.run("52", 45, now, null).lastInsertRowid);
    const unknown = Number(insertBus.run("61", 35, now, null).lastInsertRowid);
    const stored = Number(insertBus.run("61", 36, now, "N").lastInsertRowid);
    // Force observations for one passing to straddle the batch boundary.
    insertPosition.run(north, now + 10, 60.245, 1);
    const padding = db.transaction(() => {
      for (let i = 0; i < 8192; i++) insertPosition.run(0, now, 60.245, 1);
    });
    padding();
    insertPosition.run(north, now, 60.244, 1);
    insertPosition.run(south, now, 60.246, 1);
    insertPosition.run(south, now + 10, 60.245, 1);
    insertPosition.run(unknown, now, 60.245, 1);
    insertPosition.run(unknown, now + 10, 60.24505, 1);
    insertPosition.run(unknown, now + 20, 60.247, 0);
    insertPosition.run(stored, now, 60.246, 1);
    insertPosition.run(stored, now + 10, 60.244, 1);
    db.close();

    assert.equal(directionFromMovement(60.245, 60.245), "unknown");
    const inferred = await inferMissingDirections(dbPath, [period]);
    assert.equal(inferred.get(north), "N");
    assert.equal(inferred.get(south), "S");
    assert.equal(inferred.get(unknown), "unknown");
    assert.equal(inferred.has(stored), false);
    await backfillSnapshots(dbPath, undefined, Date.parse("2026-12-27T16:00:00Z"));
    const report = loadSnapshot(dbPath, "month", period.start)!;
    const groups = report.lineHours.filter((group) => group.hour === 2);
    assert.deepEqual(
      groups.map((group) => [group.line, group.direction, group.peakSpeeds]),
      [
        ["52", "N", [[40, 1]]],
        ["52", "S", [[45, 1]]],
        ["61", "N", [[36, 1]]],
        ["61", "unknown", [[35, 1]]]
      ]
    );
    assert.equal(
      report.lineHours.reduce((sum, group) => sum + group.peakSpeeds.reduce((n, [, count]) => n + count, 0), 0),
      report.total.n
    );
    const verify = new Database(dbPath, { readonly: true });
    assert.equal(
      (verify.prepare("SELECT direction FROM buses WHERE id = ?").get(north) as { direction: string | null }).direction,
      null
    );
    verify.close();
  } finally {
    cleanup();
  }
});
