"use strict";

const calendarPath = (month) => reportPath("calendar", month);
const dayPath = (date) => reportPath("day", date);
const firstOfMonth = (date) => date.slice(0, 7) + "-01";
const weekday = (date) => (parseDate(date).getUTCDay() + 6) % 7;
const mondayOf = (date) => addDays(date, -weekday(date));
const weekNumber = (monday) => {
  const thursday = parseDate(addDays(monday, 3));
  const first = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  return Math.ceil(((thursday - first) / 86400000 + 1) / 7);
};
const shiftMonth = (month, delta) => {
  const date = parseDate(month);
  date.setUTCMonth(date.getUTCMonth() + delta);
  return toDateString(date);
};
const postUrl = (postId) => "https://bsky.app/profile/puksunbussit.bluesky.bot/post/" + postId;

const reportLinks = (date, reports, years) => {
  const links = createElement("nav");
  links.setAttribute("aria-label", translate("Tilastot", "Reports"));
  const month = firstOfMonth(date);
  const starts = [
    ["week", mondayOf(date), translate("Viikko ", "Week ") + weekNumber(mondayOf(date))],
    ["month", month, translate("Kuukausi", "Month")]
  ];
  for (const [kind, start, label] of starts) {
    if (reports.some((item) => item.period.kind === kind && item.period.start === start)) {
      links.append(createLink(label, reportPath(kind, start, month)));
    }
  }
  const year = date.slice(0, 4) + "-01-01";
  if (years.some((item) => item.period.start === year))
    links.append(createLink(translate("Vuosi ", "Year ") + year.slice(0, 4), reportPath("year", year, month)));
  return links;
};

const createWeeklyTrend = (month, weeks, title, unit, valueFor, ticks, color) => {
  const section = createElement("div", undefined, "calendar-trend");
  section.append(createElement("h3", title));
  const values = weeks.map((report) => report ? valueFor(report) : null);
  if (!values.some((value) => value !== null)) {
    section.append(createElement("p", translate("Ei riittävästi viikkotilastoja.", "Not enough weekly statistics."), "muted"));
    return section;
  }
  const width = 560, height = 190;
  const left = 44, right = 18, top = 18, bottom = 32;
  const baseline = height - bottom;
  const firstMonday = mondayOf(month.slice(0, 4) + "-01-01");
  const daysSinceStart = (date) => (parseDate(date) - parseDate(firstMonday)) / 86400000;
  const weekWidth = (width - left - right) / weeks.length;
  const x = (week) => left + week * weekWidth;
  const y = (value) => baseline - (value - ticks[0]) * (baseline - top) / (ticks[ticks.length - 1] - ticks[0]);
  const chart = createSvgElement("svg", {
    viewBox: "0 0 " + width + " " + height,
    role: "group",
    "aria-label": title + " · " + month.slice(0, 4),
    class: "speed-chart"
  });
  chart.append(createSvgElement("rect", {
    x: x(daysSinceStart(month) / 7), y: top,
    width: (daysSinceStart(shiftMonth(month, 1)) - daysSinceStart(month)) / 7 * weekWidth,
    height: baseline - top, fill: "var(--track)"
  }));
  for (const tick of ticks) {
    chart.append(
      createSvgElement("line", { x1: left, y1: y(tick), x2: width - right, y2: y(tick), class: "chart-grid" }),
      createSvgElement("text", { x: left - 6, y: y(tick) + 5, "text-anchor": "end" }, tick)
    );
  }
  chart.append(createSvgElement("text", { x: left + 4, y: 13 }, unit));
  const monthLabels = new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC", month: "short" });
  for (let offset = 0; offset < 12; offset += 2) {
    const date = shiftMonth(month.slice(0, 4) + "-01-01", offset);
    chart.append(createSvgElement("text", {
      x: x(daysSinceStart(date) / 7), y: height - 8, "text-anchor": "start"
    }, monthLabels.format(parseDate(date))));
  }
  let line = "";
  let previousWeek = -2;
  const points = [];
  values.forEach((value, week) => {
    if (value === null) return;
    const report = weeks[week];
    const cx = x(week + 0.5), cy = y(value);
    line += (week === previousWeek + 1 ? " L " : " M ") + cx + " " + cy;
    previousWeek = week;
    const label = formatPeriodLabel(report.period) + " · " + formatNumber(value) + " " + unit;
    const link = createSvgElement("a", {
      href: reportPath("week", report.period.start, month),
      "aria-label": label,
      class: "trend-week"
    });
    link.append(
      createSvgElement("title", {}, label + " · " + formatCoverage(report)),
      createSvgElement("rect", { x: x(week), y: top, width: weekWidth, height: baseline - top, fill: "transparent" }),
      createSvgElement("circle", {
        cx, cy, r: 3.5, fill: report.daysObserved < report.daysInPeriod ? "var(--surface)" : color,
        stroke: color, "stroke-width": 1.5
      })
    );
    points.push(link);
  });
  chart.append(createSvgElement("path", { d: line, stroke: color, "stroke-width": 2.5, fill: "none" }), ...points);
  section.append(chart);
  return section;
};

const createCalendarTrends = (month, reports) => {
  const year = month.slice(0, 4);
  const weeksByStart = new Map(reports.filter(({ period }) => period.kind === "week").map((report) => [report.period.start, report]));
  const weeks = [];
  const end = (Number(year) + 1) + "-01-01";
  for (let start = mondayOf(year + "-01-01"); start < end; start = addDays(start, 7)) {
    weeks.push(weeksByStart.get(start));
  }
  const p95Values = weeks.flatMap((report) => Number.isFinite(report?.total.p95) ? [report.total.p95] : []);
  const firstTick = Math.floor(Math.min(...p95Values, 40) / 5) * 5;
  const lastTick = Math.ceil(Math.max(...p95Values, 50) / 5) * 5;
  const p95Ticks = [];
  for (let tick = firstTick; tick <= lastTick; tick += 5) p95Ticks.push(tick);
  const section = createElement("section", undefined, "lines calendar-trends");
  section.append(
    createElement("h2", translate("Kehitys · ", "Trends · ") + year),
    createElement("p", translate("Valittu kuukausi on korostettu. Avaa viikkotilasto valitsemalla piste. Ontto piste = vajaa mittausviikko.", "The selected month is highlighted. Select a point to open its weekly report. Hollow point = incomplete week."), "muted"),
    createWeeklyTrend(month, weeks, translate("Yli 33 km/h", "Over 33 km/h"), "%", (report) => report.total.n >= MIN_PASSINGS_TO_DISPLAY ? percentage(report.total.over33, report.total.n) : null, [0, 25, 50, 75, 100], "var(--chart-limit)"),
    createWeeklyTrend(month, weeks, translate("P95-huippunopeus", "P95 peak speed"), "km/h", (report) => report.total.n >= MIN_PASSINGS_FOR_P95 && Number.isFinite(report.total.p95) ? report.total.p95 : null, p95Ticks, "var(--chart-north)"),
    createElement("p", translate("33 km/h = 10 % yli rajoituksen. P95: 95 % ohituksista enintään tämä huippunopeus.", "33 km/h = 10% above the speed limit. P95: 95% of passings had a peak speed at or below this value."), "muted")
  );
  return section;
};

const renderCalendar = (month, index, reports, years, data) => {
  periodNavigation.replaceChildren();
  const nav = createElement("nav", undefined, "calendar-navigation");
  nav.setAttribute("aria-label", translate("Kalenterikuukausi", "Calendar month"));
  if (month > index.months[0]) nav.append(createLink(translate("← Edellinen", "← Previous"), calendarPath(shiftMonth(month, -1))));
  nav.append(createLink(translate("Uusin", "Latest"), calendarPath(index.months[index.months.length - 1])));
  if (month < index.months[index.months.length - 1])
    nav.append(createLink(translate("Seuraava →", "Next →"), calendarPath(shiftMonth(month, 1))));
  const monthPicker = createSelect(
    "calendar-month",
    translate("Kuukausi", "Month"),
    index.months.map((start) => [start, formatPeriodLabel({ kind: "month", start, end: shiftMonth(start, 1) })])
  );
  monthPicker.select.value = month;
  monthPicker.select.addEventListener("change", () => {
    location.href = calendarPath(monthPicker.select.value);
  });
  nav.append(monthPicker.container);
  const end = shiftMonth(month, 1);
  const title = createElement("h2");
  const label = formatPeriodLabel({ kind: "month", start: month, end });
  if (reports.some((r) => r.period.kind === "month" && r.period.start === month)) {
    title.append(createLink(label, reportPath("month", month, month)));
  } else title.textContent = label;
  const section = createElement("section", undefined, "lines calendar-section");
  const grid = createElement("div", undefined, "calendar-grid");
  const days = new Map(data.days.map((day) => [day.date, day]));
  for (const heading of translate(["Vk", "Ma", "Ti", "Ke", "To", "Pe", "La", "Su"], ["Wk", "Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"])) {
    grid.append(createElement("strong", heading, "calendar-header"));
  }
  for (let monday = mondayOf(month); monday < end; monday = addDays(monday, 7)) {
    const number = String(weekNumber(monday));
    const week = reports.some((r) => r.period.kind === "week" && r.period.start === monday)
      ? createLink(number, reportPath("week", monday, month))
      : createElement("span", number);
    week.className = "calendar-week";
    week.title = translate("Viikko ", "Week ") + number;
    grid.append(week);
    for (let i = 0; i < 7; i++) {
      const date = addDays(monday, i);
      const day = days.get(date);
      if (date < month || date >= end) {
        grid.append(createElement("span", "", "calendar-empty"));
      } else if (!day || (!day.n && !day.posted)) {
        grid.append(createElement("span", String(Number(date.slice(-2))), "calendar-empty"));
      } else {
        const cell = createLink("", dayPath(date));
        cell.className = "calendar-day";
        cell.append(createElement("strong", String(Number(date.slice(-2)))));
        cell.append(createElement("small", formatNumber(day.n || day.posted), day.n ? "" : "posts-only"));
        cell.title =
          formatDate(date) +
          " · " +
          formatNumber(day.n) +
          translate(" ohitusta · ", " passings · ") +
          formatNumber(day.posted) +
          translate(" Bluesky-julkaisua", " Bluesky posts");
        cell.setAttribute("aria-label", cell.title);
        grid.append(cell);
      }
    }
  }
  section.append(
    createElement(
      "p",
      translate("Valitse päivä nähdäksesi bussit ja Bluesky-julkaisut. Viikkonumero avaa viikkotilaston, kuukauden nimi kuukausitilaston, jos tilasto on valmis.", "Select a day to see buses and Bluesky posts. Select the week number or month name to open its report, if available."),
      "muted"
    ),
    grid,
    createElement(
      "p",
      translate("Päivän pienempi luku: ohituksia, tai Bluesky-julkaisuja (sininen), jos mittauksia ei ole tallennettu.", "The smaller number is the count of passings, or Bluesky posts (blue) when measurements are unavailable."),
      "muted"
    )
  );
  const year = month.slice(0, 4) + "-01-01";
  if (years.some((item) => item.period.start === year))
    nav.append(createLink(translate("Vuosi ", "Year ") + year.slice(0, 4), reportPath("year", year, month)));
  reportContainer.replaceChildren(title, nav, section, createCalendarTrends(month, reports));
};

const createDailySpeedChart = (hours) => {
  const section = createElement("section", undefined, "lines");
  section.append(
    createElement("h2", translate("Huippunopeuksien mediaani tunneittain", "Hourly median peak speed")),
    createElement("p", translate("Kaikki linjat ja suunnat, huippunopeuden kellonajan mukaan (Suomen aika).", "All routes and directions, grouped by the time of peak speed (Finnish time)."), "muted")
  );
  if (hours.some(({ median }) => median !== null)) {
    const color = "var(--chart-north)";
    const legend = createElement("div", undefined, "chart-legend");
    legend.append(
      createLineLegendItem(translate("Mediaani", "Median"), color, "chart-median"),
      createLineLegendItem(translate("Nopeusrajoitus 30 km/h", "Speed limit 30 km/h"), "var(--chart-limit)", "chart-limit")
    );
    section.append(
      legend,
      createSpeedChart([{ label: translate("Kaikki suunnat", "All directions"), color, hours }], false)
    );
  } else {
    section.append(createElement("p", translate("Ei riittävästi mittauksia.", "Not enough measurements."), "muted"));
  }
  section.append(createElement("p", translate("Mediaani näytetään vähintään 5 ohituksen perusteella tunnissa.", "At least 5 passings per hour are required to show the median."), "muted"));
  return section;
};

const renderDayArchive = (day, index, reports, years) => {
  renderCalendarReturn(day.date);
  const nav = createElement("nav");
  nav.setAttribute("aria-label", translate("Päivä", "Day"));
  if (day.date > index.first) nav.append(createLink(translate("← Edellinen", "← Previous"), dayPath(addDays(day.date, -1))));
  if (day.date < index.last) nav.append(createLink(translate("Seuraava →", "Next →"), dayPath(addDays(day.date, 1))));
  const valid = day.passings.filter((row) => row[3] > 0 && row[3] <= SPEED_RANGE_MAXIMUM);
  const { total, hours } = summarizeGroups(valid.map(([time, , , speed]) => ({
    hour: Number(time.slice(0, 2)),
    peakSpeeds: [[speed, 1]]
  })));
  const rows = [
    ...day.passings.map(([time, route, direction, speed, post]) => ({
      time,
      route,
      direction,
      speed,
      post,
      measured: true
    })),
    ...day.unmatchedPosts.map(([time, route, direction, speed, post, band]) => ({
      time,
      route,
      direction,
      speed,
      post,
      band,
      measured: false
    }))
  ];
  const cards = createElement("section", undefined, "cards");
  for (const [title, value] of [
    [translate("Ohituksia", "Passings"), formatNumber(valid.length)],
    [translate("Bluesky-julkaisuja", "Bluesky posts"), formatNumber(new Set(rows.flatMap(({ post }) => (post ? [post] : []))).size)],
    [translate("Yli 33 km/h", "Over 33 km/h"), formatPercentage(valid.filter((row) => row[3] > 33).length, valid.length)],
    [translate("Mediaani", "Median"), total.median === null ? "–" : formatNumber(total.median) + " km/h"]
  ]) {
    const card = createElement("div", title, "card");
    card.append(createElement("strong", value));
    cards.append(card);
  }
  const line = createSelect("calendar-line", translate("Linja", "Route"), [
    ["", translate("Kaikki linjat", "All routes")],
    ...[...new Set(rows.map(({ route }) => route))]
      .sort((a, b) => a.localeCompare(b, "fi", { numeric: true }))
      .map((route) => [route, route])
  ]);
  const direction = createSelect("calendar-direction", translate("Suunta", "Direction"), [
    ["", translate("Kaikki suunnat", "All directions")],
    ["N", translate("Pohjoiseen", "Northbound")],
    ["S", translate("Etelään", "Southbound")],
    ["?", translate("Tuntematon", "Unknown")]
  ]);
  const sort = createSelect("calendar-sort", translate("Järjestys", "Sort"), [
    ["time", translate("Kellonaika", "Time")],
    ["speed", translate("Nopeimmat ensin", "Fastest first")]
  ]);
  const controls = createElement("div", undefined, "chart-filters");
  controls.append(line.container, direction.container, sort.container);
  const results = createElement("div");
  const heading = createElement("div", undefined, "day-row day-heading");
  for (const label of [translate("Klo", "Time"), translate("Linja", "Route"), translate("Suunta", "Dir."), "km/h", "Bluesky"]) heading.append(createElement("strong", label));
  const render = () => {
    const filtered = rows.filter(
      (row) =>
        (!line.select.value || row.route === line.select.value) &&
        (!direction.select.value || row.direction === direction.select.value)
    );
    filtered.sort((a, b) =>
      sort.select.value === "speed"
        ? (b.speed ?? -1) - (a.speed ?? -1) || a.time.localeCompare(b.time)
        : a.time.localeCompare(b.time)
    );
    const fragment = document.createDocumentFragment();
    for (const row of filtered) {
      const item = createElement("div", undefined, "day-row");
      if (!row.measured) item.classList.add("day-post-only");
      const time = createElement("span", row.time);
      const route = createElement("strong", row.route);
      const dir = createElement("span", row.direction === "N" ? "↑" : row.direction === "S" ? "↓" : "–");
      dir.title = row.direction === "N" ? translate("Pohjoiseen", "Northbound") : row.direction === "S" ? translate("Etelään", "Southbound") : translate("Tuntematon suunta", "Unknown direction");
      const speed = createElement(
        "span",
        row.speed === null
          ? row.band === "limit"
            ? "≤30"
            : row.band === "near"
            ? "≤33"
            : "–"
          : formatNumber(row.speed)
      );
      if (row.measured && (row.speed <= 0 || row.speed > SPEED_RANGE_MAXIMUM)) {
        speed.title = translate("Hylätty mittaus", "Rejected measurement");
        speed.classList.add("day-rejected");
      }
      if (row.band === "near") speed.title = translate("Yli 30 ja enintään 33 km/h", "Over 30 and at most 33 km/h");
      if (!row.measured) {
        time.title = translate("Vain Bluesky-julkaisu", "Bluesky post only");
        time.classList.add("posts-only");
      }
      const link = row.post ? createLink("↗", postUrl(row.post)) : createElement("span", "–", "muted");
      if (row.post) {
        link.setAttribute("aria-label", row.time + translate(", linja ", ", route ") + row.route + translate(": avaa Bluesky-julkaisu", ": open Bluesky post"));
        link.title = translate("Avaa Bluesky-julkaisu", "Open Bluesky post");
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      item.append(time, route, dir, speed, link);
      fragment.append(item);
    }
    results.replaceChildren(createElement("p", formatNumber(filtered.length) + translate(" tulosta", " results"), "muted"), heading, fragment);
  };
  for (const control of [line.select, direction.select, sort.select]) control.addEventListener("change", render);
  render();
  const section = createElement("section", undefined, "lines");
  section.append(
    createElement("h2", translate("Bussit ja julkaisut", "Buses and posts")),
    controls,
    results,
    createElement(
      "p",
      translate("Päivä = ohituksen alkamispäivä Suomen ajassa; kellonaika = huippunopeuden hetki. Sininen kellonaika = julkaisu, jota ei yhdistetty tietokantaan. Yliviivattu nopeus = hylätty mittaus.", "Day = date the passing started in Finnish time; time = time of peak speed. Blue time = post not linked to the database. Struck-through speed = rejected measurement."),
      "muted"
    )
  );
  reportContainer.replaceChildren(
    createElement("h2", formatDate(day.date)),
    nav,
    cards,
    reportLinks(day.date, reports, years),
    createDailySpeedChart(hours),
    section
  );
};

const loadCalendarPage = async (requestedStart, dayMode, archiveYear) => {
  const [index, reports, years] = await Promise.all([
    fetchJson("/data/day-v1/index.json"),
    fetchJson("/data/v4/index.json"),
    fetchJson("/data/year-v1/index.json")
  ]);
  if (!index.months.length) {
    reportContainer.replaceChildren(createElement("p", translate("Ei vielä tallennettuja päiviä.", "No days saved yet.")));
    return;
  }
  if (dayMode) {
    const date = requestedStart || index.last;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("404");
    const day = await fetchJson("/data/day-v1/" + date + ".json").catch((error) => {
      if (error.message !== "404") throw error;
      return { date, passings: [], unmatchedPosts: [] };
    });
    renderDayArchive(day, index, reports, years);
  } else {
    const month = requestedStart || [...index.months].reverse().find((start) => start.startsWith(archiveYear || "")) || index.months[index.months.length - 1];
    if (!/^\d{4}-\d{2}-01$/.test(month)) throw new Error("404");
    const data = await fetchJson("/data/calendar-v1/" + month + ".json").catch((error) => {
      if (error.message !== "404") throw error;
      return { month, days: [] };
    });
    renderCalendar(month, index, reports, years, data);
  }
};
