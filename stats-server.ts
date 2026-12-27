import { createServer, Server, ServerResponse } from "http";
import { readFileSync } from "fs";
import path from "path";
import { PeriodKind, StatsPeriod, createPeriod } from "./stats";
import { DEFAULT_STATS_CACHE_DIR, listSnapshots, loadSnapshot } from "./stats-store";

const SITE_FILES: Record<string, { fileName: string; contentType: string }> = {
  "/": { fileName: "index.html", contentType: "text/html; charset=utf-8" },
  "/stats.js": { fileName: "stats.js", contentType: "text/javascript; charset=utf-8" },
  "/stats.css": { fileName: "stats.css", contentType: "text/css; charset=utf-8" }
};

const getSnapshotDataPath = (period: StatsPeriod): string => "/data/v3/" + period.kind + "/" + period.start + ".json";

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
      // Fresh URLs for corrected snapshots; v2 responses were marked immutable.
      if (url.pathname === "/data/index.json" || /^\/data\/(week|month)\/\d{4}-\d{2}-\d{2}\.json$/.test(url.pathname)) {
        response
          .writeHead(307, {
            Location: url.pathname.replace("/data/", "/data/v3/"),
            "Cache-Control": "no-store"
          })
          .end();
        return;
      }
      if (url.pathname === "/data/v3/index.json") {
        // Keep the index small; histograms live in the individual reports.
        const index = listSnapshots(dbPath, cacheDir).map(
          ({ period, total, daysObserved, daysInPeriod, excludedOutliers }) => {
            const { peakSpeeds, ...counts } = total;
            return {
              period,
              total: counts,
              daysObserved,
              daysInPeriod,
              excludedOutliers,
              url: getSnapshotDataPath(period)
            };
          }
        );
        sendJson(response, index, "public, max-age=300");
        return;
      }

      const snapshotMatch = url.pathname.match(/^\/data\/v3\/(week|month)\/(\d{4}-\d{2}-\d{2})\.json$/);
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
