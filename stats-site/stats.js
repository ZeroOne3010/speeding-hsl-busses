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
// Exact percentiles from the stored sparse histogram, without expanding it.
function quantile(hist,p) {
  const count=hist.reduce((n,pair)=>n+pair[1],0);
  if(!count) return null;
  const rank=(count-1)*p, lo=Math.floor(rank), hi=Math.ceil(rank);
  function at(i) {
    for(const [speed,n] of hist) {if(i<n)return speed;i-=n;}
    return hist[hist.length-1][0];
  }
  return at(lo)+(at(hi)-at(lo))*(rank-lo);
}
function rangeScale(report) {
  return Math.max(40,Math.ceil((report.total.max??40)/10)*10);
}
function speedLegend() {
  const legend=el("div",undefined,"legend");
  for(const [text,cls] of [["≤ 30","ok"],[">30–33","mild"],["> 33 km/h","fast"]]) {
    const item=el("span");item.append(el("i",undefined,cls),document.createTextNode(text));legend.append(item);
  }
  return legend;
}
function rangeChart(hist,scale) {
  const box=el("div",undefined,"speed-range");
  if(!hist.length) {box.append(el("span","Ei mittauksia","muted"));return box;}
  const low=hist[0][0],high=hist[hist.length-1][0],q1=quantile(hist,.25),median=quantile(hist,.5),q3=quantile(hist,.75);
  const title="Min "+num(low)+" · Q1 "+num(q1)+" · Mediaani "+num(median)+" · Q3 "+num(q3)+" · Max "+num(high)+" km/h";
  const track=el("div",undefined,"speed-track");track.setAttribute("role","img");track.setAttribute("aria-label",title);track.title=title;
  function segment(cls,start,width) {
    const part=el("i",undefined,cls);part.style.left=100*start/scale+"%";part.style.width=100*width/scale+"%";track.append(part);
  }
  segment("speed-limit",30,0);
  segment("speed-whisker",low,high-low);
  segment("speed-box",q1,q3-q1);
  segment("speed-median",median,0);
  box.append(track,el("span","Mediaani "+num(median)+" km/h · keskimmäiset 50 %: "+num(q1)+"–"+num(q3),"muted"));
  return box;
}
function rangeLegend(scale) {
  const group=el("div",undefined,"range-legend");
  group.append(el("p","Laatikko = keskimmäiset 50 %, viivat = pienin ja suurin arvo, tumma merkki = mediaani, katkoviiva = 30 km/h.","muted"));
  const axis=el("div",undefined,"row muted");
  axis.append(el("span","0 km/h"),el("span","Asteikko 0–"+scale+" km/h")); group.append(axis);return group;
}
function renderTimeOfDay(r,scale) {
  const section=el("section",undefined,"lines");
  section.append(el("h2","Kellonaika"),el("p","Ohitusten suurimmat nopeudet ohituksen alkamisajan mukaan (Suomen aika).","muted"),rangeLegend(scale),speedLegend());
  const hours=new Map(r.timeOfDay.map(h=>[h.hour,h]));
  for(let hour=0;hour<24;hour++) {
    const data=hours.get(hour),item=el("div",undefined,"line hour-line");
    item.append(row(el("strong",String(hour).padStart(2,"0")+":00"),num(data?.n??0)+" ohitusta"),rangeChart(data?.peakSpeeds??[],scale));
    if(data) item.append(bar(data),thresholds(data));
    section.append(item);
  }
  return section;
}
const localDateFormat=new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Helsinki",year:"numeric",month:"2-digit",day:"2-digit"});
const localHourFormat=new Intl.DateTimeFormat("fi-FI",{timeZone:"Europe/Helsinki",hour:"2-digit",minute:"2-digit",timeZoneName:"shortOffset",hourCycle:"h23"});
function localDay(ms) {
  const parts=localDateFormat.formatToParts(ms);
  return ["year","month","day"].map(type=>parts.find(p=>p.type===type).value).join("-");
}
const svgNS="http://www.w3.org/2000/svg";
function svg(name,attrs) {
  const node=document.createElementNS(svgNS,name);
  for(const [key,value] of Object.entries(attrs)) node.setAttribute(key,String(value));
  return node;
}
function renderChronology(r) {
  const section=el("section",undefined,"lines");
  section.append(el("h2","Ohitukset tunneittain"),el("p","Tallennetut ohitukset aikajärjestyksessä. Tyhjä tunti tarkoittaa, ettei ohituksia tallennettu.","muted"));
  const p=r.period,totalHours=(p.to-p.from)/3600,peak=Math.max(1,...r.hourly.map(h=>h.n));
  const width=1000,height=200,pad=30,chartWidth=width-2*pad,chartHeight=height-2*pad;
  const graph=svg("svg",{viewBox:"0 0 "+width+" "+height,role:"img","aria-label":"Tallennetut ohitukset tunneittain, enintään "+peak+" ohitusta tunnissa",class:"chronology"});
  graph.append(svg("line",{x1:pad,y1:pad,x2:width-pad,y2:pad,stroke:"#c6d5db"}),svg("line",{x1:pad,y1:height-pad,x2:width-pad,y2:height-pad,stroke:"#c6d5db"}));
  const top=svg("text",{x:pad,y:pad-5,fill:"#506873","font-size":18});top.textContent=String(peak);graph.append(top);
  const first=svg("text",{x:pad,y:height-4,fill:"#506873","font-size":20});first.textContent=fmtDate(p.start);graph.append(first);
  const last=svg("text",{x:width-pad,y:height-4,fill:"#506873","font-size":20,"text-anchor":"end"});last.textContent=fmtDate(lastDay(p.end));graph.append(last);
  for(const bucket of r.hourly) {
    const x=pad+chartWidth*(bucket.start-p.from)/3600/totalHours;
    const w=chartWidth/totalHours;
    const group=svg("g",{}),title=svg("title",{});title.textContent=fmtDate(localDay(bucket.start*1000))+" "+localHourFormat.format(bucket.start*1000)+": "+bucket.n+" ohitusta, yli 30: "+bucket.over30+", yli 33: "+bucket.over33;group.append(title);
    let cumulative=0;
    for(const [count,color] of [[bucket.n-bucket.over30,"#1c8763"],[bucket.over30-bucket.over33,"#e8bc5c"],[bucket.over33,"#b33442"]]) {
      if(count) group.append(svg("rect",{x,y:height-pad-chartHeight*(count+cumulative)/peak,width:Math.max(.5,w*.9),height:chartHeight*count/peak,fill:color}));
      cumulative+=count;
    }
    graph.append(group);
  }
  section.append(speedLegend(),graph);
  const select=el("select");select.id="hourly-day";const caption=el("label","Tarkastele päivää: ");caption.htmlFor="hourly-day";
  const detail=el("div"),byDay=new Map();
  for(let t=p.from;t<p.to;t+=3600) {
    const day=localDay(t*1000);
    if(!byDay.has(day))byDay.set(day,[]);
    byDay.get(day).push(t);
  }
  const bucketByStart=new Map(r.hourly.map(h=>[h.start,h]));
  for(const day of byDay.keys()) {
    const option=el("option",fmtDate(day));option.value=day;select.append(option);
  }
  const latestRecorded=r.hourly.at(-1);
  if(latestRecorded) select.value=localDay(latestRecorded.start*1000);
  function renderDay() {
    const hours=byDay.get(select.value)||[];
    detail.replaceChildren();
    for(const start of hours) {
      const bucket=bucketByStart.get(start);
      const item=el("div",undefined,"line");
      item.append(row(el("strong",localHourFormat.format(start*1000)),num(bucket?.n??0)+" ohitusta"));
      if(bucket) item.append(bar(bucket),thresholds(bucket));
      else item.append(el("p","Ei tallennettuja ohituksia.","muted"));
      detail.append(item);
    }
  }
  select.addEventListener("change",renderDay);renderDay();
  section.append(caption,select,detail);return section;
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
  const scale=rangeScale(r);
  const lines=el("section",undefined,"lines"); lines.append(el("h2","Linjoittain"),rangeLegend(scale));
  lines.append(speedLegend());
  for(const line of r.lines) {
    const item=el("div",undefined,"line");
    item.append(row(el("strong","Linja "+line.line),num(line.n)+" ohitusta"),bar(line),thresholds(line),rangeChart(line.peakSpeeds,scale));lines.append(item);
  }
  if(!r.lines.length) lines.append(el("p","Ei tallennettuja ohituksia tällä jaksolla."));
  reportNode.replaceChildren(el("h2",label(p)),nav,cards,el("p",coverage(r)+(r.daysObserved<r.daysInPeriod?" Aineisto saattaa olla puutteellinen.":""),"muted"),lines,renderTimeOfDay(r,scale),renderChronology(r),el("p","Tilastot laadittu "+new Date(r.generatedAt).toLocaleString("fi-FI",{timeZone:"Europe/Helsinki"}),"muted"));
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
