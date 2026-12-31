// Shared yearly overview for the website and Bluesky.
const createYearOverview = (report, dark = false, includeHeader = true) => {
  const width = 1200;
  const height = 900;
  const top = includeHeader ? 0 : 210;
  const theme = dark
    ? {
        text: "#e6eff3",
        background: "#1b2a32",
        grid: "#49606a",
        muted: "#a9bdc7",
        red: "#fc8490",
        orange: "#ffc18b",
        blue: "#7bd1ff",
        green: "#85ce91",
        bar: "#6398b3"
      }
    : {
        text: "#142c39",
        background: "#fff",
        grid: "#d5e0e5",
        muted: "#506873",
        red: "#b33442",
        orange: "#b65e13",
        blue: "#075b82",
        green: "#287d42",
        bar: "#8db4c6"
      };
  const labels = [
    "Tammi",
    "Helmi",
    "Maalis",
    "Huhti",
    "Touko",
    "Kesä",
    "Heinä",
    "Elo",
    "Syys",
    "Loka",
    "Marras",
    "Joulu"
  ];
  const number = new Intl.NumberFormat("fi-FI", { maximumFractionDigits: 1 });
  const format = (value) => (value === null ? "–" : number.format(value));
  const percent = (count, n) => (n ? (100 * count) / n : null);
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
      width +
      '" height="' +
      (height - top) +
      '" viewBox="0 ' +
      top +
      " " +
      width +
      " " +
      (height - top) +
      '" role="img" aria-label="Vuositilastot kuukausittain">',
    '<rect width="100%" height="' + height + '" fill="' + theme.background + '"/>'
  ];
  const text = (x, y, value, size = 17, anchor = "start", color = theme.text, weight = "normal") =>
    svg.push(
      '<text x="' +
        x +
        '" y="' +
        y +
        '" fill="' +
        color +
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

  if (includeHeader) {
    text(55, 37, "PUKSUN BUSSIT · VUOSITILASTO", 20, "start", theme.blue, "bold");
    text(55, 88, "Vuosi " + report.period.start.slice(0, 4), 46, "start", theme.text, "bold");
    text(55, 116, "Eskolantie · 30 km/h", 18, "start", theme.muted);
    const total = report.total;
    const cards = [
      [format(total.n), "Ohituksia"],
      [format(total.median), "Mediaani, km/h"],
      [format(total.p95), "P95, km/h"],
      [total.n ? format(percent(total.over33, total.n)) + " %" : "–", "Yli 33 km/h"]
    ];
    cards.forEach(([value, label], index) => {
      const x = 55 + index * 287;
      text(x, 168, value, 34, "start", theme.text, "bold");
      text(x, 195, label, 17, "start", theme.muted);
    });
  }

  const left = 80,
    right = 1165;
  const step = (right - left) / 12;
  const x = (slot) => left + (slot + 0.5) * step;
  const panel = (title, yTop, plotHeight, minimum, maximum, ticks, unit, series, range = null) => {
    text(left, yTop - 14, title, 23, "start", theme.text, "bold");
    const y = (value) => yTop + (plotHeight * (maximum - value)) / (maximum - minimum);
    for (const tick of ticks) {
      line(
        left,
        y(tick),
        right,
        y(tick),
        tick === 30 && unit === "km/h" ? theme.orange : theme.grid,
        tick === 30 && unit === "km/h" ? 2 : 1,
        tick === 30 && unit === "km/h" ? "5 4" : ""
      );
      text(left - 8, y(tick) + 5, format(tick) + (unit === "%" ? " %" : ""), 15, "end", theme.muted);
    }
    labels.forEach((label, slot) => text(x(slot), yTop + plotHeight + 20, label, 15, "middle", theme.muted));
    if (
      range &&
      report.months.some((month) => month && Number.isFinite(range.low(month)) && Number.isFinite(range.high(month)))
    ) {
      const legendX = right - (series.length + 1) * 200;
      svg.push(
        '<rect x="' +
          legendX +
          '" y="' +
          (yTop - 30) +
          '" width="28" height="14" fill="' +
          range.color +
          '" opacity="0.22"/>'
      );
      text(legendX + 34, yTop - 17, range.label, 16);
      let points = [];
      const drawBand = () => {
        if (!points.length) return;
        const upper = points.map(({ slot, high }) => x(slot) + "," + y(high));
        const lower = [...points].reverse().map(({ slot, low }) => x(slot) + "," + y(low));
        if (points.length === 1) {
          const { slot, low, high } = points[0];
          svg.push(
            '<rect x="' +
              (x(slot) - 4) +
              '" y="' +
              y(high) +
              '" width="8" height="' +
              (y(low) - y(high)) +
              '" fill="' +
              range.color +
              '" opacity="0.22"/>'
          );
        } else {
          svg.push(
            '<polygon points="' + [...upper, ...lower].join(" ") + '" fill="' + range.color + '" opacity="0.22"/>'
          );
        }
        points = [];
      };
      report.months.forEach((month, slot) => {
        if (!month || month.n < 5 || !Number.isFinite(range.low(month)) || !Number.isFinite(range.high(month))) {
          drawBand();
        } else {
          points.push({ slot, low: range.low(month), high: range.high(month) });
        }
      });
      drawBand();
    }
    series.forEach(({ label, color, value }, i) => {
      const legendX = right - (series.length - i) * 200;
      line(legendX, yTop - 23, legendX + 28, yTop - 23, color, 3);
      text(legendX + 34, yTop - 17, label, 16);
      let previous = null;
      report.months.forEach((month, slot) => {
        if (!month || month.n < 5) {
          previous = null;
          return;
        }
        const v = value(month);
        if (v === null) {
          previous = null;
          return;
        }
        if (previous) line(x(previous.slot), y(previous.value), x(slot), y(v), color, 3);
        const partial = month.daysObserved < month.daysInPeriod;
        svg.push(
          '<circle cx="' +
            x(slot) +
            '" cy="' +
            y(v) +
            '" r="4.5" fill="' +
            (partial ? theme.background : color) +
            '" stroke="' +
            color +
            '" stroke-width="2"><title>' +
            labels[slot] +
            ": " +
            label +
            " " +
            format(v) +
            " " +
            unit +
            " (n=" +
            month.n +
            ")</title></circle>"
        );
        previous = { slot, value: v };
      });
    });
    return y;
  };
  const shares = report.months.flatMap((m) => (m && m.n >= 5 ? [percent(m.over33, m.n), percent(m.over30, m.n)] : []));
  const shareMin = Math.min(70, Math.floor(Math.min(100, ...shares) / 10) * 10);
  const shareStep = shareMin < 50 ? 20 : 10;
  const shareTicks = [];
  for (let tick = shareMin; tick <= 100; tick += shareStep) shareTicks.push(tick);
  if (!shareTicks.includes(100)) shareTicks.push(100);
  panel("Ylinopeuksien osuus", 255, 142, shareMin, 100, shareTicks, "%", [
    { label: "Yli 30 km/h", color: theme.red, value: (m) => percent(m.over30, m.n) },
    { label: "Yli 33 km/h", color: theme.orange, value: (m) => percent(m.over33, m.n) }
  ]);
  const speeds = report.months.flatMap((m) => (m ? [m.p25, m.median, m.p75, m.p95].filter(Number.isFinite) : []));
  const speedMin = Math.min(25, Math.floor(Math.min(25, ...speeds) / 5) * 5);
  const speedMax = Math.max(50, Math.ceil(Math.max(50, ...speeds) / 5) * 5);
  const speedStep = speedMax - speedMin > 50 ? 10 : 5;
  const speedTicks = new Set([speedMin, 30, speedMax]);
  for (let tick = Math.ceil(speedMin / speedStep) * speedStep; tick <= speedMax; tick += speedStep)
    speedTicks.add(tick);
  panel(
    "Huippunopeudet (km/h)",
    485,
    142,
    speedMin,
    speedMax,
    speedTicks,
    "km/h",
    [
      { label: "Mediaani", color: theme.blue, value: (m) => m.median },
      { label: "P95", color: theme.green, value: (m) => m.p95 }
    ],
    { label: "P25–P75 (50 %)", color: theme.blue, low: (m) => m.p25, high: (m) => m.p75 }
  );
  const countMax = Math.max(1, ...report.months.map((month) => (month ? month.n : 0)));
  const countStep = Math.max(1, 2 * Math.pow(10, Math.floor(Math.log10(countMax / 4))));
  const countAxis = Math.ceil(countMax / countStep) * countStep;
  const countTicks = [...new Set([0, Math.round(countAxis / 2), countAxis])];
  const countY = panel("Mitattuja ohituksia kuukaudessa", 708, 106, 0, countAxis, countTicks, "", []);
  report.months.forEach((month, slot) => {
    if (!month || !month.n) return;
    const partial = month.daysObserved < month.daysInPeriod;
    svg.push(
      '<rect x="' +
        (x(slot) - step * 0.3) +
        '" y="' +
        countY(month.n) +
        '" width="' +
        step * 0.6 +
        '" height="' +
        (countY(0) - countY(month.n)) +
        '" fill="' +
        theme.bar +
        '" opacity="' +
        (partial ? 0.5 : 1) +
        '"><title>' +
        labels[slot] +
        ": " +
        format(month.n) +
        " ohitusta, " +
        month.daysObserved +
        "/" +
        month.daysInPeriod +
        " päivää</title></rect>"
    );
  });
  text(
    left,
    864,
    "Mittauksia " +
      report.daysObserved +
      "/" +
      report.daysInPeriod +
      " päivältä · Hylättyjä ohituksia: " +
      format(report.excludedOutliers),
    16,
    "start",
    theme.muted
  );
  text(
    left,
    886,
    "Ontto piste / haalea pylväs = vajaa mittauskuukausi · Katkoviiva = 30 km/h",
    16,
    "start",
    theme.muted
  );
  svg.push("</svg>");
  return svg.join("");
};

if (typeof module !== "undefined") module.exports = { createYearOverview };
