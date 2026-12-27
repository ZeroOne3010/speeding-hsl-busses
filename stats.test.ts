import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import Database from "better-sqlite3";
import { BskyAgent } from "@atproto/api";
import { periodFor, latestClosed, readReport, readReports, periodsInYear, publishablePeriods, renderPage, reportKey, postText, publishReport, startStatsServer } from "./stats";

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
  return {file,period,cleanup:()=>rmSync(dir,{recursive:true,force:true})};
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
    assert.deepEqual(report.total,{n:5,over30:4,over33:2,max:45});
    assert.equal(report.daysObserved,3);
    assert.equal(report.daysInPeriod,30);
    assert.deepEqual(report.lines.find(l=>l.line==="52"),{line:"52",n:2,over30:1,over33:0,max:30.1});
    const page=renderPage(report,period);
    assert.match(page,/&lt;escaped&gt;/);
    assert.doesNotMatch(page,/<escaped>/);
    assert.match(page,/3\/30 päivältä/);
    assert.match(page,/80 %/);
    assert.match(page,/40 %/);
    assert.match(postText(report,"https://puksunbussit.example"),/https:\/\/puksunbussit.example\/\?period=month&start=2026-11-01/);
    const empty=readReport(file,periodFor("month","2026-09-01"));
    assert.equal(empty.total.max,null);
    assert.match(renderPage(empty,period),/Ei tallennettuja ohituksia/);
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
  const {file,period,cleanup}=fixture();
  try {
    const report=readReport(file,period), records=new Map<string,any>();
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

test("actual HTTP site shows chosen month, navigates, refuses future and invalid dates, never writes",async()=>{
  const {file,cleanup}=fixture();
  const server=startStatsServer(file,0);
  try {
    await once(server,"listening");
    const addr=server.address(); assert.ok(addr && typeof addr==="object");
    const base="http://127.0.0.1:"+addr.port;
    const response=await fetch(base+"/?period=month&start=2026-11-01");
    assert.equal(response.status,200);
    const page=await response.text();
    assert.match(page,/Linja 52/); assert.match(page,/80 %/);
    assert.match(page,/period=month&amp;start=2026-10-01/);
    assert.match(page,/period=month&amp;year=2026/);
    const archive=await fetch(base+"/?period=month&year=2026");
    assert.equal(archive.status,200);
    const archivePage=await archive.text();
    assert.match(archivePage,/Arkisto · 2026/);
    assert.match(archivePage,/period=month&amp;start=2026-11-01/);
    assert.match(archivePage,/period=month&amp;start=2026-01-01/);
    assert.match(archivePage,/80 %/);
    assert.equal((await fetch(base+"/?period=month&year=2099")).status,400);
    assert.equal((await fetch(base+"/?period=month&year=2026&start=2026-11-01")).status,400);
    assert.equal((await fetch(base+"/?period=month&start=2099-01-01")).status,400);
    assert.equal((await fetch(base+"/?period=month&start=2026-02-30")).status,400);
    assert.equal((await fetch(base+"/?period=month&start=2026-11-01",{method:"POST"})).status,405);
    assert.equal((await fetch(base+"/database")).status,404);
  } finally {server.close(); cleanup();}
});
