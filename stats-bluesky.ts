import { BskyAgent } from "@atproto/api";
import { ChartJSNodeCanvas } from "chartjs-node-canvas";
import { ChartConfiguration } from "chart.js";
import {
  PERIOD_KINDS,
  StatsPeriod,
  PeriodKind,
  StatsReport,
  parseDate,
  addDays,
  getLatestCompletedPeriod
} from "./stats";
import { StatsSnapshot, loadSnapshot } from "./stats-store";

const MAX_CHART_LINES = 12;
const numberFormat = new Intl.NumberFormat("fi-FI", { maximumFractionDigits: 1 });
const dateFormat = new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC" });
const monthFormat = new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC", month: "long", year: "numeric" });
const percentage = (passingCount: number, total: number): number => (total ? (100 * passingCount) / total : 0);
const formatPercentage = (passingCount: number, total: number): string =>
  total ? numberFormat.format(percentage(passingCount, total)) + " %" : "–";

const formatPeriodLabel = (period: StatsPeriod): string => {
  if (period.kind === "month") {
    const month = monthFormat.format(parseDate(period.start));
    return month.charAt(0).toUpperCase() + month.slice(1);
  }
  return dateFormat.format(parseDate(period.start)) + "–" + dateFormat.format(parseDate(addDays(period.end, -1)));
};

const getReportUrl = (period: StatsPeriod, baseUrl: string): string =>
  baseUrl.replace(/\/$/, "") + "/?period=" + period.kind + "&start=" + period.start;

const formatCoverage = (report: StatsReport): string =>
  `Mittauksia ${report.daysObserved}/${report.daysInPeriod} päivältä.` +
  (report.excludedOutliers ? ` Mittausvirheiden vuoksi hylättyjä ohituksia: ${report.excludedOutliers}.` : "");

export const createSummaryText = (report: StatsReport, baseUrl: string): string => {
  const { period, total } = report;
  const title = (period.kind === "week" ? "Viikko " : "") + formatPeriodLabel(period);
  const speedLimitText = `Yli 30 km/h: ${formatPercentage(total.over30, total.n)}; yli 33 km/h: ${formatPercentage(
    total.over33,
    total.n
  )}.`;
  return `${title}: ${numberFormat.format(total.n)} ohitusta. ${speedLimitText} ${formatCoverage(
    report
  )}\n${getReportUrl(period, baseUrl)}`;
};

// Feed posts require timestamp identifiers (TIDs). Reserve the last two clock IDs
// for summary posts; the existing bot uses ordinary generated TIDs.
export const createSummaryRecordKey = (period: StatsPeriod): string => {
  const alphabet = "234567abcdefghijklmnopqrstuvwxyz";
  let timestampMicros = period.to * 1000000;
  let encodedTimestamp = "";
  for (let digit = 0; digit < 11; digit++) {
    encodedTimestamp = alphabet[timestampMicros % 32] + encodedTimestamp;
    timestampMicros = Math.floor(timestampMicros / 32);
  }
  return encodedTimestamp + (period.kind === "week" ? "zy" : "zz");
};

const getChartLines = (report: StatsReport): StatsReport["lines"] =>
  [...report.lines].sort((first, second) => second.n - first.n).slice(0, MAX_CHART_LINES);

export const createSummaryChart = async (report: StatsReport): Promise<Buffer> => {
  const lines = getChartLines(report);
  const rows = [report.total, ...lines];
  const canvas = new ChartJSNodeCanvas({
    width: 1024,
    height: Math.max(500, 180 + (lines.length + 1) * 42),
    backgroundColour: "white"
  });
  const configuration: ChartConfiguration = {
    type: "bar",
    data: {
      labels: ["Kaikki (" + report.total.n + ")", ...lines.map((line) => "Linja " + line.line + " (" + line.n + ")")],
      datasets: [
        {
          label: "≤ 30 km/h",
          data: rows.map((row) => percentage(row.n - row.over30, row.n)),
          backgroundColor: "#1c8763"
        },
        {
          label: "30 < nopeus ≤ 33 km/h",
          data: rows.map((row) => percentage(row.over30 - row.over33, row.n)),
          backgroundColor: "#e8bc5c"
        },
        {
          label: "> 33 km/h",
          data: rows.map((row) => percentage(row.over33, row.n)),
          backgroundColor: "#b33442"
        }
      ]
    },
    options: {
      indexAxis: "y",
      responsive: false,
      animation: false,
      scales: {
        x: { stacked: true, min: 0, max: 100, ticks: { callback: (value) => value + " %", font: { size: 16 } } },
        y: { stacked: true, ticks: { font: { size: 17 } } }
      },
      plugins: {
        title: { display: true, text: "Puksun bussit · " + formatPeriodLabel(report.period), font: { size: 22 } },
        subtitle: {
          display: true,
          text:
            "Tallennetut ohitukset · " +
            formatCoverage(report) +
            (report.lines.length > MAX_CHART_LINES ? " · 12 eniten mitattua linjaa" : "")
        },
        legend: { position: "bottom", labels: { font: { size: 16 } } }
      }
    }
  };
  return canvas.renderToBuffer(configuration);
};

export const publishReport = async (
  agent: BskyAgent,
  report: StatsReport,
  baseUrl: string,
  renderChart = createSummaryChart
): Promise<void> => {
  if (!report.total.n) {
    return;
  }
  const repo = agent.session?.did;
  if (!repo) {
    throw new Error("Bluesky session missing");
  }
  const collection = "app.bsky.feed.post";
  const rkey = createSummaryRecordKey(report.period);
  try {
    await agent.api.com.atproto.repo.getRecord({ repo, collection, rkey });
    return;
  } catch (error) {
    if ((error as { error?: string }).error !== "RecordNotFound") {
      throw error;
    }
  }

  const text = createSummaryText(report, baseUrl);
  const chartBuffer = await renderChart(report);
  const upload = await agent.uploadBlob(chartBuffer, { encoding: "image/png" });
  const altText =
    "Ohitusten nopeusjakauma linjoittain. " +
    getChartLines(report)
      .map(
        (line) =>
          `Linja ${line.line}: ${line.n}, yli 30 ${formatPercentage(line.over30, line.n)}, yli 33 ${formatPercentage(
            line.over33,
            line.n
          )}.`
      )
      .join(" ");
  const url = getReportUrl(report.period, baseUrl);
  const byteStart = Buffer.byteLength(text.slice(0, text.lastIndexOf(url)));
  await agent.api.com.atproto.repo.createRecord({
    repo,
    collection,
    rkey,
    record: {
      $type: collection,
      text,
      createdAt: new Date().toISOString(),
      langs: ["fi"],
      embed: { $type: "app.bsky.embed.images", images: [{ image: upload.data.blob, alt: altText }] },
      facets: [
        {
          index: { byteStart, byteEnd: byteStart + Buffer.byteLength(url) },
          features: [{ $type: "app.bsky.richtext.facet#link", uri: url }]
        }
      ]
    }
  });
};

// End dates are the first local dates after completed periods.
export const getPublishablePeriods = (firstEndDate: string, now = Date.now()): StatsPeriod[] => {
  parseDate(firstEndDate);
  return PERIOD_KINDS.map((kind) => getLatestCompletedPeriod(kind, now)).filter((period) => period.end >= firstEndDate);
};

export const startStatsPublisher = (
  dbPath: string,
  username: string,
  password: string,
  baseUrl: string,
  firstEndDate: string
): NodeJS.Timeout => {
  parseDate(firstEndDate);
  let publishing = false;
  const lastPublishedPeriod = new Map<PeriodKind, string>();
  const publishNewReports = async (): Promise<void> => {
    if (publishing) {
      return;
    }
    publishing = true;
    try {
      const reports = getPublishablePeriods(firstEndDate)
        .filter((period) => lastPublishedPeriod.get(period.kind) !== period.start)
        .map((period) => loadSnapshot(dbPath, period.kind, period.start))
        .filter((report): report is StatsSnapshot => !!report && report.total.n > 0);
      if (!reports.length) {
        return;
      }

      const agent = new BskyAgent({ service: "https://bsky.social" });
      await agent.login({ identifier: username, password });
      for (const report of reports) {
        await publishReport(agent, report, baseUrl);
        lastPublishedPeriod.set(report.period.kind, report.period.start);
      }
    } catch (error) {
      console.error("Stats publisher failed", error);
    } finally {
      publishing = false;
    }
  };
  void publishNewReports();
  return setInterval(publishNewReports, 60 * 60 * 1000);
};
