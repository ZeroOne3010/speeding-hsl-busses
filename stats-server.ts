import { createServer, Server } from "http";
import { readFileSync } from "fs";
import path from "path";

const SITE_FILES: Record<string, { fileName: string; contentType: string }> = {
  "/": { fileName: "index.html", contentType: "text/html; charset=utf-8" },
  "/theme.js": { fileName: "theme.js", contentType: "text/javascript; charset=utf-8" },
  "/language.js": { fileName: "language.js", contentType: "text/javascript; charset=utf-8" },
  "/stats.js": { fileName: "stats.js", contentType: "text/javascript; charset=utf-8" },
  "/schedule-grid.js": { fileName: "schedule-grid.js", contentType: "text/javascript; charset=utf-8" },
  "/year-overview.js": { fileName: "year-overview.js", contentType: "text/javascript; charset=utf-8" },
  "/calendar.js": { fileName: "calendar.js", contentType: "text/javascript; charset=utf-8" },
  "/stats.css": { fileName: "stats.css", contentType: "text/css; charset=utf-8" }
};

const validDate = (date: string): boolean => {
  const parsed = new Date(date + "T00:00:00Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
};

// Request handling is deliberately file-only. No connection to SQLite or Bluesky.
export const startStatsServer = (
  dataDir: string,
  port: number,
  host = "127.0.0.1",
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
      if (/^\/data\/(?:v3\/)?(?:index\.json|(?:week|month)\/\d{4}-\d{2}-\d{2}\.json)$/.test(url.pathname)) {
        response
          .writeHead(307, {
            Location: url.pathname.replace(/^\/data\/(?:v3\/)?/, "/data/v4/"),
            "Cache-Control": "no-store"
          })
          .end();
        return;
      }
      const report = url.pathname.match(/^\/data\/(v4|schedule-v1)\/(week|month)\/(\d{4}-\d{2}-\d{2})\.json$/);
      const archive = url.pathname.match(/^\/data\/(year-v1|day-v1|calendar-v1)\/(\d{4}-\d{2}-\d{2})\.json$/);
      const index = /^\/data\/(v4|year-v1|day-v1)\/index\.json$/.test(url.pathname);
      if (!report && !archive && !index) {
        response.writeHead(404).end("Ei löytynyt.");
        return;
      }
      const date = report?.[3] ?? archive?.[2];
      if (
        date &&
        (!validDate(date) ||
          (report?.[2] === "week" && new Date(date + "T00:00:00Z").getUTCDay() !== 1) ||
          ((report?.[2] === "month" || archive?.[1] === "calendar-v1") && !date.endsWith("-01")) ||
          (archive?.[1] === "year-v1" && !date.endsWith("-01-01")))
      ) {
        response.writeHead(400).end("Virheellinen ajanjakso.");
        return;
      }
      const file = path.join(dataDir, url.pathname.slice("/data/".length));
      const data = readFileSync(file);
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      const mutable =
        index || url.pathname.startsWith("/data/day-v1/") || url.pathname.startsWith("/data/calendar-v1/");
      response.setHeader("Cache-Control", mutable ? "public, max-age=300" : "public, max-age=31536000, immutable");
      response.end(data);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        response.writeHead(404).end("Ei löytynyt.");
      } else {
        console.error("Statistics request failed", error);
        response.writeHead(503).end("Tilastot eivät ole juuri nyt saatavilla.");
      }
    }
  });
  server.on("error", (error) => console.error("Stats server error", error));
  return server.listen(port, host);
};
