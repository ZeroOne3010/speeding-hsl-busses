import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { once } from "events";
import { gzipSync } from "zlib";
import Database from "better-sqlite3";
import { applyPostBackfill, publishCalendar, DayArchive } from "./stats-calendar";
import { publishReportFiles, writeJsonFile } from "./stats-static";
import { startStatsServer } from "./stats-server";
import { createPassingPostText } from "./sinks/bluesky";
import { VehicleData } from "./types";

test("date tags are clickable and use Helsinki passing-start date even across midnight", () => {
  const vehicleData = {
    observations: [
      { timestamp: Date.parse("2026-12-30T21:59:30Z") / 1000 },
      { timestamp: Date.parse("2026-12-30T22:00:30Z") / 1000 }
    ]
  } as VehicleData;
  const text = createPassingPostText("Bussi 61 – pohjoiseen.", vehicleData);
  assert.ok(text.text.endsWith("#PuksunBussit_20261230"));
  const tag = text.facets?.find((f) => f.features[0].$type === "app.bsky.richtext.facet#tag");
  assert.ok(tag);
  assert.equal(
    Buffer.from(text.text).subarray(tag.index.byteStart, tag.index.byteEnd).toString(),
    "#PuksunBussit_20261230"
  );
});

test("backfill links only the matching passing; calendar and report requests are static files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calendar-test-"));
  const dbPath = join(dir, "buses.db");
  const directory = join(dir, "public");
  const cache = join(dir, "cache");
  const file = join(dir, "backfill.ndjson.gz");
  const db = new Database(dbPath);
  const time = Date.parse("2026-06-25T04:20:00Z") / 1000;
  db.exec(
    "CREATE TABLE buses(id INTEGER PRIMARY KEY, line TEXT, direction TEXT, max_speed_kph REAL, first_observed_at INTEGER, last_observed_at INTEGER)"
  );
  const insert = db.prepare("INSERT INTO buses VALUES(?,?,?,?,?,?)");
  insert.run(1, "69", "N", 90.6, time, time + 60);
  insert.run(2, "61", "S", 35, time + 60, time + 120);
  insert.run(3, "70", "N", 374.4, time + 120, time + 180);
  const gzip = (rows: unknown[]) => writeFileSync(file, gzipSync(rows.map((r) => JSON.stringify(r)).join("\n")));
  const server = startStatsServer(directory, 0);
  try {
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const url = "http://127.0.0.1:" + addr.port + "/data/";
    gzip([
      [1, time, time + 61, "3mp3lcghwdl2j"],
      [2, time + 1, time + 90, "3mp3l2qcaoq2f"]
    ]);
    assert.equal(await applyPostBackfill(dbPath, file), 1);
    gzip([[1, time, time + 15, "3mp3l2qcaoq2f"]]);
    await applyPostBackfill(dbPath, file);
    const row = db.prepare("SELECT peak_observed_at,bluesky_post_id FROM buses WHERE id=1").get();
    assert.deepEqual(row, { peak_observed_at: time + 61, bluesky_post_id: "3mp3lcghwdl2j" });
    const data: DayArchive = {
      date: "2026-06-25",
      passings: [],
      unmatchedPosts: [
        ["07:20", "69", "N", 90.6, "3mp3lcghwdl2j", null],
        ["07:01", "61", "S", null, "3mp3l2qcaoq2f", "near"]
      ]
    };
    writeJsonFile(join(directory, "day-v1", "2026-06-25.json"), data);
    const now = Date.parse("2026-06-25T10:00:00Z");
    publishReportFiles(dbPath, directory, cache);
    await publishCalendar(dbPath, directory, now);
    const day = (await (await fetch(url + "day-v1/2026-06-25.json")).json()) as DayArchive;
    assert.equal(day.passings.length, 3);
    assert.deepEqual(
      day.passings.find((r) => r[1] === "69"),
      ["07:21", "69", "N", 90.6, "3mp3lcghwdl2j"]
    );
    assert.equal(day.passings.find((r) => r[1] === "61")?.[4], null);
    assert.equal(day.unmatchedPosts.length, 1);
    const month = (await (await fetch(url + "calendar-v1/2026-06-01.json")).json()) as any;
    assert.deepEqual(month.days[0], { date: "2026-06-25", n: 2, over33: 2, posted: 2 });
    const old = readFileSync(join(directory, "day-v1", "2026-06-25.json"), "utf8");
    // Disconnection and removal of the database cannot affect request handling.
    db.close();
    rmSync(dbPath);
    assert.deepEqual(await (await fetch(url + "day-v1/2026-06-25.json")).json(), day);
    assert.equal(await (await fetch(url + "day-v1/2026-06-25.json")).text(), old);
    assert.equal((await fetch(url + "v4/index.json")).status, 200);
    assert.equal((await fetch(url + "puksun-post-backfill.ndjson.gz")).status, 404);
    assert.equal((await fetch(url + "day-v1/2026-02-30.json")).status, 400);
  } finally {
    server.close();
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
