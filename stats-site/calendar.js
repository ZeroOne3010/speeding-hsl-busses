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
  links.setAttribute("aria-label", "Tilastot");
  const starts = [
    ["week", mondayOf(date), "Viikko " + weekNumber(mondayOf(date))],
    ["month", firstOfMonth(date), "Kuukausi"]
  ];
  for (const [kind, start, label] of starts) {
    if (reports.some((item) => item.period.kind === kind && item.period.start === start)) {
      links.append(createLink(label, reportPath(kind, start)));
    }
  }
  const year = date.slice(0, 4) + "-01-01";
  if (years.some((item) => item.period.start === year))
    links.append(createLink("Vuosi " + year.slice(0, 4), reportPath("year", year)));
  return links;
};

const renderCalendar = (month, index, reports, years, data) => {
  renderPeriodNavigation(Number(month.slice(0, 4)), false);
  const nav = createElement("nav", undefined, "calendar-navigation");
  nav.setAttribute("aria-label", "Kalenterikuukausi");
  if (month > index.months[0]) nav.append(createLink("← Edellinen", calendarPath(shiftMonth(month, -1))));
  nav.append(createLink("Uusin", calendarPath(index.months[index.months.length - 1])));
  if (month < index.months[index.months.length - 1])
    nav.append(createLink("Seuraava →", calendarPath(shiftMonth(month, 1))));
  const monthPicker = createSelect(
    "calendar-month",
    "Kuukausi",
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
    title.append(createLink(label, reportPath("month", month)));
  } else title.textContent = label;
  const section = createElement("section", undefined, "lines calendar-section");
  const grid = createElement("div", undefined, "calendar-grid");
  const days = new Map(data.days.map((day) => [day.date, day]));
  for (const heading of ["Vk", "Ma", "Ti", "Ke", "To", "Pe", "La", "Su"]) {
    grid.append(createElement("strong", heading, "calendar-header"));
  }
  for (let monday = mondayOf(month); monday < end; monday = addDays(monday, 7)) {
    const number = String(weekNumber(monday));
    const week = reports.some((r) => r.period.kind === "week" && r.period.start === monday)
      ? createLink(number, reportPath("week", monday))
      : createElement("span", number);
    week.className = "calendar-week";
    week.title = "Viikko " + number;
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
        if (day.n) {
          const bar = createElement("span", undefined, "calendar-speed");
          const fill = createElement("i");
          fill.style.width = percentage(day.over33, day.n) + "%";
          bar.append(fill);
          cell.append(bar);
        }
        cell.title =
          formatDate(date) +
          " · " +
          formatNumber(day.n) +
          " ohitusta · " +
          formatNumber(day.posted) +
          " Bluesky-julkaisua";
        cell.setAttribute("aria-label", cell.title);
        grid.append(cell);
      }
    }
  }
  section.append(
    createElement(
      "p",
      "Valitse päivä nähdäksesi bussit ja Bluesky-julkaisut. Viikkonumero avaa viikkotilaston.",
      "muted"
    ),
    grid,
    createElement(
      "p",
      "Päivän pienempi luku: ohituksia, tai Bluesky-julkaisuja (sininen), jos mittauksia ei ole tallennettu. Punainen palkki: osuus yli 33 km/h.",
      "muted"
    )
  );
  const year = month.slice(0, 4) + "-01-01";
  if (years.some((item) => item.period.start === year))
    nav.append(createLink("Vuosi " + year.slice(0, 4), reportPath("year", year)));
  reportContainer.replaceChildren(title, nav, section);
};

const renderDayArchive = (day, index, reports, years) => {
  renderPeriodNavigation(Number(day.date.slice(0, 4)), false);
  const nav = createElement("nav");
  nav.setAttribute("aria-label", "Päivä");
  if (day.date > index.first) nav.append(createLink("← Edellinen", dayPath(addDays(day.date, -1))));
  nav.append(createLink("Kalenteri", calendarPath(firstOfMonth(day.date))));
  if (day.date < index.last) nav.append(createLink("Seuraava →", dayPath(addDays(day.date, 1))));
  const valid = day.passings.filter((row) => row[3] > 0 && row[3] <= SPEED_RANGE_MAXIMUM);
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
    ["Ohituksia", formatNumber(valid.length)],
    ["Bluesky-julkaisuja", formatNumber(new Set(rows.flatMap(({ post }) => (post ? [post] : []))).size)],
    ["Yli 33 km/h", formatPercentage(valid.filter((row) => row[3] > 33).length, valid.length)]
  ]) {
    const card = createElement("div", title, "card");
    card.append(createElement("strong", value));
    cards.append(card);
  }
  const line = createSelect("calendar-line", "Linja", [
    ["", "Kaikki linjat"],
    ...[...new Set(rows.map(({ route }) => route))]
      .sort((a, b) => a.localeCompare(b, "fi", { numeric: true }))
      .map((route) => [route, route])
  ]);
  const direction = createSelect("calendar-direction", "Suunta", [
    ["", "Kaikki suunnat"],
    ["N", "Pohjoiseen"],
    ["S", "Etelään"],
    ["?", "Tuntematon"]
  ]);
  const sort = createSelect("calendar-sort", "Järjestys", [
    ["time", "Kellonaika"],
    ["speed", "Nopeimmat ensin"]
  ]);
  const controls = createElement("div", undefined, "chart-filters");
  controls.append(line.container, direction.container, sort.container);
  const results = createElement("div");
  const heading = createElement("div", undefined, "day-row day-heading");
  for (const label of ["Klo", "Linja", "Suunta", "km/h", "Bluesky"]) heading.append(createElement("strong", label));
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
      dir.title = row.direction === "N" ? "Pohjoiseen" : row.direction === "S" ? "Etelään" : "Tuntematon suunta";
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
        speed.title = "Hylätty mittaus";
        speed.classList.add("day-rejected");
      }
      if (row.band === "near") speed.title = "Yli 30 ja enintään 33 km/h";
      if (!row.measured) {
        time.title = "Vain Bluesky-julkaisu";
        time.classList.add("posts-only");
      }
      const link = row.post ? createLink("↗", postUrl(row.post)) : createElement("span", "–", "muted");
      if (row.post) {
        link.setAttribute("aria-label", row.time + ", linja " + row.route + ": avaa Bluesky-julkaisu");
        link.title = "Avaa Bluesky-julkaisu";
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      item.append(time, route, dir, speed, link);
      fragment.append(item);
    }
    results.replaceChildren(createElement("p", formatNumber(filtered.length) + " tulosta", "muted"), heading, fragment);
  };
  for (const control of [line.select, direction.select, sort.select]) control.addEventListener("change", render);
  render();
  const section = createElement("section", undefined, "lines");
  section.append(
    createElement("h2", "Bussit ja julkaisut"),
    controls,
    results,
    createElement(
      "p",
      "Päivä = ohituksen alkamispäivä Suomen ajassa; kellonaika = huippunopeuden hetki. Sininen kellonaika = julkaisu, jota ei yhdistetty tietokantaan. Yliviivattu nopeus = hylätty mittaus.",
      "muted"
    )
  );
  reportContainer.replaceChildren(
    createElement("h2", formatDate(day.date)),
    nav,
    cards,
    reportLinks(day.date, reports, years),
    section
  );
};

const loadCalendarPage = async (requestedStart, dayMode) => {
  const [index, reports, years] = await Promise.all([
    fetchJson("/data/day-v1/index.json"),
    fetchJson("/data/v4/index.json"),
    fetchJson("/data/year-v1/index.json")
  ]);
  if (!index.months.length) {
    reportContainer.replaceChildren(createElement("p", "Ei vielä tallennettuja päiviä."));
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
    const month = requestedStart || index.months[index.months.length - 1];
    if (!/^\d{4}-\d{2}-01$/.test(month)) throw new Error("404");
    const data = await fetchJson("/data/calendar-v1/" + month + ".json").catch((error) => {
      if (error.message !== "404") throw error;
      return { month, days: [] };
    });
    renderCalendar(month, index, reports, years, data);
  }
};
