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
  getLatestCompletedPeriod,
  histogramQuantile
} from "./stats";
import { DEFAULT_STATS_CACHE_DIR, loadSnapshot } from "./stats-store";
import { ScheduleSnapshot, loadScheduleSnapshot } from "./stats-schedule";
import { YearPeriod, YearSnapshot, getLatestCompletedYear, loadYearSnapshot } from "./stats-year";

const { createScheduleGrid } = require(path.join(process.cwd(), "stats-site", "schedule-grid.js")) as {
  createScheduleGrid: (report: ScheduleSnapshot | YearSnapshot, metric: "median" | "p95") => string;
};
const { createYearOverview } = require(path.join(process.cwd(), "stats-site", "year-overview.js")) as {
  createYearOverview: (report: YearSnapshot) => string;
};
const numberFormat = new Intl.NumberFormat("fi-FI", { maximumFractionDigits: 1 });
const dateFormat = new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC" });
const monthFormat = new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC", month: "long", year: "numeric" });
const percentage = (passingCount: number, total: number): number => (total ? (100 * passingCount) / total : 0);
const formatPercentage = (passingCount: number, total: number): string =>
  total ? numberFormat.format(percentage(passingCount, total)) + " %" : "–";

const formatSpeed = (value: number | null): string => value === null ? "–" : numberFormat.format(value) + " km/h";

const formatPeriodLabel = (period: StatsPeriod): string => {
  if (period.kind === "month") {
    const month = monthFormat.format(parseDate(period.start));
    return month.charAt(0).toUpperCase() + month.slice(1);
  }
  return dateFormat.format(parseDate(period.start)) + "–" + dateFormat.format(parseDate(addDays(period.end, -1)));
};

const getReportUrl = (period: StatsPeriod | YearPeriod, baseUrl: string): string =>
  baseUrl.replace(/\/$/, "") + "/?period=" + period.kind + "&start=" + period.start;

const formatCoverage = (report: Pick<StatsReport, "daysObserved" | "daysInPeriod" | "excludedOutliers">): string =>
  `Mittauksia ${report.daysObserved}/${report.daysInPeriod} päivältä.` +
  (report.excludedOutliers ? ` Mittausvirheiden vuoksi hylättyjä ohituksia: ${report.excludedOutliers}.` : "");

export const createSummaryText = (report: StatsReport, baseUrl: string): string => {
  const { period, total } = report;
  const title = (period.kind === "week" ? "Viikko " : "") + formatPeriodLabel(period);
  const median = total.n >= 5 ? histogramQuantile(total.peakSpeeds, total.n, 0.5) : null;
  const p95 = total.n >= 20 ? histogramQuantile(total.peakSpeeds, total.n, 0.95) : null;
  const hashtag = period.kind === "week" ? "#PuksunBussit_viikkotilasto" : "#PuksunBussit_kuukausitilasto";
  return `${title}: ${numberFormat.format(total.n)} ohitusta. Mediaani ${formatSpeed(median)}, P95 ${formatSpeed(p95)}. Yli 33 km/h: ${formatPercentage(total.over33, total.n)}. ${formatCoverage(report)}\n${getReportUrl(period, baseUrl)}\n${hashtag}`;
};

export const createYearSummaryText = (report: YearSnapshot, baseUrl: string): string => {
  const { period, total } = report;
  return `Vuosi ${period.start.slice(0, 4)}: ${numberFormat.format(total.n)} ohitusta. Mediaani ${formatSpeed(total.median)}, P95 ${formatSpeed(total.p95)}. Yli 33 km/h: ${formatPercentage(total.over33, total.n)}. ${formatCoverage(report)}\n${getReportUrl(period, baseUrl)}\n#PuksunBussit_vuositilasto`;
};

// Feed posts require timestamp identifiers (TIDs). Reserve the last three clock IDs
// for summary posts; the existing bot uses ordinary generated TIDs.
export const createSummaryRecordKey = (period: StatsPeriod | YearPeriod): string => {
  const alphabet = "234567abcdefghijklmnopqrstuvwxyz";
  let timestampMicros = period.to * 1000000;
  let encodedTimestamp = "";
  for (let digit = 0; digit < 11; digit++) {
    encodedTimestamp = alphabet[timestampMicros % 32] + encodedTimestamp;
    timestampMicros = Math.floor(timestampMicros / 32);
  }
  return encodedTimestamp + (period.kind === "year" ? "zx" : period.kind === "week" ? "zy" : "zz");
};

const renderSvg = async (svg: string): Promise<Buffer> => {
  const image = await loadImage(Buffer.from(svg));
  const canvas = createCanvas(image.width, image.height);
  canvas.getContext("2d").drawImage(image, 0, 0);
  return canvas.toBuffer("image/png");
};

export const createSummaryChart = (schedule: ScheduleSnapshot | YearSnapshot): Promise<Buffer> =>
  renderSvg(createScheduleGrid(schedule, "median"));

export const createYearChart = (report: YearSnapshot): Promise<Buffer> =>
  renderSvg(createYearOverview(report));

type SummaryImage = { render: () => Promise<Buffer>; alt: string };

const publishSummary = async (
  agent: BskyAgent,
  period: StatsPeriod | YearPeriod,
  text: string,
  charts: SummaryImage[]
): Promise<void> => {
  const repo = agent.session?.did;
  if (!repo) throw new Error("Bluesky session missing");
  const collection = "app.bsky.feed.post";
  const rkey = createSummaryRecordKey(period);
  try {
    await agent.api.com.atproto.repo.getRecord({ repo, collection, rkey });
    return;
  } catch (error) {
    if ((error as { error?: string }).error !== "RecordNotFound") throw error;
  }

  const richText = new RichText({ text });
  richText.detectFacetsWithoutResolution();
  const images = [];
  for (const chart of charts) {
    const upload = await agent.uploadBlob(await chart.render(), { encoding: "image/png" });
    images.push({ image: upload.data.blob, alt: chart.alt });
  }
  await agent.api.com.atproto.repo.createRecord({
    repo,
    collection,
    rkey,
    record: {
      $type: collection,
      text: richText.text,
      createdAt: new Date().toISOString(),
      langs: ["fi"],
      embed: { $type: "app.bsky.embed.images", images },
      facets: richText.facets
    }
  });
};

const scheduleAltText = (kind: PeriodKind | "year"): string =>
  "Kuusi kuvaajaa: linjojen 61(N), 69 ja 70 huippunopeuksien mediaanit etelään ja pohjoiseen. " +
  "Värit erottavat etuajassa, ajallaan, myöhässä ja erittäin myöhässä kulkevat bussit. " +
  (kind === "year" ? "Aika kuukausittain. " : kind === "week" ? "Aika neljän tunnin jaksoissa. " : "Aika päivittäin. ") +
  "Vain vähintään viiden ohituksen ryhmät näytetään. Katkoviiva yhdistää pisteet puuttuvien jaksojen yli. Keltainen viiva on 30 km/h. Tarkat arvot tilastosivulla.";

export const publishReport = async (
  agent: BskyAgent,
  report: StatsReport,
  schedule: ScheduleSnapshot,
  baseUrl: string,
  renderChart = createSummaryChart
): Promise<void> => {
  if (!report.total.n) return;
  if (schedule.period.kind !== report.period.kind || schedule.period.start !== report.period.start) {
    throw new Error("Schedule statistics period does not match");
  }
  await publishSummary(agent, report.period, createSummaryText(report, baseUrl), [
    { render: () => renderChart(schedule), alt: scheduleAltText(report.period.kind) }
  ]);
};

export const publishYearReport = async (
  agent: BskyAgent,
  report: YearSnapshot,
  baseUrl: string,
  renderOverview = createYearChart,
  renderSchedule = createSummaryChart
): Promise<void> => {
  if (!report.total.n) return;
  await publishSummary(agent, report.period, createYearSummaryText(report, baseUrl), [
    { render: () => renderOverview(report), alt: "Vuoden ohitusten määrä, mediaani, P95 ja yli 33 km/h ajaneiden osuus. Kuukausittaiset kuvaajat yli 33 km/h ajaneiden osuudesta, huippunopeuksista (mediaani, P25–P75, P95) ja ohitusten määrästä. Tarkat luvut tilastosivulla." },
    { render: () => renderSchedule(report), alt: scheduleAltText("year") }
  ]);
};

// End dates are the first local dates after completed periods.
export const getPublishablePeriods = (firstWeekEndDate: string, now = Date.now(), firstMonthEndDate?: string): StatsPeriod[] => {
  const firstEndDates = { week: firstWeekEndDate, month: firstMonthEndDate };
  return PERIOD_KINDS.flatMap((kind) => {
    const firstEndDate = firstEndDates[kind];
    if (!firstEndDate) return [];
    parseDate(firstEndDate);
    const period = getLatestCompletedPeriod(kind, now);
    return period.end >= firstEndDate ? [period] : [];
  });
};

export const getPublishableYear = (firstEndDate: string, now = Date.now()): YearPeriod | null => {
  parseDate(firstEndDate);
  const year = getLatestCompletedYear(now);
  return year.end >= firstEndDate ? year : null;
};

export const startStatsPublisher = (
  dbPath: string,
  username: string,
  password: string,
  baseUrl: string,
  firstWeekEndDate: string,
  firstMonthEndDate?: string,
  firstYearEndDate?: string
): NodeJS.Timeout => {
  parseDate(firstWeekEndDate);
  if (firstMonthEndDate) parseDate(firstMonthEndDate);
  if (firstYearEndDate) parseDate(firstYearEndDate);
  let publishing = false;
  const lastPublishedPeriod = new Map<PeriodKind | "year", string>();
  const publishNewReports = async (): Promise<void> => {
    if (publishing) {
      return;
    }
    publishing = true;
    try {
      const reports = getPublishablePeriods(firstWeekEndDate, Date.now(), firstMonthEndDate)
        .filter((period) => lastPublishedPeriod.get(period.kind) !== period.start)
        .flatMap((period) => {
          const report = loadSnapshot(dbPath, period.kind, period.start);
          const schedule = loadScheduleSnapshot(dbPath, period.kind, period.start, DEFAULT_STATS_CACHE_DIR);
          return report && report.total.n > 0 && schedule ? [{ report, schedule }] : [];
        });
      const year = firstYearEndDate ? getPublishableYear(firstYearEndDate) : null;
      const yearlyReport = year && lastPublishedPeriod.get("year") !== year.start
        ? loadYearSnapshot(dbPath, year.start, DEFAULT_STATS_CACHE_DIR)
        : null;
      if (!reports.length && !yearlyReport?.total.n) return;

      const agent = new BskyAgent({ service: "https://bsky.social" });
      await agent.login({ identifier: username, password });
      for (const { report, schedule } of reports) {
        await publishReport(agent, report, schedule, baseUrl);
        lastPublishedPeriod.set(report.period.kind, report.period.start);
      }
      if (yearlyReport?.total.n) {
        await publishYearReport(agent, yearlyReport, baseUrl);
        lastPublishedPeriod.set("year", yearlyReport.period.start);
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
