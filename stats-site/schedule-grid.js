// The same SVG is rendered in the browser and rasterized for Bluesky.
const createScheduleGrid = (snapshot, metric = "median", dark = false) => {
  const width = 1200;
  const height = 900;
  const lines = ["61(N)", "69", "70"];
  const directions = ["S", "N"];
  const categories = [
    { key: "early", label: "Etuajassa", color: dark ? "#85ce91" : "#287d42" },
    { key: "on time", label: "Ajallaan", color: dark ? "#c4cbd0" : "#69747a" },
    { key: "late", label: "Myöhässä", color: dark ? "#ffc18b" : "#b65e13" },
    { key: "very late", label: "Myöhässä ≥4 min", color: dark ? "#ff8b93" : "#b83143" }
  ];
  const theme = dark
    ? { text: "#e6eff3", background: "#1b2a32", grid: "#49606a", limit: "#ffcd56" }
    : { text: "#142c39", background: "#fff", grid: "#d5e0e5", limit: "#aa8121" };
  const week = snapshot.period.kind === "week";
  const year = snapshot.period.kind === "year";
  const days = Math.round((Date.parse(snapshot.period.end) - Date.parse(snapshot.period.start)) / 86400000);
  const slotCount = year ? 12 : week ? days * 6 : days;
  const minimumCount = metric === "p95" ? 20 : 5;
  const cells = snapshot.cells.filter(
    (cell) => Number.isInteger(cell.n) && cell.n >= minimumCount && Number.isFinite(cell[metric])
  );
  const minimum = Math.min(20, ...cells.map((cell) => Math.floor(cell[metric] / 5) * 5));
  const maximum = Math.max(40, ...cells.map((cell) => Math.ceil(cell[metric] / 5) * 5));
  const tickStep = maximum - minimum <= 30 ? 5 : 10;
  const speedTicks = new Set([minimum, maximum]);
  for (let speed = Math.ceil(minimum / tickStep) * tickStep; speed <= maximum; speed += tickStep) {
    speedTicks.add(speed);
  }
  const title = metric === "p95" ? "P95-huippunopeus" : "Huippunopeuden mediaani";
  const date = new Date(snapshot.period.start + "T00:00:00Z");
  const formatDate = (value) => new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC" }).format(value);
  let periodLabel;
  if (week) {
    periodLabel = formatDate(date) + "–" + formatDate(new Date(Date.parse(snapshot.period.end) - 86400000));
  } else if (year) {
    periodLabel = "Vuosi " + snapshot.period.start.slice(0, 4);
  } else {
    const month = new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC", month: "long", year: "numeric" }).format(date);
    periodLabel = month[0].toUpperCase() + month.slice(1);
  }
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
      width +
      '" height="' +
      height +
      '" viewBox="0 0 ' +
      width +
      " " +
      height +
      '" role="img" aria-label="Huippunopeudet linjoittain, suunnittain ja aikataulun mukaan">',
    '<rect width="100%" height="100%" fill="' + theme.background + '"/>'
  ];
  const text = (x, y, value, size = 17, anchor = "middle", weight = "normal") =>
    svg.push(
      '<text x="' +
        x +
        '" y="' +
        y +
        '" fill="' +
        theme.text +
        '" font-family="Noto Sans, sans-serif" font-size="' +
        size +
        '" font-weight="' +
        weight +
        '" text-anchor="' +
        anchor +
        '">' +
        value +
        "</text>"
    );
  const line = (x1, y1, x2, y2, color, strokeWidth = 1, dash = "") =>
    svg.push(
      '<line x1="' +
        x1 +
        '" y1="' +
        y1 +
        '" x2="' +
        x2 +
        '" y2="' +
        y2 +
        '" stroke="' +
        color +
        '" stroke-width="' +
        strokeWidth +
        '"' +
        (dash ? ' stroke-dasharray="' + dash + '"' : "") +
        "/>"
    );

  text(width / 2, 35, "Puksun bussit · " + periodLabel, 27, "middle", "bold");
  text(width / 2, 65, title + " (km/h) · " + (year ? "kuukausittain" : week ? "4 tunnin jaksot" : "päivittäin"), 19);
  const panelWidth = 505;
  const plotHeight = 178;
  const left = [102, 672];
  text(left[0] + panelWidth / 2, 105, "Etelään ↓", 23, "middle", "bold");
  text(left[1] + panelWidth / 2, 105, "Pohjoiseen ↑", 23, "middle", "bold");
  const ticks = year ? Array.from({ length: 12 }, (_, index) => index) : week
    ? Array.from({ length: 7 }, (_, index) => index * 6)
    : [0, 6, 13, 20, 27].filter((slot) => slot < slotCount);
  const tickLabel = (index) => (week ? ["ma", "ti", "ke", "to", "pe", "la", "su"][index / 6] : String(index + 1));
  const slotLabel = (slot) => {
    if (year) return new Intl.DateTimeFormat("fi-FI", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(Date.UTC(date.getUTCFullYear(), slot, 1)));
    const day = new Date(date.getTime() + Math.floor(week ? slot / 6 : slot) * 86400000);
    return (
      formatDate(day) +
      (week
        ? " klo " + String((slot % 6) * 4).padStart(2, "0") + "–" + String(((slot % 6) + 1) * 4).padStart(2, "0")
        : "")
    );
  };

  lines.forEach((route, row) => {
    const top = 130 + row * 226;
    text(18, top + plotHeight / 2 + 5, route, 20, "start", "bold");
    directions.forEach((direction, column) => {
      const start = left[column];
      const x = (slot) => start + ((slot + 0.5) * panelWidth) / slotCount;
      const y = (speed) => top + ((maximum - speed) * plotHeight) / (maximum - minimum);
      for (const speed of speedTicks) {
        line(
          start,
          y(speed),
          start + panelWidth,
          y(speed),
          speed === 30 ? theme.limit : theme.grid,
          speed === 30 ? 2 : 1
        );
        text(start - 7, y(speed) + 5, speed, 15, "end");
      }
      for (const tick of ticks) {
        const boundary = start + (tick * panelWidth) / slotCount;
        line(boundary, top, boundary, top + plotHeight, theme.grid);
        text(week ? boundary + (3 * panelWidth) / slotCount : x(tick), top + plotHeight + 20, tickLabel(tick), 15);
      }
      line(start + panelWidth, top, start + panelWidth, top + plotHeight, theme.grid);
      if (week) {
        for (let slot = 1; slot < slotCount; slot++) {
          const boundary = start + (slot * panelWidth) / slotCount;
          line(boundary, top + plotHeight, boundary, top + plotHeight + 4, theme.grid);
        }
      }
      const panelCells = cells.filter((cell) => cell.line === route && cell.direction === direction);
      if (!panelCells.length) text(start + panelWidth / 2, top + plotHeight / 2 - 7, "Ei riittävästi havaintoja", 17);
      for (const category of categories) {
        const bySlot = new Map(
          panelCells.filter((cell) => cell.category === category.key).map((cell) => [cell.slot, cell])
        );
        let previous = null;
        for (let slot = 0; slot < slotCount; slot++) {
          const cell = bySlot.get(slot);
          if (!cell) continue;
          if (previous) {
            line(
              x(previous.slot),
              y(previous[metric]),
              x(slot),
              y(cell[metric]),
              category.color,
              2.5,
              slot - previous.slot > 1 ? "6 5" : ""
            );
          }
          const tooltip =
            slotLabel(slot) +
            " · " +
            category.label +
            ": " +
            cell[metric].toFixed(1).replace(".", ",") +
            " km/h (n=" +
            cell.n +
            ")";
          svg.push(
            '<circle cx="' +
              x(slot) +
              '" cy="' +
              y(cell[metric]) +
              '" r="3" fill="' +
              category.color +
              '"><title>' +
              tooltip +
              "</title></circle>"
          );
          previous = cell;
        }
      }
    });
  });
  const legendX = [105, 360, 615, 870];
  categories.forEach((category, index) => {
    line(legendX[index], 825, legendX[index] + 30, 825, category.color, 4);
    text(legendX[index] + 38, 831, category.label, 18, "start");
  });
  text(width / 2, 858, "Etuajassa ≥2 min · ajallaan alle 2 min · myöhässä 2–4 min · erittäin myöhässä ≥4 min", 16);
  text(width / 2, 883, "Vähintään " + minimumCount + " ohitusta / ryhmä · keltainen: 30 km/h · katkoviiva: puuttuvia jaksoja", 16);
  svg.push("</svg>");
  return svg.join("");
};

if (typeof module !== "undefined") module.exports = { createScheduleGrid };
