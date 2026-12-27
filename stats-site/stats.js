"use strict";

const HELSINKI_TIME_ZONE = "Europe/Helsinki";
const SECONDS_PER_HOUR = 3600;
const REPORT_GRACE_MS = 15 * 60 * 1000;

const query = new URLSearchParams(location.search);
const selectedPeriodKind = query.get("period") === "month" ? "month" : "week";
const reportContainer = document.getElementById("report");
const periodNavigation = document.getElementById("modes");
const dateFormat = new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC" });
const monthFormat = new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC", month: "long", year: "numeric" });
const numberFormat = new Intl.NumberFormat("fi-FI", { maximumFractionDigits: 1 });
const localDateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: HELSINKI_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});
const localHourFormat = new Intl.DateTimeFormat("fi-FI", {
  timeZone: HELSINKI_TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  timeZoneName: "shortOffset",
  hourCycle: "h23"
});

const getLocalDate = (timestampMs) => {
  const parts = localDateFormat.formatToParts(timestampMs);
  return ["year", "month", "day"].map((type) => parts.find((part) => part.type === type).value).join("-");
};

const currentYear = Number(getLocalDate(Date.now()).slice(0, 4));
const currentDate = getLocalDate(Date.now() - REPORT_GRACE_MS);
const parseDate = (dateString) => new Date(dateString + "T00:00:00Z");
const toDateString = (date) => date.toISOString().slice(0, 10);

const shiftPeriodStart = (startDate, periods) => {
  const date = parseDate(startDate);
  if (selectedPeriodKind === "month") {
    date.setUTCMonth(date.getUTCMonth() + periods);
  } else {
    date.setUTCDate(date.getUTCDate() + 7 * periods);
  }
  return toDateString(date);
};

const lastDateOfPeriod = (endDate) => {
  const date = parseDate(endDate);
  date.setUTCDate(date.getUTCDate() - 1);
  return toDateString(date);
};

const formatDate = (dateString) => dateFormat.format(parseDate(dateString));
const formatPeriodLabel = (period) => {
  if (period.kind === "month") {
    const month = monthFormat.format(parseDate(period.start));
    return month.charAt(0).toUpperCase() + month.slice(1);
  }
  return formatDate(period.start) + "–" + formatDate(lastDateOfPeriod(period.end));
};
const formatNumber = (value) => numberFormat.format(value);
const percentage = (passingCount, total) => (total ? (100 * passingCount) / total : 0);
const formatPercentage = (passingCount, total) => (total ? formatNumber(percentage(passingCount, total)) + " %" : "–");
const reportPath = (kind, startDate) => "/?period=" + kind + (startDate ? "&start=" + startDate : "");
const archivePath = (kind, year) => "/?period=" + kind + "&year=" + year;
const snapshotPath = (kind, startDate) => "/data/v3/" + kind + "/" + startDate + ".json";
const formatCoverage = (report) =>
  "Mittauksia " +
  report.daysObserved +
  "/" +
  report.daysInPeriod +
  " päivältä." +
  (report.excludedOutliers
    ? " Mittausvirheiden vuoksi hylättyjä ohituksia: " + formatNumber(report.excludedOutliers) + "."
    : "");

const createElement = (tagName, text, className) => {
  const element = document.createElement(tagName);
  if (text !== undefined) {
    element.textContent = text;
  }
  if (className) {
    element.className = className;
  }
  return element;
};

const createLink = (text, url, current = false) => {
  const link = createElement("a", text);
  link.href = url;
  if (current) {
    link.setAttribute("aria-current", "page");
  }
  return link;
};

const renderPeriodNavigation = (year, isArchive) => {
  periodNavigation.replaceChildren(
    createLink("Viikot", isArchive ? archivePath("week", year) : reportPath("week"), selectedPeriodKind === "week"),
    createLink(
      "Kuukaudet",
      isArchive ? archivePath("month", year) : reportPath("month"),
      selectedPeriodKind === "month"
    ),
    isArchive
      ? createLink("Uusin jakso", reportPath(selectedPeriodKind))
      : createLink("Arkisto", archivePath(selectedPeriodKind, year))
  );
};

const createSummaryRow = (title, detail) => {
  const row = createElement("div", undefined, "row");
  row.append(title, createElement("span", detail));
  return row;
};

const createThresholdRow = (counts) => {
  const row = createSummaryRow(
    createElement("span", "Yli 30: " + formatPercentage(counts.over30, counts.n)),
    "Yli 33: " + formatPercentage(counts.over33, counts.n)
  );
  row.classList.add("muted");
  return row;
};

const SPEED_CATEGORIES = [
  { label: "≤ 30", className: "ok", color: "#1c8763", count: (counts) => counts.n - counts.over30 },
  { label: ">30–33", className: "mild", color: "#e8bc5c", count: (counts) => counts.over30 - counts.over33 },
  { label: "> 33 km/h", className: "fast", color: "#b33442", count: (counts) => counts.over33 }
];

const createComplianceBar = (counts) => {
  const bar = createElement("div", undefined, "bar");
  bar.setAttribute("aria-hidden", "true");
  for (const category of SPEED_CATEGORIES) {
    const segment = createElement("i", undefined, category.className);
    segment.style.width = percentage(category.count(counts), counts.n) + "%";
    bar.append(segment);
  }
  return bar;
};

const createSpeedLegend = () => {
  const legend = createElement("div", undefined, "legend");
  for (const category of SPEED_CATEGORIES) {
    const item = createElement("span");
    item.append(createElement("i", undefined, category.className), document.createTextNode(category.label));
    legend.append(item);
  }
  return legend;
};

// Calculate percentiles from the sparse histogram without expanding the samples.
const calculateQuantile = (histogram, probability) => {
  const sampleCount = histogram.reduce((total, [, count]) => total + count, 0);
  if (!sampleCount) {
    return null;
  }

  const rank = (sampleCount - 1) * probability;
  const lowerIndex = Math.floor(rank);
  const upperIndex = Math.ceil(rank);
  const getSpeedAtIndex = (index) => {
    for (const [speed, count] of histogram) {
      if (index < count) {
        return speed;
      }
      index -= count;
    }
    return histogram[histogram.length - 1][0];
  };

  const lowerSpeed = getSpeedAtIndex(lowerIndex);
  return lowerSpeed + (getSpeedAtIndex(upperIndex) - lowerSpeed) * (rank - lowerIndex);
};

const getSpeedScaleMaximum = (report) => Math.max(40, Math.ceil((report.total.max ?? 40) / 10) * 10);

const createSpeedRange = (histogram, scaleMaximum) => {
  const range = createElement("div", undefined, "speed-range");
  if (!histogram.length) {
    range.append(createElement("span", "Ei mittauksia", "muted"));
    return range;
  }

  const minimum = histogram[0][0];
  const maximum = histogram[histogram.length - 1][0];
  const lowerQuartile = calculateQuantile(histogram, 0.25);
  const median = calculateQuantile(histogram, 0.5);
  const upperQuartile = calculateQuantile(histogram, 0.75);
  const title =
    "Min " +
    formatNumber(minimum) +
    " · Q1 " +
    formatNumber(lowerQuartile) +
    " · Mediaani " +
    formatNumber(median) +
    " · Q3 " +
    formatNumber(upperQuartile) +
    " · Max " +
    formatNumber(maximum) +
    " km/h";
  const track = createElement("div", undefined, "speed-track");
  track.setAttribute("role", "img");
  track.setAttribute("aria-label", title);
  track.title = title;

  const addSegment = (className, startSpeed, speedWidth) => {
    const segment = createElement("i", undefined, className);
    segment.style.left = percentage(startSpeed, scaleMaximum) + "%";
    segment.style.width = percentage(speedWidth, scaleMaximum) + "%";
    track.append(segment);
  };

  addSegment("speed-limit", 30, 0);
  addSegment("speed-whisker", minimum, maximum - minimum);
  addSegment("speed-box", lowerQuartile, upperQuartile - lowerQuartile);
  addSegment("speed-median", median, 0);
  range.append(
    track,
    createElement(
      "span",
      "Mediaani " +
        formatNumber(median) +
        " km/h · keskimmäiset 50 %: " +
        formatNumber(lowerQuartile) +
        "–" +
        formatNumber(upperQuartile),
      "muted"
    )
  );
  return range;
};

const createRangeLegend = (scaleMaximum) => {
  const legend = createElement("div", undefined, "range-legend");
  legend.append(
    createElement(
      "p",
      "Laatikko = keskimmäiset 50 %, viivat = pienin ja suurin arvo, tumma merkki = mediaani, katkoviiva = 30 km/h.",
      "muted"
    ),
    createSummaryRow(createElement("span", "0 km/h"), "Asteikko 0–" + scaleMaximum + " km/h")
  );
  return legend;
};

const renderTimeOfDay = (report, scaleMaximum) => {
  const section = createElement("section", undefined, "lines");
  section.append(
    createElement("h2", "Kellonaika"),
    createElement("p", "Ohitusten suurimmat nopeudet ohituksen alkamisajan mukaan (Suomen aika).", "muted"),
    createRangeLegend(scaleMaximum),
    createSpeedLegend()
  );
  const statsByHour = new Map(report.timeOfDay.map((hourStats) => [hourStats.hour, hourStats]));
  for (let hour = 0; hour < 24; hour++) {
    const hourStats = statsByHour.get(hour);
    const item = createElement("div", undefined, "line hour-line");
    item.append(
      createSummaryRow(
        createElement("strong", String(hour).padStart(2, "0") + ":00"),
        formatNumber(hourStats?.n ?? 0) + " ohitusta"
      ),
      createSpeedRange(hourStats?.peakSpeeds ?? [], scaleMaximum)
    );
    if (hourStats) {
      item.append(createComplianceBar(hourStats), createThresholdRow(hourStats));
    }
    section.append(item);
  }
  return section;
};

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const createSvgElement = (tagName, attributes, text) => {
  const element = document.createElementNS(SVG_NAMESPACE, tagName);
  for (const [name, value] of Object.entries(attributes)) {
    element.setAttribute(name, String(value));
  }
  if (text !== undefined) {
    element.textContent = text;
  }
  return element;
};

const createHourlyOverview = (report) => {
  const { period, hourly } = report;
  const totalHours = (period.to - period.from) / SECONDS_PER_HOUR;
  const maximumCount = Math.max(1, ...hourly.map((hour) => hour.n));
  const width = 1000;
  const height = 200;
  const padding = 30;
  const chartWidth = width - 2 * padding;
  const chartHeight = height - 2 * padding;
  const baseline = height - padding;
  const barWidth = chartWidth / totalHours;

  const chart = createSvgElement("svg", {
    viewBox: "0 0 " + width + " " + height,
    role: "img",
    "aria-label": "Tallennetut ohitukset tunneittain, enintään " + maximumCount + " ohitusta tunnissa",
    class: "chronology"
  });
  chart.append(
    createSvgElement("line", { x1: padding, y1: padding, x2: width - padding, y2: padding, stroke: "#c6d5db" }),
    createSvgElement("line", { x1: padding, y1: baseline, x2: width - padding, y2: baseline, stroke: "#c6d5db" }),
    createSvgElement("text", { x: padding, y: padding - 5, fill: "#506873", "font-size": 18 }, maximumCount),
    createSvgElement("text", { x: padding, y: height - 4, fill: "#506873", "font-size": 20 }, formatDate(period.start)),
    createSvgElement(
      "text",
      { x: width - padding, y: height - 4, fill: "#506873", "font-size": 20, "text-anchor": "end" },
      formatDate(lastDateOfPeriod(period.end))
    )
  );

  for (const hour of hourly) {
    const x = padding + (barWidth * (hour.start - period.from)) / SECONDS_PER_HOUR;
    const group = createSvgElement("g", {});
    const timestampMs = hour.start * 1000;
    const heading = formatDate(getLocalDate(timestampMs)) + " " + localHourFormat.format(timestampMs);
    group.append(
      createSvgElement(
        "title",
        {},
        heading + ": " + hour.n + " ohitusta, yli 30: " + hour.over30 + ", yli 33: " + hour.over33
      )
    );

    let stackedCount = 0;
    for (const category of SPEED_CATEGORIES) {
      const count = category.count(hour);
      if (count) {
        group.append(
          createSvgElement("rect", {
            x,
            y: baseline - (chartHeight * (count + stackedCount)) / maximumCount,
            width: Math.max(0.5, barWidth * 0.9),
            height: (chartHeight * count) / maximumCount,
            fill: category.color
          })
        );
      }
      stackedCount += count;
    }
    chart.append(group);
  }
  return chart;
};

const createHourlyDaySelector = (report) => {
  const container = createElement("div");
  const select = createElement("select");
  select.id = "hourly-day";
  const label = createElement("label", "Tarkastele päivää: ");
  label.htmlFor = select.id;
  const detail = createElement("div");

  const hoursByDate = new Map();
  for (let timestamp = report.period.from; timestamp < report.period.to; timestamp += SECONDS_PER_HOUR) {
    const date = getLocalDate(timestamp * 1000);
    if (!hoursByDate.has(date)) {
      hoursByDate.set(date, []);
    }
    hoursByDate.get(date).push(timestamp);
  }

  const statsByTimestamp = new Map(report.hourly.map((hour) => [hour.start, hour]));
  for (const date of hoursByDate.keys()) {
    const option = createElement("option", formatDate(date));
    option.value = date;
    select.append(option);
  }
  const lastRecordedHour = report.hourly[report.hourly.length - 1];
  if (lastRecordedHour) {
    select.value = getLocalDate(lastRecordedHour.start * 1000);
  }

  const renderSelectedDay = () => {
    detail.replaceChildren();
    for (const timestamp of hoursByDate.get(select.value) ?? []) {
      const hour = statsByTimestamp.get(timestamp);
      const item = createElement("div", undefined, "line");
      item.append(
        createSummaryRow(
          createElement("strong", localHourFormat.format(timestamp * 1000)),
          formatNumber(hour?.n ?? 0) + " ohitusta"
        )
      );
      if (hour) {
        item.append(createComplianceBar(hour), createThresholdRow(hour));
      } else {
        item.append(createElement("p", "Ei tallennettuja ohituksia.", "muted"));
      }
      detail.append(item);
    }
  };

  select.addEventListener("change", renderSelectedDay);
  renderSelectedDay();
  container.append(label, select, detail);
  return container;
};

const renderHourlyTraffic = (report) => {
  const section = createElement("section", undefined, "lines");
  section.append(
    createElement("h2", "Ohitukset tunneittain"),
    createElement(
      "p",
      "Tallennetut ohitukset aikajärjestyksessä. Tyhjä tunti tarkoittaa, ettei ohituksia tallennettu.",
      "muted"
    ),
    createSpeedLegend(),
    createHourlyOverview(report),
    createHourlyDaySelector(report)
  );
  return section;
};

const renderLineStats = (report, scaleMaximum) => {
  const section = createElement("section", undefined, "lines");
  section.append(createElement("h2", "Linjoittain"), createRangeLegend(scaleMaximum), createSpeedLegend());
  for (const line of report.lines) {
    const item = createElement("div", undefined, "line");
    item.append(
      createSummaryRow(createElement("strong", "Linja " + line.line), formatNumber(line.n) + " ohitusta"),
      createComplianceBar(line),
      createThresholdRow(line),
      createSpeedRange(line.peakSpeeds, scaleMaximum)
    );
    section.append(item);
  }
  if (!report.lines.length) {
    section.append(createElement("p", "Ei tallennettuja ohituksia tällä jaksolla."));
  }
  return section;
};

const renderReport = (report) => {
  const { period, total } = report;
  renderPeriodNavigation(Number(period.start.slice(0, 4)), false);
  const navigation = createElement("nav");
  navigation.setAttribute("aria-label", "Ajanjakso");
  navigation.append(
    createLink("← Edellinen", reportPath(selectedPeriodKind, shiftPeriodStart(period.start, -1))),
    createLink("Uusin jakso", reportPath(selectedPeriodKind))
  );
  if (shiftPeriodStart(period.end, 1) <= currentDate) {
    navigation.append(createLink("Seuraava →", reportPath(selectedPeriodKind, period.end)));
  }
  const download = createLink("Lataa JSON", snapshotPath(period.kind, period.start));
  download.download = period.kind + "-" + period.start + ".json";
  navigation.append(download);

  const cards = createElement("section", undefined, "cards");
  for (const [title, value] of [
    ["Ohituksia", formatNumber(total.n)],
    ["Yli 30 km/h", formatPercentage(total.over30, total.n)],
    ["Yli 33 km/h", formatPercentage(total.over33, total.n)],
    ["Suurin mittaus", total.max === null ? "–" : formatNumber(total.max) + " km/h"]
  ]) {
    const card = createElement("div", title, "card");
    card.append(createElement("strong", value));
    cards.append(card);
  }

  const scaleMaximum = getSpeedScaleMaximum(report);
  reportContainer.replaceChildren(
    createElement("h2", formatPeriodLabel(period)),
    navigation,
    cards,
    createElement(
      "p",
      formatCoverage(report) +
        (report.daysObserved < report.daysInPeriod ? " Aineisto saattaa olla puutteellinen." : ""),
      "muted"
    ),
    renderLineStats(report, scaleMaximum),
    renderTimeOfDay(report, scaleMaximum),
    renderHourlyTraffic(report),
    createElement(
      "p",
      "Tilastot laadittu " + new Date(report.generatedAt).toLocaleString("fi-FI", { timeZone: HELSINKI_TIME_ZONE }),
      "muted"
    )
  );
};

const renderArchive = (index, year) => {
  renderPeriodNavigation(year, true);
  const navigation = createElement("nav");
  navigation.setAttribute("aria-label", "Vuosi");
  const years = index.flatMap((report) => [
    Number(report.period.start.slice(0, 4)),
    Number(lastDateOfPeriod(report.period.end).slice(0, 4))
  ]);
  if (year > Math.min(...years, year)) {
    navigation.append(createLink("← " + (year - 1), archivePath(selectedPeriodKind, year - 1)));
  }
  if (year < Math.max(...years, currentYear)) {
    navigation.append(createLink(year + 1 + " →", archivePath(selectedPeriodKind, year + 1)));
  }

  const section = createElement("section", undefined, "lines");
  const reports = index
    .filter(
      (report) =>
        report.period.kind === selectedPeriodKind &&
        report.period.start < year + 1 + "-01-01" &&
        report.period.end > year + "-01-01"
    )
    .sort((first, second) => second.period.start.localeCompare(first.period.start));

  for (const report of reports) {
    const item = createElement("div", undefined, "line");
    const title = createElement("strong");
    title.append(createLink(formatPeriodLabel(report.period), reportPath(selectedPeriodKind, report.period.start)));
    item.append(
      createSummaryRow(title, formatNumber(report.total.n) + " ohitusta"),
      createThresholdRow(report.total),
      createElement("p", formatCoverage(report), "muted")
    );
    section.append(item);
  }
  if (!reports.length) {
    section.append(createElement("p", "Ei tallennettuja tilastoja."));
  }
  reportContainer.replaceChildren(createElement("h2", "Arkisto · " + year), navigation, section);
};

const fetchJson = async (url) => {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(String(response.status));
  }
  return response.json();
};

const loadPage = async () => {
  const year = query.get("year");
  const requestedStart = query.get("start");
  if (requestedStart && /^\d{4}-\d{2}-\d{2}$/.test(requestedStart) && !year) {
    // Direct links only fetch the one frozen report, not the database index.
    renderReport(await fetchJson(snapshotPath(selectedPeriodKind, requestedStart)));
    return;
  }
  const index = await fetchJson("/data/v3/index.json");
  if (year && /^\d{4}$/.test(year)) {
    renderArchive(index, Number(year));
    return;
  }
  const latest = index
    .filter((report) => report.period.kind === selectedPeriodKind)
    .sort((first, second) => second.period.start.localeCompare(first.period.start))[0];
  if (latest) {
    renderReport(await fetchJson(latest.url));
  } else {
    reportContainer.replaceChildren(createElement("p", "Ei tallennettuja tilastoja."));
  }
};

renderPeriodNavigation(currentYear, false);
loadPage().catch((error) => {
  reportContainer.replaceChildren(
    createElement(
      "p",
      error.message === "404" ? "Tilastoa ei ole tallennettu." : "Tilastot eivät ole juuri nyt saatavilla."
    ),
    createLink("Selaa arkistoa", archivePath(selectedPeriodKind, currentYear))
  );
});
