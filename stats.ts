import Database from "better-sqlite3";
import { createServer } from "http";
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { BskyAgent } from "@atproto/api";
import { ChartJSNodeCanvas } from "chartjs-node-canvas";

export type PeriodKind = "week" | "month";
type Period = { kind: PeriodKind; start: string; end: string; from: number; to: number };
type Count = { n: number; over30: number; over33: number; max: number | null };
// Sparse histogram of stored peak speeds: [km/h, passing count].
export type Histogram = [number,number][];
type Distribution = Count & { peakSpeeds: Histogram };
type LineCount = Distribution & { line: string };
type HourOfDay = Distribution & { hour: number };
// Unix seconds at the start of the actual hour; repeated DST hours stay distinct.
type HourBucket = Count & { start: number };
export type Report = {
  period: Period;
  total: Distribution;
  lines: LineCount[];
  timeOfDay: HourOfDay[];
  hourly: HourBucket[];
  daysObserved: number;
  daysInPeriod: number;
};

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
type DistributionAccumulator = Count & { histogram: Map<number,number> };
const emptyDistribution = (): DistributionAccumulator => ({...emptyCount(),histogram:new Map()});
const finishDistribution = ({histogram,...count}:DistributionAccumulator): Distribution => ({
  ...count, peakSpeeds:[...histogram.entries()].sort((a,b)=>a[0]-b[0])
});
const add = (count: Count, speed: number) => {
  count.n++;
  if (speed > 30) count.over30++;
  if (speed > 33) count.over33++;
  count.max = Math.max(count.max ?? 0, speed);
};
const addDistribution = (count:DistributionAccumulator,speed:number) => {
  add(count,speed);
  count.histogram.set(speed,(count.histogram.get(speed)??0)+1);
};
const hourFormat = new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Helsinki",hour:"2-digit",hourCycle:"h23"});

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
    return {period,total:emptyDistribution(),byLine:new Map<string,DistributionAccumulator>(),
      byHour:new Map<number,DistributionAccumulator>(),hourly:new Map<number,Count>(),days,seen:new Set<number>()};
  });
  const locate = (length: number, predicate:(index:number)=>boolean) => {
    let lo=0, hi=length;
    while(lo<hi) { const mid=Math.floor((lo+hi)/2); if(predicate(mid)) hi=mid; else lo=mid+1; }
    return lo;
  };
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    const rows = db.prepare("SELECT line, max_speed_kph AS speed, first_observed_at AS timestamp FROM buses WHERE first_observed_at >= ? AND first_observed_at < ? AND max_speed_kph > 0").iterate(periods[0].from, periods[periods.length-1].to) as Iterable<{line:string;speed:number;timestamp:number}>;
    const localHours=new Map<number,number>();
    for (const row of rows) {
      const current = accum[locate(accum.length,i=>row.timestamp<accum[i].period.to)];
      if(!current || row.timestamp<current.period.from) continue;
      const dayIndex=locate(current.days.length,i=>row.timestamp<current.days[i])-1;
      current.seen.add(dayIndex);
      addDistribution(current.total,row.speed);
      if(!current.byLine.has(row.line)) current.byLine.set(row.line,emptyDistribution());
      addDistribution(current.byLine.get(row.line)!,row.speed);

      // Use the passing's first observed time, consistently with calendar assignment.
      const hourStart=Math.floor(row.timestamp/3600)*3600;
      if(!localHours.has(hourStart)) localHours.set(hourStart,Number(hourFormat.format(hourStart*1000)));
      const localHour=localHours.get(hourStart)!;
      if(!current.byHour.has(localHour)) current.byHour.set(localHour,emptyDistribution());
      addDistribution(current.byHour.get(localHour)!,row.speed);
      if(!current.hourly.has(hourStart)) current.hourly.set(hourStart,emptyCount());
      add(current.hourly.get(hourStart)!,row.speed);
    }
    return accum.map(a=>({period:a.period,total:finishDistribution(a.total),
      lines:[...a.byLine.entries()].map(([line,d])=>({line,...finishDistribution(d)})).sort((x,y)=>x.line.localeCompare(y.line,"fi",{numeric:true})),
      timeOfDay:[...a.byHour.entries()].map(([hour,d])=>({hour,...finishDistribution(d)})).sort((x,y)=>x.hour-y.hour),
      hourly:[...a.hourly.entries()].map(([start,c])=>({start,...c})).sort((x,y)=>x.start-y.start),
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

export type Snapshot = Report & { schemaVersion: 2; generatedAt: string };
const defaultCacheDir = () => join(process.cwd(),"stats-cache");
const snapshotPath = (cacheDir:string,kind:PeriodKind,start:string) => join(cacheDir,kind,start+".json");
const dataPath = (p:Period) => "/data/"+p.kind+"/"+p.start+".json";
const key = (kind:PeriodKind,start:string) => kind+":"+start;
const snapshotSchema = `CREATE TABLE IF NOT EXISTS stats_snapshots (
  kind TEXT NOT NULL CHECK(kind IN ('week','month')),
  start_date TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY(kind,start_date)
)`;

function parseSnapshot(json:string,kind:PeriodKind,start:string): Snapshot {
  const snapshot=JSON.parse(json) as Snapshot;
  const period=periodFor(kind,start);
  if (snapshot.schemaVersion!==2 || snapshot.period.kind!==kind || snapshot.period.start!==start ||
      snapshot.period.end!==period.end || !Array.isArray(snapshot.lines) || !Array.isArray(snapshot.timeOfDay) || !Array.isArray(snapshot.hourly) || !snapshot.total ||
      typeof snapshot.generatedAt!=="string") throw new Error("Invalid statistics snapshot");
  return snapshot;
}

function readCachedSnapshot(cacheDir:string,kind:PeriodKind,start:string): Snapshot | null {
  const file=snapshotPath(cacheDir,kind,start);
  if (!existsSync(file)) return null;
  return parseSnapshot(readFileSync(file,"utf8"),kind,start);
}

/** A repository JSON file takes precedence; no SQLite connection is made on a hit. */
export function loadSnapshot(dbPath:string,kind:PeriodKind,start:string,cacheDir=defaultCacheDir()): Snapshot | null {
  periodFor(kind,start);
  const cached=readCachedSnapshot(cacheDir,kind,start);
  if(cached) return cached;
  if(!existsSync(dbPath)) return null;
  const db=new Database(dbPath,{readonly:true,fileMustExist:true,timeout:1000});
  try {
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stats_snapshots'").get()) return null;
    const row=db.prepare("SELECT json FROM stats_snapshots WHERE kind=? AND start_date=?").get(kind,start) as {json:string}|undefined;
    return row?parseSnapshot(row.json,kind,start):null;
  } finally {db.close();}
}

function fileSnapshots(cacheDir:string): Snapshot[] {
  const snapshots:Snapshot[]=[];
  for(const kind of ["week","month"] as PeriodKind[]) {
    const dir=join(cacheDir,kind);
    if(!existsSync(dir)) continue;
    for(const name of readdirSync(dir)) {
      if(!/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) continue;
      const snapshot=readCachedSnapshot(cacheDir,kind,name.slice(0,-5));
      if(snapshot) snapshots.push(snapshot);
    }
  }
  return snapshots;
}

export function listSnapshots(dbPath:string,cacheDir=defaultCacheDir()): Snapshot[] {
  const snapshots=new Map(fileSnapshots(cacheDir).map(s=>[key(s.period.kind,s.period.start),s]));
  if(existsSync(dbPath)) {
    const db=new Database(dbPath,{readonly:true,fileMustExist:true,timeout:1000});
    try {
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stats_snapshots'").get()) {
        const rows=db.prepare("SELECT kind,start_date,json FROM stats_snapshots").iterate() as Iterable<{kind:PeriodKind;start_date:string;json:string}>;
        for(const row of rows) {
          const id=key(row.kind,row.start_date);
          if(!snapshots.has(id)) snapshots.set(id,parseSnapshot(row.json,row.kind,row.start_date));
        }
      }
    } finally {db.close();}
  }
  return [...snapshots.values()].sort((a,b)=>a.period.start.localeCompare(b.period.start)||a.period.kind.localeCompare(b.period.kind));
}

/** Materialize only missing completed periods; INSERT OR IGNORE never rewrites a snapshot. */
export function backfillSnapshots(dbPath:string,cacheDir=defaultCacheDir(),now=Date.now()): {ready:boolean;generated:number} {
  if(!existsSync(dbPath)) return {ready:false,generated:0};
  const db=new Database(dbPath,{fileMustExist:true,timeout:1000});
  try {
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='buses'").get()) return {ready:false,generated:0};
    const first=(db.prepare("SELECT MIN(first_observed_at) AS first FROM buses WHERE max_speed_kph>0").get() as {first:number|null}).first;
    if(first===null) return {ready:false,generated:0};
    db.exec(snapshotSchema);
    const available=new Set(listSnapshots(dbPath,cacheDir).map(s=>key(s.period.kind,s.period.start)));
    const fromDate=localDate(first*1000), firstYear=Number(fromDate.slice(0,4)), lastYear=Number(localDate(now).slice(0,4));
    let generated=0;
    for(const kind of ["week","month"] as PeriodKind[]) {
      const missing=new Map<string,Period>();
      for(let year=firstYear;year<=lastYear;year++) {
        for(const p of periodsInYear(kind,year,now)) {
          if(p.end<=fromDate || available.has(key(kind,p.start))) continue;
          missing.set(p.start,p);
        }
      }
      const periods=[...missing.values()].sort((a,b)=>a.start.localeCompare(b.start));
      if(!periods.length) continue;
      const reports=readReports(dbPath,periods);
      const insert=db.prepare("INSERT OR IGNORE INTO stats_snapshots(kind,start_date,json) VALUES(?,?,?)");
      db.transaction(()=>{
        for(const report of reports) {
          const snapshot:Snapshot={schemaVersion:2,generatedAt:new Date(now).toISOString(),...report};
          generated+=insert.run(kind,report.period.start,JSON.stringify(snapshot)).changes;
        }
      })();
    }
    return {ready:true,generated};
  } finally {db.close();}
}

export function startSnapshotJob(dbPath:string,cacheDir=defaultCacheDir()) {
  let last="";
  const tick=()=>{
    try {
      const stamp=latestClosed("week").start+":"+latestClosed("month").start;
      if(last===stamp) return;
      const result=backfillSnapshots(dbPath,cacheDir);
      if(result.ready) last=stamp;
      if(result.generated) console.log("Created "+result.generated+" statistics snapshots");
    } catch(error) {console.error("Statistics snapshot generation failed",error);}
  };
  tick();
  return setInterval(tick,15*60*1000);
}

/** Copy frozen snapshots without generating or publishing reports. */
export function exportSnapshots(dbPath:string,destination:string,cacheDir=defaultCacheDir()) {
  const snapshots=listSnapshots(dbPath,cacheDir);
  for(const s of snapshots) {
    const dir=join(destination,s.period.kind);
    mkdirSync(dir,{recursive:true});
    const file=snapshotPath(destination,s.period.kind,s.period.start);
    // Never silently replace a checked-in snapshot.
    if(existsSync(file)) {
      const existing=parseSnapshot(readFileSync(file,"utf8"),s.period.kind,s.period.start);
      if(JSON.stringify(existing)!==JSON.stringify(s)) throw new Error("Conflicting snapshot: "+file);
    } else writeFileSync(file,JSON.stringify(s)+"\n",{flag:"wx"});
  }
  return snapshots.length;
}

export function startStatsServer(dbPath:string,port:number,host="127.0.0.1",cacheDir=defaultCacheDir(),siteDir=join(process.cwd(),"stats-site")) {
  const siteFiles:Record<string,{path:string;type:string}>={
    "/":{path:"index.html",type:"text/html; charset=utf-8"},
    "/stats.js":{path:"stats.js",type:"text/javascript; charset=utf-8"},
    "/stats.css":{path:"stats.css",type:"text/css; charset=utf-8"}
  };
  const server=createServer((req,res)=>{
    res.setHeader("X-Content-Type-Options","nosniff");
    res.setHeader("Content-Security-Policy","default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    if(req.method!=="GET") {res.writeHead(405,{Allow:"GET"}).end();return;}
    try {
      const url=new URL(req.url??"/","http://localhost");
      const file=siteFiles[url.pathname];
      if(file) {res.setHeader("Content-Type",file.type);res.end(readFileSync(join(siteDir,file.path)));return;}
      if(url.pathname==="/data/index.json") {
        res.setHeader("Content-Type","application/json; charset=utf-8");
        // Archive metadata only; the full, frozen report is fetched separately.
        const index=listSnapshots(dbPath,cacheDir).map(({period,total,daysObserved,daysInPeriod})=>{
          const {peakSpeeds,...counts}=total;
          return {period,total:counts,daysObserved,daysInPeriod,url:dataPath(period)};
        });
        res.setHeader("Cache-Control","public, max-age=300");
        res.end(JSON.stringify(index));return;
      }
      const match=url.pathname.match(/^\/data\/(week|month)\/(\d{4}-\d{2}-\d{2})\.json$/);
      if(match) {
        const kind=match[1] as PeriodKind,start=match[2];
        try {periodFor(kind,start);} catch {res.writeHead(400).end("Virheellinen ajanjakso.");return;}
        const snapshot=loadSnapshot(dbPath,kind,start,cacheDir);
        if(!snapshot) {res.writeHead(404).end("Ei löytynyt.");return;}
        res.setHeader("Content-Type","application/json; charset=utf-8");
        res.setHeader("Cache-Control","public, max-age=31536000, immutable");
        res.end(JSON.stringify(snapshot));return;
      }
      res.writeHead(404).end("Ei löytynyt.");
    } catch(error) {
      console.error("Statistics request failed",error);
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
        .filter(p=>!done.has(reportLink(p))).map(p=>loadSnapshot(dbPath,p.kind,p.start)).filter((r):r is Snapshot=>!!r&&r.total.n>0);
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
