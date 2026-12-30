import { BskyAgent, RichText } from "@atproto/api";
import { createCanvas, loadImage } from "canvas";
import path from "path";
import {
  PERIOD_KINDS,
  StatsPeriod,
  PeriodKind,
  StatsReport,
  parseDate,
  addDays,
  getLatestCompletedPeriod
} from "./stats";
import { DEFAULT_STATS_CACHE_DIR, loadSnapshot } from "./stats-store";
import { ScheduleSnapshot, loadScheduleSnapshot } from "./stats-schedule";

const { createScheduleGrid } = require(path.join(process.cwd(), "stats-site", "schedule-grid.js")) as {
  createScheduleGrid: (report: ScheduleSnapshot, metric: "median" | "p95") => string;
};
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
  const hashtag = period.kind === "week" ? "\n#PuksunBussit_viikkotilasto" : "";
  return `${title}: ${numberFormat.format(total.n)} ohitusta. ${speedLimitText} ${formatCoverage(
    report
  )}\n${getReportUrl(period, baseUrl)}${hashtag}`;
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

export const createSummaryChart = async (schedule: ScheduleSnapshot): Promise<Buffer> => {
  const image = await loadImage(Buffer.from(createScheduleGrid(schedule, "median")));
  const canvas = createCanvas(image.width, image.height);
  canvas.getContext("2d").drawImage(image, 0, 0);
  return canvas.toBuffer("image/png");
};

export const publishReport = async (
  agent: BskyAgent,
  report: StatsReport,
  schedule: ScheduleSnapshot,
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

  const richText = new RichText({ text: createSummaryText(report, baseUrl) });
  richText.detectFacetsWithoutResolution();
  if (schedule.period.kind !== report.period.kind || schedule.period.start !== report.period.start) {
    throw new Error("Schedule statistics period does not match");
  }
  const chartBuffer = await renderChart(schedule);
  const upload = await agent.uploadBlob(chartBuffer, { encoding: "image/png" });
  const altText =
    "Kuusi kuvaajaa: linjojen 61(N), 69 ja 70 huippunopeuksien mediaanit etelään ja pohjoiseen. " +
    "Värit erottavat etuajassa, ajallaan, myöhässä ja erittäin myöhässä kulkevat bussit. " +
    (report.period.kind === "week" ? "Aika neljän tunnin jaksoissa. " : "Aika päivittäin. ") +
    "Vain vähintään viiden ohituksen ryhmät näytetään. Katkoviiva yhdistää pisteet puuttuvien jaksojen yli. Keltainen viiva on 30 km/h. Tarkat arvot tilastosivulla.";
  await agent.api.com.atproto.repo.createRecord({
    repo,
    collection,
    rkey,
    record: {
      $type: collection,
      text: richText.text,
      createdAt: new Date().toISOString(),
      langs: ["fi"],
      embed: { $type: "app.bsky.embed.images", images: [{ image: upload.data.blob, alt: altText }] },
      facets: richText.facets
    }
  });
};

// End dates are the first local dates after completed periods.
export const getPublishablePeriods = (firstEndDate: string, now = Date.now(), includeMonthly = false): StatsPeriod[] => {
  parseDate(firstEndDate);
  const kinds = includeMonthly ? PERIOD_KINDS : (["week"] as const);
  return kinds.map((kind) => getLatestCompletedPeriod(kind, now)).filter((period) => period.end >= firstEndDate);
};

export const startStatsPublisher = (
  dbPath: string,
  username: string,
  password: string,
  baseUrl: string,
  firstEndDate: string,
  includeMonthly = false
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
      const reports = getPublishablePeriods(firstEndDate, Date.now(), includeMonthly)
        .filter((period) => lastPublishedPeriod.get(period.kind) !== period.start)
        .flatMap((period) => {
          const report = loadSnapshot(dbPath, period.kind, period.start);
          const schedule = loadScheduleSnapshot(dbPath, period.kind, period.start, DEFAULT_STATS_CACHE_DIR);
          return report && report.total.n > 0 && schedule ? [{ report, schedule }] : [];
        });
      if (!reports.length) return;

      const agent = new BskyAgent({ service: "https://bsky.social" });
      await agent.login({ identifier: username, password });
      for (const { report, schedule } of reports) {
        await publishReport(agent, report, schedule, baseUrl);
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
