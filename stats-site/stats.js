"use strict";

const HELSINKI_TIME_ZONE = "Europe/Helsinki";
const SECONDS_PER_HOUR = 3600;
const REPORT_GRACE_MS = 15 * 60 * 1000;
const MIN_PASSINGS_TO_DISPLAY = 5;
const MIN_PASSINGS_FOR_P95 = 20;
const SPEED_RANGE_MAXIMUM = 100;

const query = new URLSearchParams(location.search);
const selectedPeriodKind = ["month", "year", "calendar", "day"].includes(query.get("period")) ? query.get("period") : "week";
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
const addDays = (dateString, days) => {
  const date = parseDate(dateString);
  date.setUTCDate(date.getUTCDate() + days);
  return toDateString(date);
};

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
const snapshotPath = (kind, startDate) => "/data/v4/" + kind + "/" + startDate + ".json";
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
    createLink("Vuodet", reportPath("year"), selectedPeriodKind === "year"),
    createLink("Kalenteri", reportPath("calendar"), selectedPeriodKind === "calendar" || selectedPeriodKind === "day")
  );
  if (selectedPeriodKind === "week" || selectedPeriodKind === "month") periodNavigation.append(isArchive
    ? createLink("Uusin jakso", reportPath(selectedPeriodKind))
    : createLink("Kehitys ja arkisto", archivePath(selectedPeriodKind, year)));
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
  const axis = createElement("div", undefined, "speed-axis muted");
  for (const speed of [0, 30, 60, 90]) {
    const tick = createElement("span", speed);
    tick.style.left = percentage(speed, scaleMaximum) + "%";
    axis.append(tick);
  }
  legend.append(
    createElement(
      "p",
      "Laatikko = keskimmäiset 50 %, viivat = pienin ja suurin arvo, mediaani = pystyviiva, katkoviiva = 30 km/h.",
      "muted"
    ),
    createElement("p", "Asteikko 0–" + scaleMaximum + " km/h", "muted"),
    axis
  );
  return legend;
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

const summarizeHistogram = (histogram) => {
  const peaks = [...histogram].sort(([a], [b]) => a - b);
  const n = peaks.reduce((total, [, count]) => total + count, 0);
  return {
    n,
    peakSpeeds: peaks,
    median: n >= MIN_PASSINGS_TO_DISPLAY ? calculateQuantile(peaks, 0.5) : null,
    p95: n >= MIN_PASSINGS_FOR_P95 ? calculateQuantile(peaks, 0.95) : null
  };
};

// Combine the original histograms, not averages of per-line percentiles.
const summarizeGroups = (groups) => {
  const total = new Map();
  const hours = Array.from({ length: 24 }, () => new Map());
  for (const { hour, peakSpeeds } of groups) {
    for (const [speed, count] of peakSpeeds) {
      total.set(speed, (total.get(speed) ?? 0) + count);
      hours[hour].set(speed, (hours[hour].get(speed) ?? 0) + count);
    }
  }
  return { total: summarizeHistogram(total), hours: hours.map(summarizeHistogram) };
};

const createSpeedChart = (series) => {
  const scaleMaximum = Math.max(
    60,
    Math.ceil(Math.max(0, ...series.flatMap(({ hours }) => hours.map(({ median, p95 }) => p95 ?? median ?? 0))) / 10) *
      10
  );
  const width = 560,
    height = 300;
  const left = 44,
    right = 18,
    top = 18,
    bottom = 40;
  const baseline = height - bottom;
  const x = (hour) => left + (hour * (width - left - right)) / 23;
  const y = (speed) => baseline - (speed * (baseline - top)) / scaleMaximum;
  const chart = createSvgElement("svg", {
    viewBox: "0 0 " + width + " " + height,
    role: "img",
    "aria-label": "Ohitusten mediaani ja 95. prosenttipiste kellonajan mukaan",
    class: "speed-chart"
  });
  for (let speed = 0; speed <= scaleMaximum; speed += 10) {
    const yPosition = y(speed);
    chart.append(
      createSvgElement("line", {
        x1: left,
        y1: yPosition,
        x2: width - right,
        y2: yPosition,
        class: speed === 30 ? "chart-limit" : "chart-grid"
      }),
      createSvgElement("text", { x: left - 6, y: yPosition + 5, "text-anchor": "end" }, speed)
    );
  }
  for (const hour of [0, 4, 8, 12, 16, 20, 23]) {
    chart.append(
      createSvgElement("text", { x: x(hour), y: height - 13, "text-anchor": "middle" }, String(hour).padStart(2, "0"))
    );
  }
  chart.append(createSvgElement("text", { x: left + 4, y: 13 }, "km/h"));

  for (const { label, color, hours } of series) {
    for (const metric of ["median", "p95"]) {
      let path = "",
        previousHour = -2;
      for (let hour = 0; hour < hours.length; hour++) {
        const value = hours[hour][metric];
        if (value === null) continue;
        path += (hour === previousHour + 1 ? " L " : " M ") + x(hour) + " " + y(value);
        previousHour = hour;
      }
      const style = metric === "p95" ? "chart-p95" : "chart-median";
      chart.append(createSvgElement("path", { d: path, class: style, stroke: color, fill: "none" }));
      for (let hour = 0; hour < hours.length; hour++) {
        const value = hours[hour][metric];
        if (value === null) continue;
        const point = createSvgElement("circle", { cx: x(hour), cy: y(value), r: 2.8, fill: color });
        point.append(
          createSvgElement(
            "title",
            {},
            label +
              " · " +
              hour +
              ":00 · " +
              (metric === "median" ? "Mediaani" : "P95") +
              " " +
              formatNumber(value) +
              " km/h (" +
              hours[hour].n +
              " ohitusta)"
          )
        );
        chart.append(point);
      }
    }
  }
  return chart;
};

// A common colour key makes separate north/south heatmaps directly comparable.
const HEATMAP_LEVELS = [
  { minimumPercent: 0, label: "0 %" },
  { minimumPercent: 0, label: ">0–<1 %" },
  { minimumPercent: 1, label: "1–<3 %" },
  { minimumPercent: 3, label: "3–<7 %" },
  { minimumPercent: 7, label: "7–<15 %" },
  { minimumPercent: 15, label: "15–<30 %" },
  { minimumPercent: 30, label: "≥30 %" }
];

const getHeatmapLevel = (sharePercent) => {
  if (sharePercent === 0) return 0;
  for (let level = HEATMAP_LEVELS.length - 1; level > 0; level--) {
    if (sharePercent >= HEATMAP_LEVELS[level].minimumPercent) return level;
  }
  return 0;
};

const binPeakSpeeds = (peakSpeeds) => {
  const bins = new Map();
  for (const [speed, count] of peakSpeeds) {
    const bin = Math.floor(speed);
    bins.set(bin, (bins.get(bin) ?? 0) + count);
  }
  return bins;
};

const createHeatmapLegend = () => {
  const legend = createElement("div", undefined, "heatmap-legend");
  HEATMAP_LEVELS.forEach(({ label }, level) => {
    const item = createElement("span");
    const swatch = createElement("i", undefined, "heatmap-level-" + level);
    item.append(swatch, label);
    legend.append(item);
  });
  const sparseHours = createElement("span");
  sparseHours.append(createElement("i", "×", "heatmap-no-data"), "Alle 5 ohitusta");
  legend.append(sparseHours);
  return legend;
};

const createSpeedHeatmap = ({ label, color, hours }, speedAxisMaximum) => {
  const container = createElement("div", undefined, "heatmap-panel");
  const heading = createElement("strong", label);
  heading.style.color = color;
  const detail = createElement("p", "Valitse ruutu nähdäksesi ohitusten määrän.", "muted heatmap-detail");
  detail.setAttribute("aria-live", "polite");
  const width = 480,
    height = 380;
  const left = 43,
    right = 12,
    top = 24,
    bottom = 36;
  const baseline = height - bottom;
  const cellWidth = (width - left - right) / 24;
  const cellHeight = (baseline - top) / speedAxisMaximum;
  const hourX = (hour) => left + hour * cellWidth;
  const speedY = (speed) => baseline - speed * cellHeight;
  const chart = createSvgElement("svg", {
    viewBox: "0 0 " + width + " " + height,
    role: "img",
    "aria-label": label + ": ohitusten nopeusjakauma kellonajan mukaan",
    class: "speed-heatmap"
  });

  const addHeatmapCell = (attributes, description) => {
    const cell = createSvgElement("rect", attributes);
    cell.append(createSvgElement("title", {}, description));
    cell.addEventListener("click", () => {
      detail.textContent = description;
    });
    chart.append(cell);
  };

  chart.append(
    createSvgElement("rect", {
      x: left,
      y: top,
      width: width - left - right,
      height: baseline - top,
      class: "heatmap-level-0"
    })
  );
  hours.forEach(({ n, peakSpeeds }, hour) => {
    const hourLabel = String(hour).padStart(2, "0") + ":00";
    if (n < MIN_PASSINGS_TO_DISPLAY) {
      addHeatmapCell(
        {
          x: hourX(hour),
          y: top,
          width: cellWidth,
          height: baseline - top,
          class: "heatmap-no-data"
        },
        label + " · " + hourLabel + " · " + formatNumber(n) + " ohitusta, ei riittävästi mittauksia"
      );
      chart.append(
        createSvgElement(
          "text",
          {
            x: hourX(hour) + cellWidth / 2,
            y: top + 14,
            "text-anchor": "middle",
            class: "heatmap-missing-mark"
          },
          "×"
        )
      );
      return;
    }
    for (const [bin, count] of binPeakSpeeds(peakSpeeds)) {
      const sharePercent = percentage(count, n);
      const shareLabel = sharePercent < 0.1 ? "<0,1" : formatNumber(sharePercent);
      const speedBinLabel = bin + "–<" + (bin + 1) + " km/h";
      const passingCount = formatNumber(count) + "/" + formatNumber(n);
      const description =
        label + " · " + hourLabel + " · " + speedBinLabel + ": " + passingCount + " ohitusta (" + shareLabel + " %)";
      addHeatmapCell(
        {
          x: hourX(hour),
          y: speedY(bin + 1),
          width: cellWidth,
          height: cellHeight,
          class: "heatmap-cell heatmap-level-" + getHeatmapLevel(sharePercent)
        },
        description
      );
    }
  });

  for (let speed = 0; speed <= speedAxisMaximum; speed += 10) {
    const yPosition = speedY(speed);
    chart.append(
      createSvgElement(
        "text",
        {
          x: left - 6,
          y: yPosition + 5,
          "text-anchor": "end"
        },
        speed
      )
    );
    if (speed === 30) {
      chart.append(
        createSvgElement("line", {
          x1: left,
          y1: yPosition,
          x2: width - right,
          y2: yPosition,
          class: "chart-limit heatmap-limit"
        })
      );
    }
  }
  for (const hour of [0, 4, 8, 12, 16, 20, 23]) {
    chart.append(
      createSvgElement(
        "text",
        {
          x: hourX(hour) + cellWidth / 2,
          y: height - 12,
          "text-anchor": "middle"
        },
        String(hour).padStart(2, "0")
      )
    );
  }
  chart.append(createSvgElement("text", { x: left + 4, y: 16 }, "km/h"));
  container.append(heading, chart, detail);
  return container;
};

const createSpeedHeatmaps = (series) => {
  const section = createElement("section", undefined, "heatmaps");
  // Include all measured peaks, including the 100 km/h boundary, on one shared scale.
  const hourlyPeaks = series.flatMap(({ hours }) =>
    hours.filter(({ n }) => n >= MIN_PASSINGS_TO_DISPLAY).map(({ peakSpeeds }) => peakSpeeds[peakSpeeds.length - 1][0])
  );
  const speedAxisMaximum = Math.max(50, Math.ceil((Math.floor(Math.max(0, ...hourlyPeaks)) + 1) / 10) * 10);
  const panels = createElement("div", undefined, "heatmap-panels");
  for (const direction of series) panels.append(createSpeedHeatmap(direction, speedAxisMaximum));
  section.append(
    createElement("h3", "Nopeusjakauma kellonajan mukaan"),
    createElement(
      "p",
      "Väri kertoo, kuinka suuri osuus kyseisen tunnin ohituksista osuu yhden km/h:n nopeusluokkaan. Katkoviiva = 30 km/h.",
      "muted"
    ),
    createHeatmapLegend(),
    panels
  );
  return section;
};

const createSpeedTable = (series) => {
  const details = createElement("details");
  details.append(createElement("summary", "Näytä tuntikohtaiset luvut"));
  const table = createElement("table", undefined, "speed-table");
  const heading = createElement("tr");
  heading.append(createElement("th", "Klo"));
  for (const { label } of series) {
    const th = createElement("th", label + " · n / mediaani / P95");
    heading.append(th);
  }
  const head = createElement("thead");
  head.append(heading);
  const body = createElement("tbody");
  for (let hour = 0; hour < 24; hour++) {
    const row = createElement("tr");
    row.append(createElement("th", String(hour).padStart(2, "0") + ":00"));
    for (const { hours } of series) {
      const { n, median, p95 } = hours[hour];
      row.append(
        createElement(
          "td",
          formatNumber(n) +
            " / " +
            (median === null ? "–" : formatNumber(median)) +
            " / " +
            (p95 === null ? "–" : formatNumber(p95))
        )
      );
    }
    body.append(row);
  }
  table.append(head, body);
  details.append(table);
  return details;
};

const createLineLegendItem = (label, color, className) => {
  const item = createElement("span", undefined, "line-legend-item");
  const swatch = createSvgElement("svg", { viewBox: "0 0 30 12", "aria-hidden": "true" });
  swatch.append(createSvgElement("line", { x1: 2, y1: 6, x2: 28, y2: 6, stroke: color, class: className }));
  item.append(swatch, label);
  return item;
};

const createSelect = (id, label, options) => {
  const container = createElement("label", label, "chart-filter");
  const select = createElement("select");
  select.id = id;
  for (const [value, text] of options) {
    const option = createElement("option", text);
    option.value = value;
    select.append(option);
  }
  container.append(select);
  return { container, select };
};

const renderTimeOfDay = (report) => {
  const section = createElement("section", undefined, "lines");
  const lineFilter = createSelect("speed-line", "Linja", [
    ["", "Kaikki linjat"],
    ...report.lines.filter((line) => line.n >= MIN_PASSINGS_TO_DISPLAY).map((line) => [line.line, line.line])
  ]);
  const directionFilter = createSelect("speed-direction", "Suunta", [
    ["all", "Kaikki suunnat"],
    ["compare", "Vertaa suuntia"],
    ["N", "Pohjoiseen"],
    ["S", "Etelään"],
    ["unknown", "Tuntematon"]
  ]);
  const controls = createElement("div", undefined, "chart-filters");
  controls.append(lineFilter.container, directionFilter.container);
  const content = createElement("div");
  section.append(
    createElement("h2", "Nopeus kellonajan mukaan"),
    createElement("p", "Ohituksen suurin nopeus alkamisajan mukaan (Suomen aika).", "muted"),
    controls,
    content
  );

  const render = () => {
    const groups = report.lineHours.filter(
      (group) => !lineFilter.select.value || group.line === lineFilter.select.value
    );
    const direction = directionFilter.select.value;
    const directions = direction === "compare" ? ["N", "S"] : [direction];
    const labels = { all: "Kaikki suunnat", N: "Pohjoiseen", S: "Etelään", unknown: "Tuntematon" };
    const colors = {
      all: "var(--chart-north)",
      N: "var(--chart-north)",
      S: "var(--chart-south)",
      unknown: "var(--muted)"
    };
    const series = directions.map((dir) => ({
      label: labels[dir],
      color: colors[dir],
      ...summarizeGroups(groups.filter((group) => dir === "all" || group.direction === dir))
    }));
    const legend = createElement("div", undefined, "chart-legend");
    legend.setAttribute("aria-label", "Nopeudet km/h");
    for (const { label, color, total } of series) {
      const item = createElement("div", undefined, "chart-series");
      const title = createElement("strong", label);
      title.style.color = color;
      item.append(
        title,
        createElement("span", formatNumber(total.n) + " ohitusta"),
        createLineLegendItem(
          "Mediaani " + (total.median === null ? "–" : formatNumber(total.median)),
          color,
          "chart-median"
        ),
        createLineLegendItem(
          "P95 " + (total.p95 === null ? "–" : formatNumber(total.p95)),
          color,
          "chart-p95"
        )
      );
      legend.append(item);
    }
    legend.append(createLineLegendItem("Nopeusrajoitus 30 km/h", "var(--chart-limit)", "chart-limit"));
    const unknownCount = summarizeGroups(groups.filter((group) => group.direction === "unknown")).total.n;
    const note = createElement(
      "p",
      "P95: 95 % ohituksista enintään tämä nopeus. Mediaani näytetään vähintään 5 ja P95 vähintään 20 ohituksen perusteella.",
      "muted"
    );
    content.replaceChildren(legend, createSpeedChart(series), note);
    if (direction === "compare" && unknownCount) {
      content.append(
        createElement(
          "p",
          "Tuntematon suunta: " + formatNumber(unknownCount) + " ohitusta (ei mukana vertailussa).",
          "muted"
        )
      );
    }
    if (!series.some(({ hours }) => hours.some((hour) => hour.median !== null))) {
      content.append(createElement("p", "Ei riittävästi mittauksia valitulle suodatukselle.", "muted"));
    }
    content.append(createSpeedTable(series), createSpeedHeatmaps(series));
  };
  lineFilter.select.addEventListener("change", render);
  directionFilter.select.addEventListener("change", render);
  render();
  return section;
};

// Aggregate by Helsinki calendar day, including 23- and 25-hour DST days.
const getDailyTraffic = (report) => {
  const days = new Map();
  for (let date = report.period.start; date < report.period.end; date = addDays(date, 1)) {
    days.set(date, { date, n: 0, over30: 0, over33: 0 });
  }
  for (const hour of report.hourly) {
    const day = days.get(getLocalDate(hour.start * 1000));
    day.n += hour.n;
    day.over30 += hour.over30;
    day.over33 += hour.over33;
  }
  return [...days.values()];
};

const createTrafficOverview = (report) => {
  const { period, hourly } = report;
  const showDaily = period.kind === "month";
  const bars = showDaily ? getDailyTraffic(report) : hourly;
  const slotCount = showDaily ? bars.length : (period.to - period.from) / SECONDS_PER_HOUR;
  const maximumCount = Math.max(1, ...bars.map(({ n }) => n));
  const width = 560,
    height = 220;
  const left = 43,
    right = 12,
    top = 18,
    bottom = 38;
  const baseline = height - bottom;
  const barWidth = (width - left - right) / slotCount;
  const y = (count) => baseline - ((baseline - top) * count) / maximumCount;
  const chart = createSvgElement("svg", {
    viewBox: "0 0 " + width + " " + height,
    role: "img",
    "aria-label": "Tallennetut ohitukset " + (showDaily ? "päivittäin" : "tunneittain"),
    class: "chronology"
  });
  const detail = createElement("p", "Valitse pylväs nähdäksesi luvut.", "muted chart-detail");
  detail.setAttribute("aria-live", "polite");
  for (const count of new Set([0, Math.round(maximumCount / 2), maximumCount])) {
    chart.append(
      createSvgElement("line", { x1: left, y1: y(count), x2: width - right, y2: y(count), class: "chart-grid" }),
      createSvgElement("text", { x: left - 6, y: y(count) + 5, "text-anchor": "end" }, formatNumber(count))
    );
  }

  // Label calendar days rather than assuming every local day has 24 hours.
  const daySlots = [];
  if (showDaily) {
    bars.forEach(({ date }, slot) => daySlots.push({ date, slot }));
  } else {
    for (let slot = 0; slot < slotCount; slot++) {
      const date = getLocalDate((period.from + slot * SECONDS_PER_HOUR) * 1000);
      if (date !== daySlots[daySlots.length - 1]?.date) daySlots.push({ date, slot });
    }
  }
  const weekdays = new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC", weekday: "short" });
  daySlots.forEach(({ date, slot }, index) => {
    const x = left + slot * barWidth;
    if (!showDaily) {
      chart.append(createSvgElement("line", { x1: x, y1: top, x2: x, y2: baseline, class: "chart-grid" }));
    }
    if (!showDaily || index === 0 || (index + 1) % 5 === 0) {
      const nextSlot = daySlots[index + 1]?.slot ?? slotCount;
      chart.append(
        createSvgElement(
          "text",
          { x: left + ((slot + nextSlot) / 2) * barWidth, y: height - 12, "text-anchor": "middle" },
          showDaily ? String(parseDate(date).getUTCDate()) : weekdays.format(parseDate(date))
        )
      );
    }
  });

  bars.forEach((bar, index) => {
    const slot = showDaily ? index : (bar.start - period.from) / SECONDS_PER_HOUR;
    const x = left + slot * barWidth;
    const heading = showDaily
      ? formatDate(bar.date)
      : formatDate(getLocalDate(bar.start * 1000)) + " " + localHourFormat.format(bar.start * 1000);
    const description = heading + ": " + bar.n + " ohitusta, yli 30: " + bar.over30 + ", yli 33: " + bar.over33;
    const group = createSvgElement("g", {});
    group.append(createSvgElement("title", {}, description));
    group.addEventListener("click", () => {
      detail.textContent = description;
    });
    let stackedCount = 0;
    for (const category of SPEED_CATEGORIES) {
      const count = category.count(bar);
      if (count) {
        group.append(
          createSvgElement("rect", {
            x,
            y: y(stackedCount + count),
            width: barWidth * 0.9,
            height: y(stackedCount) - y(stackedCount + count),
            fill: category.color
          })
        );
      }
      stackedCount += count;
    }
    if (!bar.n) {
      group.append(
        createSvgElement("rect", { x, y: baseline - 3, width: barWidth * 0.9, height: 3, fill: "transparent" })
      );
    }
    chart.append(group);
  });
  return [chart, detail];
};

const createHourlyDaySelector = (report) => {
  const container = createElement("details");
  container.append(createElement("summary", "Näytä päiväkohtaiset tuntitiedot"));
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

const renderTraffic = (report) => {
  const section = createElement("section", undefined, "lines");
  const interval = report.period.kind === "month" ? "päivittäin" : "tunneittain";
  section.append(
    createElement("h2", "Ohitukset " + interval),
    createElement(
      "p",
      "Tallennetut ohitukset aikajärjestyksessä. Tyhjä kohta tarkoittaa, ettei ohituksia tallennettu.",
      "muted"
    ),
    createSpeedLegend(),
    ...createTrafficOverview(report),
    createHourlyDaySelector(report)
  );
  return section;
};

const renderLineStats = (report, scaleMaximum) => {
  const section = createElement("section", undefined, "lines");
  section.append(
    createElement("h2", "Linjoittain"),
    createElement(
      "p",
      "Vain linjat, joilla on vähintään viisi ohitusta jaksolla. Kaikki ohitukset ovat mukana kokonaisluvuissa.",
      "muted"
    ),
    createRangeLegend(scaleMaximum),
    createSpeedLegend()
  );
  const visibleLines = report.lines.filter((line) => line.n >= MIN_PASSINGS_TO_DISPLAY);
  for (const line of visibleLines) {
    const item = createElement("div", undefined, "line");
    item.append(
      createSummaryRow(createElement("strong", "Linja " + line.line), formatNumber(line.n) + " ohitusta"),
      createComplianceBar(line),
      createThresholdRow(line),
      createSpeedRange(line.peakSpeeds, scaleMaximum)
    );
    section.append(item);
  }
  if (!visibleLines.length) {
    section.append(createElement("p", "Ei vähintään viittä ohitusta millään linjalla."));
  }
  return section;
};

const renderSchedule = (period, annualSnapshot = null) => {
  const section = createElement("section", undefined, "lines");
  section.append(
    createElement("h2", "Nopeus ja aikataulu"),
    createElement(
      "p",
      "Ohituksen huippunopeus ja aikataulutilanne huippunopeuden hetkellä. Linjat 61 ja 61N yhdessä.",
      "muted"
    )
  );
  const status = createElement("p", "Ladataan aikataulutilastoja…", "muted");
  section.append(status);
  const url = "/data/schedule-v1/" + period.kind + "/" + period.start + ".json";
  (annualSnapshot ? Promise.resolve(annualSnapshot) : fetchJson(url)).then((snapshot) => {
    const metric = createSelect("schedule-metric", "Tunnusluku", [
      ["median", "Mediaani"],
      ["p95", "P95"]
    ]);
    const grid = createElement("div", undefined, "schedule-grid-scroll");
    grid.tabIndex = 0;
    grid.setAttribute("aria-label", "Nopeuskuvaajat, vieritettävissä sivusuunnassa");
    const render = () => {
      const dark = document.documentElement.dataset.theme === "dark";
      grid.innerHTML = createScheduleGrid(snapshot, metric.select.value, dark);
    };
    metric.select.addEventListener("change", render);
    const observer = new MutationObserver(render);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    status.replaceWith(metric.container, grid);
    if (!annualSnapshot) section.append(createLink("Lataa aikataulutilastojen JSON", url));
    render();
  }).catch((error) => {
    status.textContent = error.message === "404" ? "Aikataulutilastoja ei ole vielä tallennettu." : "Aikataulutilastot eivät ole saatavilla.";
  });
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

  const cards = createElement("section", undefined, "cards");
  for (const [title, value] of [
    ["Ohituksia", formatNumber(total.n)],
    ["Yli 30 km/h", formatPercentage(total.over30, total.n)],
    ["Yli 33 km/h", formatPercentage(total.over33, total.n)],
    ["Mediaani", total.n ? formatNumber(calculateQuantile(total.peakSpeeds, 0.5)) + " km/h" : "–"]
  ]) {
    const card = createElement("div", title, "card");
    card.append(createElement("strong", value));
    cards.append(card);
  }

  reportContainer.replaceChildren(
    createElement("h2", formatPeriodLabel(period)),
    navigation,
    cards,
    createElement(
      "p",
      formatCoverage(report) +
        (report.daysObserved < report.daysInPeriod ? " Aineisto saattaa olla puutteellinen." : "") +
        (total.max === null ? "" : " Suurin mittaus: " + formatNumber(total.max) + " km/h."),
      "muted"
    ),
    createElement("p", "33 km/h = 10 % yli rajoituksen.", "muted"),
    renderSchedule(period),
    renderTimeOfDay(report),
    renderLineStats(report, SPEED_RANGE_MAXIMUM),
    renderTraffic(report),
    createElement(
      "p",
      "Tilastot laadittu " + new Date(report.generatedAt).toLocaleString("fi-FI", { timeZone: HELSINKI_TIME_ZONE }),
      "muted"
    ),
    download
  );
  download.classList.add("muted");
};

const renderYearReport = (report, index) => {
  const { period, total } = report;
  renderPeriodNavigation(Number(period.start.slice(0, 4)), false);
  const navigation = createElement("nav");
  navigation.setAttribute("aria-label", "Tilastovuosi");
  for (const item of [...index].reverse()) {
    navigation.append(createLink(item.period.start.slice(0, 4), reportPath("year", item.period.start), item.period.start === period.start));
  }
  const cards = createElement("section", undefined, "cards");
  for (const [title, value] of [
    ["Ohituksia", formatNumber(total.n)],
    ["Mediaani", total.median === null ? "–" : formatNumber(total.median) + " km/h"],
    ["P95", total.p95 === null ? "–" : formatNumber(total.p95) + " km/h"],
    ["Yli 33 km/h", formatPercentage(total.over33, total.n)]
  ]) {
    const card = createElement("div", title, "card");
    card.append(createElement("strong", value));
    cards.append(card);
  }
  const overview = createElement("section", undefined, "lines");
  overview.append(createElement("h2", "Nopeudet ja ohitukset kuukausittain"));
  const grid = createElement("div", undefined, "schedule-grid-scroll");
  grid.tabIndex = 0;
  grid.setAttribute("aria-label", "Vuosikuvaajat, vieritettävissä sivusuunnassa");
  const render = () => {
    grid.innerHTML = createYearOverview(report, document.documentElement.dataset.theme === "dark", false);
  };
  new MutationObserver(render).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  render();
  overview.append(grid);
  const download = createLink("Lataa JSON", "/data/year-v1/" + period.start + ".json");
  download.download = "year-" + period.start + ".json";
  reportContainer.replaceChildren(
    createElement("h2", "Vuosi " + period.start.slice(0, 4)),
    navigation,
    cards,
    createElement("p", formatCoverage(report) + (report.daysObserved < report.daysInPeriod ? " Aineisto saattaa olla puutteellinen." : ""), "muted"),
    createElement("p", "33 km/h = 10 % yli rajoituksen. P95: 95 % ohituksista enintään tämä nopeus.", "muted"),
    overview,
    renderSchedule(period, report),
    download
  );
};

const createHistoricalTrend = (index, year) => {
  const section = createElement("section", undefined, "lines");
  section.append(
    createElement("h2", "Ylinopeuksien osuus viikoittain"),
    createElement(
      "p",
      "Osuus tallennetuista ohituksista. Ontto piste = vajaa mittausviikko; puuttuva tai alle viiden ohituksen viikko jätetään tyhjäksi.",
      "muted"
    )
  );
  const firstDate = year + "-01-01";
  const endDate = year + 1 + "-01-01";
  const firstMonday = addDays(firstDate, -((parseDate(firstDate).getUTCDay() + 6) % 7));
  const weeks = new Map(
    index.filter(({ period }) => period.kind === "week").map((report) => [report.period.start, report])
  );
  const reports = [];
  for (let start = firstMonday; start < endDate; start = addDays(start, 7)) {
    reports.push(weeks.get(start));
  }

  if (!reports.some((report) => report?.total.n >= MIN_PASSINGS_TO_DISPLAY)) {
    section.append(createElement("p", "Ei riittävästi viikkotilastoja."));
    return section;
  }

  const width = 560,
    height = 275;
  const left = 44,
    right = 18,
    top = 18,
    bottom = 40;
  const baseline = height - bottom;
  const x = (week) => left + (week * (width - left - right)) / (reports.length - 1);
  const y = (share) => baseline - (share * (baseline - top)) / 100;
  const chart = createSvgElement("svg", {
    viewBox: "0 0 " + width + " " + height,
    role: "img",
    "aria-label": "Viikoittaiset osuudet yli 30 ja yli 33 km/h, " + year,
    class: "speed-chart"
  });
  for (let share = 0; share <= 100; share += 20) {
    chart.append(
      createSvgElement("line", { x1: left, y1: y(share), x2: width - right, y2: y(share), class: "chart-grid" }),
      createSvgElement("text", { x: left - 6, y: y(share) + 5, "text-anchor": "end" }, share)
    );
  }
  chart.append(createSvgElement("text", { x: left + 4, y: 13 }, "%"));
  const monthLabels = new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC", month: "short" });
  for (let month = 0; month < 12; month += 2) {
    const date = new Date(Date.UTC(year, month, 1));
    const week = (date - parseDate(firstMonday)) / (7 * 86400000);
    chart.append(
      createSvgElement("text", { x: x(week), y: height - 13, "text-anchor": "middle" }, monthLabels.format(date))
    );
  }

  const detail = createElement("p", "Valitse viikko kaaviosta nähdäksesi luvut.", "muted chart-detail");
  detail.setAttribute("aria-live", "polite");
  const legend = createElement("div", undefined, "chart-legend");
  for (const [metric, label, color, className] of [
    ["over30", "Yli 30 km/h", "var(--chart-north)", "chart-median"],
    ["over33", "Yli 33 km/h", "var(--chart-limit)", "chart-p95"]
  ]) {
    legend.append(createLineLegendItem(label, color, className));
    let path = "";
    let previousWeek = -2;
    const points = [];
    reports.forEach((report, week) => {
      if (!report || report.total.n < MIN_PASSINGS_TO_DISPLAY) return;
      const share = percentage(report.total[metric], report.total.n);
      path += (week === previousWeek + 1 ? " L " : " M ") + x(week) + " " + y(share);
      previousWeek = week;
      points.push(
        createSvgElement("circle", {
          cx: x(week),
          cy: y(share),
          r: 3.5,
          fill: report.daysObserved < report.daysInPeriod ? "var(--surface)" : color,
          stroke: color,
          "stroke-width": 1.5
        })
      );
    });
    chart.append(createSvgElement("path", { d: path, class: className, stroke: color, fill: "none" }), ...points);
  }
  // The full week column is tappable, not just its small dots.
  const halfWeek = (x(1) - x(0)) / 2;
  reports.forEach((report, week) => {
    if (!report || report.total.n < MIN_PASSINGS_TO_DISPLAY) return;
    const description =
      formatPeriodLabel(report.period) +
      " · " +
      formatNumber(report.total.n) +
      " ohitusta · yli 30: " +
      formatPercentage(report.total.over30, report.total.n) +
      " · yli 33: " +
      formatPercentage(report.total.over33, report.total.n) +
      " · " +
      formatCoverage(report);
    const startX = Math.max(left, x(week) - halfWeek);
    const endX = Math.min(width - right, x(week) + halfWeek);
    const hit = createSvgElement("rect", {
      x: startX,
      y: top,
      width: endX - startX,
      height: baseline - top,
      fill: "transparent",
      class: "trend-week"
    });
    hit.append(createSvgElement("title", {}, description));
    hit.addEventListener("click", () => {
      detail.textContent = description;
    });
    chart.append(hit);
  });
  section.append(
    legend,
    chart,
    detail,
    createElement("p", "33 km/h = 10 % yli rajoituksen.", "muted")
  );
  return section;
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
  reportContainer.replaceChildren(
    createElement("h2", "Kehitys ja arkisto · " + year),
    navigation,
    createHistoricalTrend(index, year),
    createElement("h2", selectedPeriodKind === "week" ? "Viikkotilastot" : "Kuukausitilastot"),
    section
  );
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
  if (selectedPeriodKind === "calendar" || selectedPeriodKind === "day") {
    await loadCalendarPage(requestedStart, selectedPeriodKind === "day");
    return;
  }
  if (selectedPeriodKind === "year") {
    const index = await fetchJson("/data/year-v1/index.json");
    const selected = requestedStart ? index.find(({ period }) => period.start === requestedStart) : index[index.length - 1];
    if (selected) renderYearReport(await fetchJson(selected.url), index);
    else reportContainer.replaceChildren(createElement("p", "Ei vielä tallennettuja vuositilastoja."));
    return;
  }
  if (requestedStart && /^\d{4}-\d{2}-\d{2}$/.test(requestedStart) && !year) {
    // Direct links only fetch the one frozen report, not the database index.
    renderReport(await fetchJson(snapshotPath(selectedPeriodKind, requestedStart)));
    return;
  }
  const index = await fetchJson("/data/v4/index.json");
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
    createLink("Selaa arkistoa", selectedPeriodKind === "calendar" || selectedPeriodKind === "day" ? reportPath("calendar") : archivePath(selectedPeriodKind, currentYear))
  );
});
