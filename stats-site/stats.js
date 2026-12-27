"use strict";
const query = new URLSearchParams(location.search);
const kind = query.get("period") === "month" ? "month" : "week";
const reportNode = document.getElementById("report");
const modes = document.getElementById("modes");
const date = value => new Date(value + "T00:00:00Z");
const iso = value => value.toISOString().slice(0,10);
function shift(start, n, unit = kind) {
  const d = date(start);
  if (unit === "month") d.setUTCMonth(d.getUTCMonth()+n);
  else d.setUTCDate(d.getUTCDate()+n*7);
  return iso(d);
}
const fmtDate = value => date(value).toLocaleDateString("fi-FI",{timeZone:"UTC"});
const lastDay = end => { const d = date(end); d.setUTCDate(d.getUTCDate()-1); return iso(d); };
const label = p => fmtDate(p.start)+"–"+fmtDate(lastDay(p.end));
const num = n => n.toLocaleString("fi-FI",{maximumFractionDigits:1});
const ratio = (n,total) => total ? 100*n/total : 0;
const pct = (n,total) => total ? num(ratio(n,total))+" %" : "–";
const href = (period,start) => "/?period="+period+(start?"&start="+start:"");
const archiveHref = (period,year) => "/?period="+period+"&year="+year;
const jsonHref = (period,start) => "/data/"+period+"/"+start+".json";
const coverage = r => "Mittauksia "+r.daysObserved+"/"+r.daysInPeriod+" päivältä.";
const currentYear = Number(new Intl.DateTimeFormat("en",{timeZone:"Europe/Helsinki",year:"numeric"}).format(Date.now()));
const dateParts = new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Helsinki",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(Date.now()-900000);
const currentDay = ["year","month","day"].map(type=>dateParts.find(part=>part.type===type).value).join("-");
function el(tag, text, cls) {
  const node=document.createElement(tag);
  if(text!==undefined) node.textContent=text;
  if(cls) node.className=cls;
  return node;
}
function link(text,url,current=false) {
  const a=el("a",text); a.href=url;
  if(current) a.setAttribute("aria-current","page");
  return a;
}
function setModes(year,archive) {
  modes.replaceChildren(
    link("Viikot",archive?archiveHref("week",year):href("week"),kind==="week"),
    link("Kuukaudet",archive?archiveHref("month",year):href("month"),kind==="month"),
    archive?link("Uusin jakso",href(kind)):link("Arkisto",archiveHref(kind,year))
  );
}
function row(title, detail) {
  const r=el("div",undefined,"row");
  r.append(title,el("span",detail)); return r;
}
function thresholds(c) {
  const r=row(el("span","Yli 30: "+pct(c.over30,c.n)),"Yli 33: "+pct(c.over33,c.n));
  r.classList.add("muted"); return r;
}
function bar(c) {
  const r=el("div",undefined,"bar"); r.setAttribute("aria-hidden","true");
  for(const [count,cls] of [[c.n-c.over30,"ok"],[c.over30-c.over33,"mild"],[c.over33,"fast"]]) {
    const part=el("i",undefined,cls); part.style.width=ratio(count,c.n)+"%"; r.append(part);
  }
  return r;
}
function renderReport(r) {
  const p=r.period,t=r.total;
  setModes(Number(p.start.slice(0,4)),false);
  const nav=el("nav"); nav.setAttribute("aria-label","Ajanjakso");
  nav.append(link("← Edellinen",href(kind,shift(p.start,-1))),link("Uusin jakso",href(kind)));
  if(shift(p.end,1)<=currentDay) nav.append(link("Seuraava →",href(kind,p.end)));
  const download=link("Lataa JSON",jsonHref(p.kind,p.start)); download.download=p.kind+"-"+p.start+".json"; nav.append(download);
  const cards=el("section",undefined,"cards");
  for(const [title,value] of [["Ohituksia",num(t.n)],["Yli 30 km/h",pct(t.over30,t.n)],["Yli 33 km/h",pct(t.over33,t.n)],["Suurin mittaus",t.max===null?"–":num(t.max)+" km/h"]]) {
    const c=el("div",title,"card"); c.append(el("strong",value)); cards.append(c);
  }
  const lines=el("section",undefined,"lines"); lines.append(el("h2","Linjoittain"));
  const legend=el("div",undefined,"legend");
  for(const [text,cls] of [["≤ 30","ok"],[">30–33","mild"],["> 33 km/h","fast"]]) {
    const item=el("span");item.append(el("i",undefined,cls),document.createTextNode(text));legend.append(item);
  }
  lines.append(legend);
  for(const line of r.lines) {
    const item=el("div",undefined,"line");
    item.append(row(el("strong","Linja "+line.line),num(line.n)+" ohitusta"),bar(line),thresholds(line));lines.append(item);
  }
  if(!r.lines.length) lines.append(el("p","Ei tallennettuja ohituksia tällä jaksolla."));
  reportNode.replaceChildren(el("h2",label(p)),nav,cards,el("p",coverage(r)+(r.daysObserved<r.daysInPeriod?" Aineisto saattaa olla puutteellinen.":""),"muted"),lines,el("p","Tilastot laadittu "+new Date(r.generatedAt).toLocaleString("fi-FI",{timeZone:"Europe/Helsinki"}),"muted"));
}
function renderArchive(index,year) {
  setModes(year,true);
  const nav=el("nav");nav.setAttribute("aria-label","Vuosi");
  const years=index.flatMap(r=>[Number(r.period.start.slice(0,4)),Number(lastDay(r.period.end).slice(0,4))]);
  if(year>Math.min(...years,year)) nav.append(link("← "+(year-1),archiveHref(kind,year-1)));
  if(year<Math.max(...years,currentYear)) nav.append(link((year+1)+" →",archiveHref(kind,year+1)));
  const section=el("section",undefined,"lines");
  const reports=index.filter(r=>r.period.kind===kind && r.period.start< (year+1)+"-01-01" && r.period.end>year+"-01-01").sort((a,b)=>b.period.start.localeCompare(a.period.start));
  for(const r of reports) {
    const item=el("div",undefined,"line"), title=el("strong");
    title.append(link(label(r.period),href(kind,r.period.start)));
    item.append(row(title,num(r.total.n)+" ohitusta"),thresholds(r.total),el("p",coverage(r),"muted"));section.append(item);
  }
  if(!reports.length) section.append(el("p","Ei tallennettuja tilastoja."));
  reportNode.replaceChildren(el("h2","Arkisto · "+year),nav,section);
}
async function json(url) {
  const response=await fetch(url);
  if(!response.ok) throw new Error(String(response.status));
  return response.json();
}
async function start() {
  const year=query.get("year"), requested=query.get("start");
  if(requested && /^\d{4}-\d{2}-\d{2}$/.test(requested) && !year) {
    // Direct links only fetch the one frozen report, not the database index.
    renderReport(await json(jsonHref(kind,requested)));
    return;
  }
  const index=await json("/data/index.json");
  if(year && /^\d{4}$/.test(year)) {renderArchive(index,Number(year));return;}
  const latest=index.filter(r=>r.period.kind===kind).sort((a,b)=>b.period.start.localeCompare(a.period.start))[0];
  if(latest) renderReport(await json(latest.url));
  else {setModes(currentYear,false);reportNode.replaceChildren(el("p","Ei tallennettuja tilastoja."));}
}
setModes(currentYear,false);
start().catch(e=>{reportNode.replaceChildren(el("p",e.message==="404"?"Tilastoa ei ole tallennettu.":"Tilastot eivät ole juuri nyt saatavilla."),link("Selaa arkistoa",archiveHref(kind,currentYear)));});
