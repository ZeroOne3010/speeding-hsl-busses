import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import Database from "better-sqlite3";
import { BskyAgent } from "@atproto/api";
import { periodFor, latestClosed, readReport, readReports, periodsInYear, publishablePeriods, backfillSnapshots, loadSnapshot, listSnapshots, exportSnapshots, reportKey, postText, publishReport, startStatsServer } from "./stats";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(),"puksun-test-"));
  const file = join(dir,"data.db");
  const period = periodFor("month","2026-11-01");
  const db = new Database(file);
  db.exec("CREATE TABLE buses(line TEXT, max_speed_kph REAL, first_observed_at INTEGER)");
  const insert = db.prepare("INSERT INTO buses VALUES(?,?,?)");
  for (const [line,speed,ts] of [
    ["52",99,period.from-1],["52",30,period.from],["52",30.1,period.from+1],
    ["61",33,period.from+86400],["61",33.1,period.from+86401],
    ["<escaped>",45,period.to-1],["52",0,period.to-1],["61",99,period.to],
    ["52",99,null]
  ]) insert.run(line,speed,ts);
  db.close();
  return {file,period,dir,cleanup:()=>rmSync(dir,{recursive:true,force:true})};
}

test("complete Helsinki week/month boundaries including DST",()=>{
  assert.equal(periodFor("week","2026-03-23").to-periodFor("week","2026-03-23").from,167*3600);
  assert.equal(periodFor("week","2026-10-19").to-periodFor("week","2026-10-19").from,169*3600);
  assert.deepEqual([periodFor("month","2026-11-01").from,periodFor("month","2026-11-01").to],[1793484000,1796076000]);
  assert.equal(latestClosed("week",Date.parse("2026-12-27T22:05:00Z")).start,"2026-12-14");
  assert.equal(latestClosed("week",Date.parse("2026-12-27T22:15:00Z")).start,"2026-12-21");
  assert.equal(latestClosed("month",Date.parse("2026-12-31T22:15:00Z")).start,"2026-12-01");
  assert.throws(()=>periodFor("month","2026-02-30"));
  assert.throws(()=>periodFor("week","2026-12-22"));
});

test("one retained passing per row; strict threshold and exclusive end; coverage",()=>{
  const {file,period,cleanup}=fixture();
  try {
    const report=readReport(file,period);
    assert.deepEqual(report.total,{n:5,over30:4,over33:2,max:45,peakSpeeds:[[30,1],[30.1,1],[33,1],[33.1,1],[45,1]]});
    assert.equal(report.daysObserved,3);
    assert.equal(report.daysInPeriod,30);
    assert.deepEqual(report.lines.find(l=>l.line==="52"),{line:"52",n:2,over30:1,over33:0,max:30.1,peakSpeeds:[[30,1],[30.1,1]]});
    assert.match(postText(report,"https://puksunbussit.example"),/https:\/\/puksunbussit.example\/\?period=month&start=2026-11-01/);
    const empty=readReport(file,periodFor("month","2026-09-01"));
    assert.equal(empty.total.max,null);
  } finally {cleanup();}
});

test("peak-speed histograms and chronological counts preserve both DST overlap hours",()=>{
  const {file,cleanup}=fixture();
  const period=periodFor("week","2026-10-19");
  try {
    const db=new Database(file);
    const insert=db.prepare("INSERT INTO buses VALUES(?,?,?)");
    const a=Date.parse("2026-10-25T00:30:00Z")/1000,b=Date.parse("2026-10-25T01:30:00Z")/1000;
    insert.run("52",31,a);insert.run("52",35,a+1);insert.run("61",35,b);
    db.close();
    const report=readReport(file,period);
    assert.deepEqual(report.total.peakSpeeds,[[31,1],[35,2]]);
    assert.deepEqual(report.timeOfDay,[{hour:3,n:3,over30:3,over33:2,max:35,peakSpeeds:[[31,1],[35,2]]}]);
    assert.deepEqual(report.hourly,[
      {start:Math.floor(a/3600)*3600,n:2,over30:2,over33:1,max:35},
      {start:Math.floor(b/3600)*3600,n:1,over30:1,over33:1,max:35}
    ]);
    assert.equal(report.daysObserved,1);
    assert.equal(report.daysInPeriod,7);
    assert.equal(report.hourly.reduce((n,h)=>n+h.n,0),report.total.n);
    assert.equal(report.timeOfDay.reduce((n,h)=>n+h.n,0),report.total.n);
  } finally {cleanup();}
});

test("historical archive includes completed periods, the New Year overlap and no current period",()=>{
  const now=Date.parse("2026-12-27T16:00:00Z");
  const weeks=periodsInYear("week",2026,now), months=periodsInYear("month",2026,now);
  assert.equal(weeks[0].start,"2025-12-29");
  assert.equal(weeks[weeks.length-1].start,"2026-12-14");
  assert.equal(months.length,11);
  assert.equal(months[0].start,"2026-01-01");
  const {file,period,cleanup}=fixture();
  try {
    const reports=readReports(file,months);
    assert.deepEqual(reports[10],readReport(file,period));
    assert.equal(reports[9].total.n,1); // The row immediately before November
    assert.equal(reports[0].total.n,0);
    const weekly=readReports(file,weeks);
    assert.equal(weekly.reduce((n,r)=>n+r.total.n,0),7); // Both edge rows counted only once
    for(const r of weekly) assert.deepEqual(r,readReport(file,r.period));
  } finally {cleanup();}
});

test("first eligible end date prevents posting historical periods on initial enablement",()=>{
  const first="2026-12-28";
  assert.deepEqual(publishablePeriods(first,Date.parse("2026-12-27T16:00:00Z")),[]);
  assert.deepEqual(publishablePeriods(first,Date.parse("2026-12-27T22:15:00Z")).map(p=>[p.kind,p.end]),[["week","2026-12-28"]]);
  assert.deepEqual(publishablePeriods(first,Date.parse("2026-12-31T22:15:00Z")).map(p=>[p.kind,p.end]),[["week","2026-12-28"],["month","2027-01-01"]]);
  assert.throws(()=>publishablePeriods("2026-02-30"));
});

test("stable valid TID per period, including week/month ending at same midnight",()=>{
  const w=periodFor("week","2026-05-25"), m=periodFor("month","2026-05-01");
  assert.equal(w.to,m.to);
  assert.match(reportKey(w),/^[234567][234567abcdefghijklmnopqrstuvwxyz]{12}$/);
  assert.notEqual(reportKey(w),reportKey(m));
  assert.equal(reportKey(w),reportKey(periodFor("week","2026-05-25")));
});

test("publishing never duplicates a report on a fresh client and does not post empty periods",async()=>{
  const {file,period,dir,cleanup}=fixture();
  try {
    const cache=join(dir,"cache");
    backfillSnapshots(file,cache,Date.parse("2026-12-27T16:00:00Z"));
    const report=loadSnapshot(file,"month",period.start,cache)!, records=new Map<string,any>();
    let uploads=0;
    const mock=()=>({session:{did:"did:plc:test"},api:{com:{atproto:{repo:{
      getRecord:async({rkey}:{rkey:string})=>{if(!records.has(rkey))throw {error:"RecordNotFound"};return records.get(rkey)},
      createRecord:async({rkey,record}:{rkey:string;record:any})=>{assert.ok(!records.has(rkey));records.set(rkey,record);}
    }}}},uploadBlob:async()=>{uploads++;return {data:{blob:{}}}}}) as unknown as BskyAgent;
    const chart=async()=>Buffer.from("fake test chart");
    await publishReport(mock(),report,"https://puksunbussit.example",chart);
    await publishReport(mock(),report,"https://puksunbussit.example",chart);
    await publishReport(mock(),readReport(file,periodFor("month","2026-09-01")),"https://puksunbussit.example",chart);
    assert.equal(records.size,1); assert.equal(uploads,1);
    const rec=records.get(reportKey(period));
    const {byteStart,byteEnd}=rec.facets[0].index;
    assert.equal(Buffer.from(rec.text).subarray(byteStart,byteEnd).toString(), rec.facets[0].features[0].uri);
    assert.equal(rec.embed.$type,"app.bsky.embed.images");
  } finally {cleanup();}
});

test("frozen snapshots never change after raw observations change; backfill is idempotent and extends",()=>{
  const {file,period,dir,cleanup}=fixture();
  const cache=join(dir,"cache"), now=Date.parse("2026-12-27T16:00:00Z");
  try {
    assert.ok(backfillSnapshots(file,cache,now).generated>0);
    const original=loadSnapshot(file,"month",period.start,cache)!;
    assert.equal(original.total.n,5);
    assert.equal(original.schemaVersion,2);
    assert.equal(original.generatedAt,new Date(now).toISOString());
    const db=new Database(file);
    db.prepare("INSERT INTO buses VALUES(?,?,?)").run("52",55,period.from+10);
    db.prepare("INSERT INTO buses VALUES(?,?,?)").run("52",40,periodFor("month","2026-12-01").from+20);
    db.close();
    assert.equal(readReport(file,period).total.n,6);
    assert.equal(backfillSnapshots(file,cache,now).generated,0);
    assert.deepEqual(loadSnapshot(file,"month",period.start,cache),original);
    assert.equal(loadSnapshot(file,"month","2026-12-01",cache),null);
    const january=Date.parse("2027-01-01T10:00:00Z");
    assert.ok(backfillSnapshots(file,cache,january).generated>0);
    assert.equal(loadSnapshot(file,"month","2026-12-01",cache)!.total.n,2);
    assert.deepEqual(loadSnapshot(file,"month",period.start,cache),original);
  } finally {cleanup();}
});

test("exported JSON is preferred without opening SQLite, including after a raw DB change",()=>{
  const {file,period,dir,cleanup}=fixture(), cache=join(dir,"cache");
  try {
    backfillSnapshots(file,cache,Date.parse("2026-12-27T16:00:00Z"));
    const snapshot=loadSnapshot(file,"month",period.start,cache)!;
    const count=exportSnapshots(file,cache,cache);
    assert.ok(count>0);
    assert.deepEqual(JSON.parse(readFileSync(join(cache,"month",period.start+".json"),"utf8")),snapshot);
    const broken=join(dir,"not-a-database");
    writeFileSync(broken,"not SQLite");
    assert.deepEqual(loadSnapshot(broken,"month",period.start,cache),snapshot);
    assert.deepEqual(loadSnapshot(join(dir,"nonexistent"),"month",period.start,cache),snapshot);
    assert.equal(listSnapshots(join(dir,"nonexistent"),cache).length,count);
    assert.equal(backfillSnapshots(file,cache,Date.parse("2026-12-27T16:00:00Z")).generated,0);
    assert.equal(exportSnapshots(file,cache,cache),count);
  } finally {cleanup();}
});

test("HTTP serves frozen JSON plus static client, and never generates on a request",async()=>{
  const {file,period,dir,cleanup}=fixture(),cache=join(dir,"cache");
  const server=startStatsServer(file,0,"127.0.0.1",cache);
  try {
    await once(server,"listening");
    const addr=server.address(); assert.ok(addr && typeof addr==="object");
    const base="http://127.0.0.1:"+addr.port;
    const jsonUrl=base+"/data/month/2026-11-01.json";
    assert.equal((await fetch(jsonUrl)).status,404);
    assert.equal(listSnapshots(file,cache).length,0);
    const response=await fetch(base+"/?period=month&start=2026-11-01");
    assert.equal(response.status,200);
    const page=await response.text();
    assert.match(page,/stats.js/);
    const js=await fetch(base+"/stats.js"); assert.equal(js.status,200);
    assert.match(await js.text(),/renderArchive/);
    assert.equal((await fetch(base+"/stats.css")).status,200);
    backfillSnapshots(file,cache,Date.parse("2026-12-27T16:00:00Z"));
    const snapshotResponse=await fetch(jsonUrl);
    assert.equal(snapshotResponse.status,200);
    assert.match(snapshotResponse.headers.get("cache-control")??"",/immutable/);
    const snapshot=await snapshotResponse.json() as any;
    assert.equal(snapshot.total.n,5);
    assert.equal(snapshot.lines.find((l:any)=>l.line==="<escaped>").n,1);
    const index=await (await fetch(base+"/data/index.json")).json() as any[];
    const monthly=index.find(r=>r.url==="/data/month/2026-11-01.json");
    assert.equal(monthly?.total.n,5);
    assert.equal(monthly?.total.peakSpeeds,undefined);
    assert.equal(snapshot.hourly.reduce((n:number,h:any)=>n+h.n,0),5);
    assert.equal((await fetch(base+"/data/month/2026-02-30.json")).status,400);
    assert.equal((await fetch(base+"/data/month/2099-01-01.json")).status,404);
    assert.equal((await fetch(jsonUrl,{method:"POST"})).status,405);
    assert.equal((await fetch(base+"/database")).status,404);
    exportSnapshots(file,cache,cache);
    rmSync(file);
    assert.deepEqual(await (await fetch(jsonUrl)).json(),snapshot);
    assert.equal((await fetch(base+"/data/index.json")).status,200);
    assert.equal(existsSync(file),false);
  } finally {server.close(); cleanup();}
});
