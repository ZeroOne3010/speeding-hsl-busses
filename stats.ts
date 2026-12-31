import Database from "better-sqlite3";
import { isPlausibleSpeed } from "./constants";

export const PERIOD_KINDS = ["week", "month"] as const;
export type PeriodKind = typeof PERIOD_KINDS[number];
export type StatsPeriod = {
  kind: PeriodKind;
  start: string;
  end: string;
  from: number; // Inclusive Unix timestamp in seconds.
  to: number; // Exclusive Unix timestamp in seconds.
};

// The compact field names are part of the frozen JSON format.
type PassingCounts = { n: number; over30: number; over33: number; max: number | null };
type SpeedHistogram = [speedKph: number, passingCount: number][];
type SpeedDistribution = PassingCounts & { peakSpeeds: SpeedHistogram };
type LineStats = SpeedDistribution & { line: string };
type TimeOfDayStats = SpeedDistribution & { hour: number };
export type PassingDirection = "N" | "S" | "unknown";
type LineHourStats = { line: string; direction: PassingDirection; hour: number; peakSpeeds: SpeedHistogram };
type HourlyStats = PassingCounts & { start: number }; // Actual hour, in Unix seconds.

export type StatsReport = {
  period: StatsPeriod;
  total: SpeedDistribution;
  lines: LineStats[];
  timeOfDay: TimeOfDayStats[];
  lineHours: LineHourStats[];
  hourly: HourlyStats[];
  daysObserved: number;
  daysInPeriod: number;
  excludedOutliers: number;
};

const HELSINKI_TIME_ZONE = "Europe/Helsinki";
const SECONDS_PER_HOUR = 3600;
const REPORT_GRACE_MS = 15 * 60 * 1000;

const localDateTimeFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: HELSINKI_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23"
});

export const localDateAndHour = (timestampMs: number): { date: string; hour: number } => {
  const parts = localDateTimeFormat.formatToParts(timestampMs);
  const getPart = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)!.value;
  return { date: [getPart("year"), getPart("month"), getPart("day")].join("-"), hour: Number(getPart("hour")) };
};

export const getLocalDate = (timestampMs: number): string => localDateAndHour(timestampMs).date;

const toDateString = (date: Date): string => date.toISOString().slice(0, 10);

export const parseDate = (dateString: string): Date => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
    throw new Error("Invalid date");
  }
  const date = new Date(dateString + "T00:00:00Z");
  if (!Number.isFinite(date.getTime()) || toDateString(date) !== dateString) {
    throw new Error("Invalid date");
  }
  return date;
};

export const addDays = (dateString: string, days: number): string => {
  const date = parseDate(dateString);
  date.setUTCDate(date.getUTCDate() + days);
  return toDateString(date);
};

const addMonths = (dateString: string, months: number): string => {
  const date = parseDate(dateString);
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  return toDateString(date);
};

const startOfPeriod = (kind: PeriodKind, dateString: string): string => {
  return kind === "week"
    ? addDays(dateString, -((parseDate(dateString).getUTCDay() + 6) % 7))
    : addMonths(dateString, 0);
};

const offsetFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: HELSINKI_TIME_ZONE,
  timeZoneName: "longOffset"
});

// Helsinki midnight is on the preceding UTC date, before any DST change that day.
export const getMidnightTimestamp = (dateString: string): number => {
  const utcMidnight = parseDate(dateString).getTime();
  const offset = offsetFormat.formatToParts(utcMidnight).find((part) => part.type === "timeZoneName")?.value;
  const match = offset?.match(/^GMT([+-])(\d{2}):(\d{2})$/);
  if (!match) {
    throw new Error("Missing timezone offset");
  }
  const offsetMinutes = Number(match[2]) * 60 + Number(match[3]);
  const sign = match[1] === "+" ? 1 : -1;
  return utcMidnight / 1000 - sign * offsetMinutes * 60;
};

export const createPeriod = (kind: PeriodKind, start: string): StatsPeriod => {
  if (startOfPeriod(kind, start) !== start) {
    throw new Error("Invalid period start");
  }
  const end = kind === "week" ? addDays(start, 7) : addMonths(start, 1);
  return { kind, start, end, from: getMidnightTimestamp(start), to: getMidnightTimestamp(end) };
};

export const getLatestCompletedPeriod = (kind: PeriodKind, now = Date.now()): StatsPeriod => {
  // Give the collector time to finish passings that started before midnight.
  const currentStart = startOfPeriod(kind, getLocalDate(now - REPORT_GRACE_MS));
  const previousStart = kind === "week" ? addDays(currentStart, -7) : addMonths(currentStart, -1);
  return createPeriod(kind, previousStart);
};

export const getCompletedPeriodsSince = (kind: PeriodKind, firstDate: string, now = Date.now()): StatsPeriod[] => {
  const latest = getLatestCompletedPeriod(kind, now);
  const periods: StatsPeriod[] = [];
  let start = startOfPeriod(kind, firstDate);
  while (start <= latest.start) {
    const period = createPeriod(kind, start);
    periods.push(period);
    start = period.end;
  }
  return periods;
};

type DistributionAccumulator = PassingCounts & { histogram: Map<number, number> };
type ReportAccumulator = {
  period: StatsPeriod;
  total: DistributionAccumulator;
  lines: Map<string, DistributionAccumulator>;
  timeOfDay: Map<number, DistributionAccumulator>;
  lineHours: Map<string, { line: string; direction: PassingDirection; hour: number; histogram: Map<number, number> }>;
  hourly: Map<number, PassingCounts>;
  observedDates: Set<string>;
  daysInPeriod: number;
  excludedOutliers: number;
};
type BusPassing = { id: number; line: string; direction: string | null; speed: number; timestamp: number };

const createCounts = (): PassingCounts => ({ n: 0, over30: 0, over33: 0, max: null });

const createDistribution = (): DistributionAccumulator => ({
  ...createCounts(),
  histogram: new Map()
});

const toDistribution = ({ histogram, ...counts }: DistributionAccumulator): SpeedDistribution => ({
  ...counts,
  peakSpeeds: [...histogram.entries()].sort(([speedA], [speedB]) => speedA - speedB)
});

export const histogramQuantile = (histogram: SpeedHistogram, n: number, probability: number): number => {
  const rank = (n - 1) * probability;
  const speedAt = (index: number) => {
    for (const [speed, count] of histogram) {
      if (index < count) return speed;
      index -= count;
    }
    throw new Error("Invalid speed histogram");
  };
  const lower = speedAt(Math.floor(rank));
  return Math.round((lower + (speedAt(Math.ceil(rank)) - lower) * (rank % 1)) * 100) / 100;
};


const countPassing = (counts: PassingCounts, speedKph: number): void => {
  counts.n++;
  if (speedKph > 30) {
    counts.over30++;
  }
  if (speedKph > 33) {
    counts.over33++;
  }
  counts.max = Math.max(counts.max ?? 0, speedKph);
};

const countPassingInDistribution = (distribution: DistributionAccumulator, speedKph: number): void => {
  countPassing(distribution, speedKph);
  distribution.histogram.set(speedKph, (distribution.histogram.get(speedKph) ?? 0) + 1);
};

const getOrCreate = <K, V>(map: Map<K, V>, key: K, createValue: () => V): V => {
  const existing = map.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const value = createValue();
  map.set(key, value);
  return value;
};

const createReportAccumulator = (period: StatsPeriod): ReportAccumulator => ({
  period,
  total: createDistribution(),
  lines: new Map(),
  timeOfDay: new Map(),
  lineHours: new Map(),
  hourly: new Map(),
  observedDates: new Set(),
  daysInPeriod: 0,
  excludedOutliers: 0
});

const toReport = (report: ReportAccumulator): StatsReport => ({
  period: report.period,
  total: toDistribution(report.total),
  lines: [...report.lines.entries()]
    .map(([line, distribution]) => ({ line, ...toDistribution(distribution) }))
    .sort((first, second) => first.line.localeCompare(second.line, "fi", { numeric: true })),
  timeOfDay: [...report.timeOfDay.entries()]
    .map(([hour, distribution]) => ({ hour, ...toDistribution(distribution) }))
    .sort((first, second) => first.hour - second.hour),
  lineHours: [...report.lineHours.values()]
    .map(({ histogram, ...group }) => ({
      ...group,
      peakSpeeds: [...histogram.entries()].sort(([a], [b]) => a - b)
    }))
    .sort(
      (a, b) =>
        a.line.localeCompare(b.line, "fi", { numeric: true }) ||
        a.direction.localeCompare(b.direction) ||
        a.hour - b.hour
    ),
  hourly: [...report.hourly.entries()]
    .map(([start, counts]) => ({ start, ...counts }))
    .sort((first, second) => first.start - second.start),
  daysObserved: report.observedDates.size,
  daysInPeriod: report.daysInPeriod,
  excludedOutliers: report.excludedOutliers
});

// The supplied periods are ordered and non-overlapping. Associate each local date
// with its report so that all requested periods can be filled in one database scan.
export const readReports = (
  dbPath: string,
  periods: StatsPeriod[],
  inferredDirections: ReadonlyMap<number, PassingDirection> = new Map()
): StatsReport[] => {
  if (!periods.length) {
    return [];
  }
  const reports = periods.map(createReportAccumulator);
  const reportByDate = new Map<string, ReportAccumulator>();
  for (const report of reports) {
    for (let date = report.period.start; date < report.period.end; date = addDays(date, 1)) {
      reportByDate.set(date, report);
      report.daysInPeriod++;
    }
  }

  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    const passings = db
      .prepare(
        `
      SELECT id, line, direction, max_speed_kph AS speed, first_observed_at AS timestamp
      FROM buses
      WHERE first_observed_at >= ? AND first_observed_at < ? AND max_speed_kph > 0
    `
      )
      .iterate(periods[0].from, periods[periods.length - 1].to) as Iterable<BusPassing>;

    // Cache the local time of each actual hour, including both repeated DST hours.
    const localHourByTimestamp = new Map<number, { date: string; hour: number }>();
    for (const passing of passings) {
      const hourStart = Math.floor(passing.timestamp / SECONDS_PER_HOUR) * SECONDS_PER_HOUR;
      const localTime = getOrCreate(localHourByTimestamp, hourStart, () => localDateAndHour(hourStart * 1000));
      const report = reportByDate.get(localTime.date);
      if (!report) {
        continue;
      }

      // Older records may contain an implausible peak. Do not treat it as speeding.
      if (!isPlausibleSpeed(passing.speed)) {
        report.excludedOutliers++;
        continue;
      }

      report.observedDates.add(localTime.date);
      countPassingInDistribution(report.total, passing.speed);
      countPassingInDistribution(getOrCreate(report.lines, passing.line, createDistribution), passing.speed);
      countPassingInDistribution(getOrCreate(report.timeOfDay, localTime.hour, createDistribution), passing.speed);
      const direction =
        passing.direction === "N" || passing.direction === "S"
          ? passing.direction
          : inferredDirections.get(passing.id) ?? "unknown";
      const { histogram } = getOrCreate(
        report.lineHours,
        JSON.stringify([passing.line, direction, localTime.hour]),
        () => ({ line: passing.line, direction, hour: localTime.hour, histogram: new Map<number, number>() })
      );
      histogram.set(passing.speed, (histogram.get(passing.speed) ?? 0) + 1);
      countPassing(getOrCreate(report.hourly, hourStart, createCounts), passing.speed);
    }
    return reports.map(toReport);
  } finally {
    db.close();
  }
};

export const readReport = (dbPath: string, period: StatsPeriod): StatsReport => readReports(dbPath, [period])[0];
