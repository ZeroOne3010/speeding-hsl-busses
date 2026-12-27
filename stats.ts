import Database from "better-sqlite3";
import { createServer } from "http";
import { BskyAgent } from "@atproto/api";
import { ChartJSNodeCanvas } from "chartjs-node-canvas";

export type PeriodKind = "week" | "month";
type Period = { kind: PeriodKind; start: string; end: string; from: number; to: number };
type Count = { n: number; over30: number; over33: number; max: number | null };
type LineCount = Count & { line: string };
export type Report = { period: Period; total: Count; lines: LineCount[]; daysObserved: number; daysInPeriod: number };

const dateFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Helsinki", year: "numeric", month: "2-digit", day: "2-digit" });
const localDate = (ms: number) => {
  const parts = dateFormat.formatToParts(ms);
  return ["year","month","day"].map(type => parts.find(p => p.type === type)!.value).join("-");
};
const iso = (d: Date) => d.toISOString().slice(0, 10);
const parseDate = (s: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error("Invalid date");
  const d = new Date(s + "T00:00:00Z");
  if (!Number.isFinite(d.getTime()) || iso(d) !== s) throw new Error("Invalid date");
  return d;
};
const shiftDay = (s: string, n: number) => {
  const d = parseDate(s); d.setUTCDate(d.getUTCDate() + n); return iso(d);
};
const shiftMonth = (s: string, n: number) => {
  const d = parseDate(s); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n); return iso(d);
};
// Helsinki's midnight lies on the preceding UTC date, including during DST.
const offsetFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Helsinki", timeZoneName: "longOffset" });
const midnight = (s: string) => {
  const utc = parseDate(s).getTime();
  const parts = offsetFormat.formatToParts(utc);
  const match = parts.find(p => p.type === "timeZoneName")?.value.match(/^GMT([+-])(\d{2}):(\d{2})$/);
  if (!match) throw new Error("Missing timezone offset");
  return utc / 1000 - (match[1] === "+" ? 1 : -1) * (Number(match[2]) * 60 + Number(match[3])) * 60;
};

export function periodFor(kind: PeriodKind, start: string): Period {
  const d = parseDate(start);
  if ((kind === "week" && d.getUTCDay() !== 1) || (kind === "month" && d.getUTCDate() !== 1)) throw new Error("Invalid period start");
  const end = kind === "week" ? shiftDay(start, 7) : shiftMonth(start, 1);
  return { kind, start, end, from: midnight(start), to: midnight(end) };
}

export function latestClosed(kind: PeriodKind, now = Date.now()): Period {
  // Allow the collector time to finish passings that began before midnight.
  const day = localDate(now - 15 * 60 * 1000);
  const monday = shiftDay(day, -((parseDate(day).getUTCDay() + 6) % 7));
  return periodFor(kind, kind === "week" ? shiftDay(monday, -7) : shiftMonth(day, -1));
}

const percent = (n: number, total: number) => total ? (100 * n / total) : 0;
const formatPercent = (n: number, total: number) => total ? percent(n, total).toLocaleString("fi-FI", { maximumFractionDigits: 1 }) + " %" : "–";
const formatNumber = (n: number) => n.toLocaleString("fi-FI", { maximumFractionDigits: 1 });

const emptyCount = (): Count => ({ n: 0, over30: 0, over33: 0, max: null });
const add = (count: Count, speed: number) => {
  count.n++;
  if (speed > 30) count.over30++;
  if (speed > 33) count.over33++;
  count.max = Math.max(count.max ?? 0, speed);
};

// Include any completed week overlapping the requested calendar year, even
// the week that began in December of the previous year.
export function periodsInYear(kind: PeriodKind, year: number, now = Date.now()): Period[] {
  const jan1 = String(year) + "-01-01";
  const nextJan1 = String(year + 1) + "-01-01";
  const first = kind === "week" ? shiftDay(jan1, -((parseDate(jan1).getUTCDay()+6)%7)) : jan1;
  const latest = latestClosed(kind,now);
  const periods: Period[] = [];
  for (let start=first; start < nextJan1 && start <= latest.start;) {
    const p = periodFor(kind,start);
    periods.push(p);
    start = p.end;
  }
  return periods;
}

// Ordered, non-overlapping periods. Scan stored passings once for the requested
// range; no generated tables, uploads, or schema changes.
export function readReports(dbPath: string, periods: Period[]): Report[] {
  if (!periods.length) return [];
  const accum = periods.map(period => {
    const days: number[] = [];
    for (let day=period.start;day<period.end;day=shiftDay(day,1)) days.push(midnight(day));
    return {period,total:emptyCount(),byLine:new Map<string,LineCount>(),days,seen:new Set<number>()};
  });
  const locate = (length: number, predicate:(index:number)=>boolean) => {
    let lo=0, hi=length;
    while(lo<hi) { const mid=Math.floor((lo+hi)/2); if(predicate(mid)) hi=mid; else lo=mid+1; }
    return lo;
  };
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    const rows = db.prepare("SELECT line, max_speed_kph AS speed, first_observed_at AS timestamp FROM buses WHERE first_observed_at >= ? AND first_observed_at < ? AND max_speed_kph > 0").iterate(periods[0].from, periods[periods.length-1].to) as Iterable<{line:string;speed:number;timestamp:number}>;
    for (const row of rows) {
      const current = accum[locate(accum.length,i=>row.timestamp<accum[i].period.to)];
      if(!current || row.timestamp<current.period.from) continue;
      const dayIndex=locate(current.days.length,i=>row.timestamp<current.days[i])-1;
      current.seen.add(dayIndex);
      add(current.total,row.speed);
      if(!current.byLine.has(row.line)) current.byLine.set(row.line,{line:row.line,...emptyCount()});
      add(current.byLine.get(row.line)!,row.speed);
    }
    return accum.map(a=>({period:a.period,total:a.total,
      lines:[...a.byLine.values()].sort((x,y)=>x.line.localeCompare(y.line,"fi",{numeric:true})),
      daysObserved:a.seen.size,daysInPeriod:a.days.length}));
  } finally {db.close();}
}

export function readReport(dbPath: string, period: Period): Report {
  return readReports(dbPath,[period])[0];
}

const dateLabel = (s: string) => parseDate(s).toLocaleDateString("fi-FI", { timeZone: "UTC" });
const label = (p: Period) => dateLabel(p.start) + "–" + dateLabel(shiftDay(p.end, -1));
export const reportLink = (p: Period) => "/?period=" + p.kind + "&start=" + p.start;
const coverage = (r: Report) => `Mittauksia ${r.daysObserved}/${r.daysInPeriod} päivältä.`;
export function postText(r: Report, baseUrl: string) {
  const t = r.total;
  return `${r.period.kind === "week" ? "Viikko" : "Kuukausi"} ${label(r.period)}: ${formatNumber(t.n)} ohitusta. Yli 30 km/h: ${formatPercent(t.over30,t.n)}; yli 33 km/h: ${formatPercent(t.over33,t.n)}. ${coverage(r)}\n${baseUrl.replace(/\/$/,"")}${reportLink(r.period)}`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));
const pageShell = (content:string) => {
  return `<!doctype html><html lang="fi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Puksun bussit · Tilastot</title><style>
  *{box-sizing:border-box}body{margin:0;background:#f2f6f7;color:#142c39;font:16px/1.5 system-ui,sans-serif}main{max-width:900px;margin:auto;padding:24px 16px 48px}header{border-bottom:1px solid #d5e0e5;margin-bottom:20px}h1{font-size:clamp(28px,6vw,48px);line-height:1.04;margin:12px 0}h2{font-size:20px;margin-top:24px}a{color:#075b82}nav{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:14px 0}nav a,nav span{padding:9px 13px;border:1px solid #becdd3;border-radius:8px;background:white;text-decoration:none}nav [aria-current]{background:#075b82;color:white}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px}.card,.lines{background:white;border:1px solid #d5e0e5;border-radius:12px;padding:14px}.card strong{display:block;font-size:clamp(24px,5vw,36px);line-height:1.2}.line{padding:12px 0;border-top:1px solid #e1e9ed}.row{display:flex;justify-content:space-between;gap:8px}.bar{height:14px;border-radius:6px;overflow:hidden;background:#e5e9ef;display:flex;margin:6px 0}.bar i{background:#1c8763}.bar b{background:#e8bc5c}.bar em{background:#b33442}.legend{display:flex;flex-wrap:wrap;gap:12px;font-size:14px}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px}.muted{color:#506873;font-size:14px}footer{margin-top:24px}</style></head>
  <body><main><header><p class="muted">ESKOLANTIE · 30 KM/H</p><h1>Puksun bussit</h1><p>Bussien mitatut nopeudet Pukinmäessä</p></header>${content}  <footer class="muted">Yksi ohitus on yksi tallennettu mittaussarja, ei yksi eri bussi. Nopeus on ohituksen suurin kirjattu mittaus. Alle kymmenen mittauspisteen ohituksia ja eräitä poikkeavia havaintoja ei tallenneta. Luvut eivät kata kaikkea bussiliikennettä, eivätkä ne ole virallisia ylinopeusmittauksia. Lähde: HSL:n ajoneuvopaikannus. <a href="https://bsky.app/profile/puksunbussit.bluesky.bot">Puksun bussit Blueskyssä</a>.</footer></main></body></html>`;
};
export function renderPage(r: Report, latest: Period) {
  const p = r.period;
  const previous = periodFor(p.kind,p.kind === "week" ? shiftDay(p.start,-7) : shiftMonth(p.start,-1));
  const next = periodFor(p.kind,p.end);
  const total = r.total;
  const bar = (count: Count) => `<div class="bar" aria-hidden="true"><i style="width:${percent(count.n-count.over30,count.n)}%"></i><b style="width:${percent(count.over30-count.over33,count.n)}%"></b><em style="width:${percent(count.over33,count.n)}%"></em></div>`;
  return pageShell(`  <nav aria-label="Tilastojakso"><a href="/?period=week" ${p.kind==="week"?'aria-current="page"':""}>Viikot</a><a href="/?period=month" ${p.kind==="month"?'aria-current="page"':""}>Kuukaudet</a><a href="/?period=${p.kind}&amp;year=${p.start.slice(0,4)}">Arkisto</a></nav>
  <h2>${label(p)}</h2><nav aria-label="Ajanjakso">${previous.end > "2025-01-01" ? `<a href="${esc(reportLink(previous))}">← Edellinen</a>` : ""}${next.start<=latest.start? `<a href="${esc(reportLink(next))}">Seuraava →</a>`:"<span>Uusin jakso</span>"}</nav>
  <section class="cards"><div class="card">Ohituksia<strong>${formatNumber(total.n)}</strong></div><div class="card">Yli 30 km/h<strong>${formatPercent(total.over30,total.n)}</strong></div><div class="card">Yli 33 km/h<strong>${formatPercent(total.over33,total.n)}</strong></div><div class="card">Suurin mittaus<strong>${total.max===null?"–":formatNumber(total.max)}</strong>km/h</div></section>
  <p class="muted">${coverage(r)} ${r.daysObserved<r.daysInPeriod?"Aineisto saattaa olla puutteellinen.":""}</p>
  <section class="lines"><h2>Linjoittain</h2><div class="legend"><span><i style="background:#1c8763"></i>≤ 30</span><span><i style="background:#e8bc5c"></i>&gt;30–33</span><span><i style="background:#b33442"></i>&gt; 33 km/h</span></div>
  ${r.lines.length ? r.lines.map(l=>`<div class="line"><div class="row"><strong>Linja ${esc(l.line)}</strong><span>${formatNumber(l.n)} ohitusta</span></div>${bar(l)}<div class="row muted"><span>Yli 30: ${formatPercent(l.over30,l.n)}</span><span>Yli 33: ${formatPercent(l.over33,l.n)}</span></div></div>`).join("") : "<p>Ei tallennettuja ohituksia tällä jaksolla.</p>"}</section>
`);
}

export function renderArchive(reports: Report[], kind: PeriodKind, year: number, latestYear: number) {
  const link = (k:PeriodKind,y:number) => "/?period="+k+"&amp;year="+y;
  return pageShell(`<nav aria-label="Tilastojakso"><a href="${link("week",year)}" ${kind==="week"?'aria-current="page"':""}>Viikot</a><a href="${link("month",year)}" ${kind==="month"?'aria-current="page"':""}>Kuukaudet</a><a href="/?period=${kind}">Uusin jakso</a></nav>
  <h2>Arkisto · ${year}</h2><nav aria-label="Vuosi">${year>2025?`<a href="${link(kind,year-1)}">← ${year-1}</a>`:""}${year<latestYear?`<a href="${link(kind,year+1)}">${year+1} →</a>`:""}</nav>
  <section class="lines">${reports.length?reports.slice().reverse().map(r=>{
    const t=r.total;
    return `<div class="line"><div class="row"><strong><a href="${esc(reportLink(r.period))}">${label(r.period)}</a></strong><span>${formatNumber(t.n)} ohitusta</span></div><div class="row muted"><span>Yli 30: ${formatPercent(t.over30,t.n)}</span><span>Yli 33: ${formatPercent(t.over33,t.n)}</span></div><p class="muted">${coverage(r)}${!t.n?" Ei tallennettuja ohituksia.":""}</p></div>`;
  }).join(""):"<p>Ei päättyneitä jaksoja.</p>"}</section>`);
}

export function startStatsServer(dbPath: string, port: number, host = "127.0.0.1") {
  const cache = new Map<string,{ at: number; html: string }>();
  const server = createServer((req,res) => {
    res.setHeader("Content-Type","text/html; charset=utf-8");
    res.setHeader("X-Content-Type-Options","nosniff");
    res.setHeader("Content-Security-Policy","default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    if (req.method !== "GET") { res.writeHead(405, {Allow:"GET"}).end(); return; }
    let period: Period, latest: Period, year: number | null = null;
    const latestYear=Number(localDate(Date.now()).slice(0,4));
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/") { res.writeHead(404).end("Ei löytynyt."); return; }
      const kind = url.searchParams.get("period") ?? "week";
      if (kind !== "week" && kind !== "month") throw new Error();
      latest = latestClosed(kind);
      const rawYear = url.searchParams.get("year");
      if (rawYear!==null) {
        if(!/^\d{4}$/.test(rawYear) || url.searchParams.has("start")) throw new Error();
        year=Number(rawYear);
        if(year<2025 || year>latestYear) throw new Error();
      }
      period = periodFor(kind, url.searchParams.get("start") ?? latest.start);
      if (period.start > latest.start || period.end <= "2025-01-01") throw new Error();
    } catch { res.writeHead(400).end("Virheellinen ajanjakso."); return; }
    const key = (year===null?reportLink(period):period.kind+":"+year) + latest.start;
    const cached = cache.get(key);
    if (cached && Date.now()-cached.at < 5*60*1000) { res.end(cached.html); return; }
    try {
      const html = year===null ? renderPage(readReport(dbPath,period),latest) : renderArchive(readReports(dbPath,periodsInYear(period.kind,year)),period.kind,year,latestYear);
      cache.set(key,{at:Date.now(),html});
      if (cache.size>64) cache.delete(cache.keys().next().value!);
      res.end(html);
    } catch (error) {
      console.error("Stats read failed",error);
      res.writeHead(503).end("Tilastot eivät ole juuri nyt saatavilla.");
    }
  });
  server.on("error",error=>console.error("Stats server error",error));
  return server.listen(port,host);
}

// Feed posts require timestamp identifiers (TIDs). Reserve the last two clock IDs
// for summary posts; the existing bot uses ordinary generated TIDs.
export function reportKey(p: Period) {
  const alphabet = "234567abcdefghijklmnopqrstuvwxyz";
  let timestamp = p.to * 1000000;
  let digits = "";
  for (let i = 0; i < 11; i++) {
    digits = alphabet[timestamp % 32] + digits;
    timestamp = Math.floor(timestamp / 32);
  }
  return digits + (p.kind === "week" ? "zy" : "zz");
}

export async function summaryChart(report: Report): Promise<Buffer> {
  const lines = [...report.lines].sort((a,b)=>b.n-a.n).slice(0,12);
  const rows = [report.total,...lines];
  const canvas = new ChartJSNodeCanvas({width:1024,height:Math.max(500,180+(lines.length+1)*42),backgroundColour:"white"});
  return canvas.renderToBuffer({
    type:"bar",
    data:{
      labels:["Kaikki (" + report.total.n + ")",...lines.map(l=>"Linja "+l.line+" ("+l.n+")")],
      datasets:[
        {label:"≤ 30 km/h",data:rows.map(r=>percent(r.n-r.over30,r.n)),backgroundColor:"#1c8763"},
        {label:"30 < nopeus ≤ 33 km/h",data:rows.map(r=>percent(r.over30-r.over33,r.n)),backgroundColor:"#e8bc5c"},
        {label:"> 33 km/h",data:rows.map(r=>percent(r.over33,r.n)),backgroundColor:"#b33442"}
      ]
    },
    options:{indexAxis:"y",responsive:false,animation:false,scales:{
      x:{stacked:true,min:0,max:100,ticks:{callback:v=>v+" %",font:{size:16}}},
      y:{stacked:true,ticks:{font:{size:17}}}
    },plugins:{
      title:{display:true,text:"Puksun bussit · "+label(report.period),font:{size:22}},
      subtitle:{display:true,text:"Tallennetut ohitukset · "+coverage(report)+ (report.lines.length>12?" · 12 eniten mitattua linjaa":"")},
      legend:{position:"bottom",labels:{font:{size:16}}}
    }}
  });
}

// Use one deterministic record key per period so retries/restarts do not duplicate posts.
export async function publishReport(agent: BskyAgent, report: Report, baseUrl: string, renderChart = summaryChart) {
  if (!report.total.n) return;
  const repo = agent.session?.did;
  if (!repo) throw new Error("Bluesky session missing");
  const collection = "app.bsky.feed.post";
  const rkey = reportKey(report.period);
  try {
    await agent.api.com.atproto.repo.getRecord({repo,collection,rkey});
    return;
  } catch (error) {
    if ((error as {error?:string}).error !== "RecordNotFound") throw error;
  }
  const text = postText(report,baseUrl);
  const chart = await renderChart(report);
  const uploaded = await agent.uploadBlob(chart,{encoding:"image/png"});
  const alt = "Ohitusten nopeusjakauma linjoittain. " + [...report.lines].sort((a,b)=>b.n-a.n).slice(0,12).map(l =>
    `Linja ${l.line}: ${l.n}, yli 30 ${formatPercent(l.over30,l.n)}, yli 33 ${formatPercent(l.over33,l.n)}.`).join(" ");
  const url = baseUrl.replace(/\/$/,"") + reportLink(report.period);
  const byteStart = Buffer.byteLength(text.slice(0,text.lastIndexOf(url)));
  await agent.api.com.atproto.repo.createRecord({repo,collection,rkey, record:{
    $type: collection,text,createdAt:new Date().toISOString(),langs:["fi"],
    embed:{$type:"app.bsky.embed.images",images:[{image:uploaded.data.blob,alt}]},
    facets:[{index:{byteStart,byteEnd:byteStart+Buffer.byteLength(url)},features:[{$type:"app.bsky.richtext.facet#link",uri:url}]}]
  }});
}

// End dates are the first local dates after completed periods.
export function publishablePeriods(firstEndDate: string, now = Date.now()): Period[] {
  parseDate(firstEndDate);
  return (["week","month"] as PeriodKind[]).map(k=>latestClosed(k,now)).filter(p=>p.end>=firstEndDate);
}

export function startStatsPublisher(dbPath: string, username: string, password: string, baseUrl: string, firstEndDate: string) {
  // Validate once before scheduling anything.
  parseDate(firstEndDate);
  let running = false;
  const done = new Set<string>();
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const reports = publishablePeriods(firstEndDate)
        .filter(p=>!done.has(reportLink(p))).map(p=>readReport(dbPath,p)).filter(r=>r.total.n);
      if (!reports.length) return;
      const agent = new BskyAgent({service:"https://bsky.social"});
      await agent.login({identifier:username,password});
      for (const report of reports) {
        await publishReport(agent,report,baseUrl);
        done.add(reportLink(report.period));
      }
      while (done.size > 4) done.delete(done.values().next().value!);
    } catch (error) { console.error("Stats publisher failed",error); }
    finally { running = false; }
  };
  void tick();
  return setInterval(tick, 60*60*1000);
}
