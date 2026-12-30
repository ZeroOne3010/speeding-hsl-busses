import { createServer, Server, ServerResponse } from "http";
import { readFileSync } from "fs";
import path from "path";
import { PeriodKind, StatsPeriod, createPeriod } from "./stats";
import { DEFAULT_STATS_CACHE_DIR, listSnapshotIndex, loadSnapshot } from "./stats-store";

import { loadScheduleSnapshot } from "./stats-schedule";
import { createYearPeriod, listYearSnapshots, loadYearSnapshot } from "./stats-year";

const SITE_FILES: Record<string, { fileName: string; contentType: string }> = {
  "/": { fileName: "index.html", contentType: "text/html; charset=utf-8" },
  "/theme.js": { fileName: "theme.js", contentType: "text/javascript; charset=utf-8" },
  "/stats.js": { fileName: "stats.js", contentType: "text/javascript; charset=utf-8" },
  "/schedule-grid.js": { fileName: "schedule-grid.js", contentType: "text/javascript; charset=utf-8" },
  "/year-overview.js": { fileName: "year-overview.js", contentType: "text/javascript; charset=utf-8" },
  "/stats.css": { fileName: "stats.css", contentType: "text/css; charset=utf-8" }
};

const getSnapshotDataPath = (period: StatsPeriod): string => "/data/v4/" + period.kind + "/" + period.start + ".json";

const sendJson = (response: ServerResponse, data: unknown, cacheControl: string): void => {
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", cacheControl);
  response.end(JSON.stringify(data));
};

export const startStatsServer = (
  dbPath: string,
  port: number,
  host = "127.0.0.1",
  cacheDir = DEFAULT_STATS_CACHE_DIR,
  siteDir = path.join(process.cwd(), "stats-site")
): Server => {
  const server = createServer((request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
    );
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" }).end();
      return;
    }
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const siteFile = SITE_FILES[url.pathname];
      if (siteFile) {
        response.setHeader("Content-Type", siteFile.contentType);
        response.end(readFileSync(path.join(siteDir, siteFile.fileName)));
        return;
      }
      // Fresh URLs for corrected snapshots; previous responses were marked immutable.
      if (/^\/data\/(?:v3\/)?(?:index\.json|(?:week|month)\/\d{4}-\d{2}-\d{2}\.json)$/.test(url.pathname)) {
        response
          .writeHead(307, {
            Location: url.pathname.replace(/^\/data\/(?:v3\/)?/, "/data/v4/"),
            "Cache-Control": "no-store"
          })
          .end();
        return;
      }
      if (url.pathname === "/data/v4/index.json") {
        // Keep the index small; histograms live in the individual reports.
        const index = listSnapshotIndex(dbPath, cacheDir).map((summary) => ({
          ...summary,
          url: getSnapshotDataPath(summary.period)
        }));
        sendJson(response, index, "public, max-age=300");
        return;
      }

      if (url.pathname === "/data/year-v1/index.json") {
        const index = listYearSnapshots(dbPath, cacheDir).map(({ period }) => ({
          period, url: "/data/year-v1/" + period.start + ".json"
        }));
        sendJson(response, index, "public, max-age=300");
        return;
      }
      const yearMatch = url.pathname.match(/^\/data\/year-v1\/(\d{4}-01-01)\.json$/);
      if (yearMatch) {
        try {
          createYearPeriod(yearMatch[1]);
        } catch {
          response.writeHead(400).end("Virheellinen ajanjakso.");
          return;
        }
        const snapshot = loadYearSnapshot(dbPath, yearMatch[1], cacheDir);
        if (!snapshot) response.writeHead(404).end("Ei löytynyt.");
        else sendJson(response, snapshot, "public, max-age=31536000, immutable");
        return;
      }

      const scheduleMatch = url.pathname.match(/^\/data\/schedule-v1\/(week|month)\/(\d{4}-\d{2}-\d{2})\.json$/);
      if (scheduleMatch) {
        const kind = scheduleMatch[1] as PeriodKind;
        const start = scheduleMatch[2];
        try {
          createPeriod(kind, start);
        } catch {
          response.writeHead(400).end("Virheellinen ajanjakso.");
          return;
        }
        const snapshot = loadScheduleSnapshot(dbPath, kind, start, cacheDir);
        if (!snapshot) response.writeHead(404).end("Ei löytynyt.");
        else sendJson(response, snapshot, "public, max-age=31536000, immutable");
        return;
      }

      const snapshotMatch = url.pathname.match(/^\/data\/v4\/(week|month)\/(\d{4}-\d{2}-\d{2})\.json$/);
      if (!snapshotMatch) {
        response.writeHead(404).end("Ei löytynyt.");
        return;
      }
      const kind = snapshotMatch[1] as PeriodKind;
      const startDate = snapshotMatch[2];
      try {
        createPeriod(kind, startDate);
      } catch {
        response.writeHead(400).end("Virheellinen ajanjakso.");
        return;
      }
      const snapshot = loadSnapshot(dbPath, kind, startDate, cacheDir);
      if (!snapshot) {
        response.writeHead(404).end("Ei löytynyt.");
        return;
      }
      sendJson(response, snapshot, "public, max-age=31536000, immutable");
    } catch (error) {
      console.error("Statistics request failed", error);
      response.writeHead(503).end("Tilastot eivät ole juuri nyt saatavilla.");
    }
  });
  server.on("error", (error) => console.error("Stats server error", error));
  return server.listen(port, host);
};
