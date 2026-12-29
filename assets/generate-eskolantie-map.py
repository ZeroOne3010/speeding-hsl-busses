import math
import sys
from pathlib import Path
import xml.etree.ElementTree as ET
from PIL import Image, ImageDraw, ImageFont

# north-up, WGS84 bounds; locally equal ground scales in x/y
NORTH, SOUTH, WEST, EAST = 60.24802, 60.24305, 24.989445240081753, 24.99605475991825
WIDTH, HEIGHT, SCALE = 330, 500, 3

def project(lat,lon):
    return ((lon-WEST)/(EAST-WEST)*WIDTH*SCALE,(NORTH-lat)/(NORTH-SOUTH)*HEIGHT*SCALE)

def tags(e):
    return {t.get("k"):t.get("v") for t in e.findall("tag")}

root=ET.parse(sys.argv[1]).getroot()
nodes={n.get("id"): (project(float(n.get("lat")),float(n.get("lon"))),tags(n)) for n in root.findall("node")}
ways=[]
for way in root.findall("way"):
    ids=[n.get("ref") for n in way.findall("nd")]
    if all(i in nodes for i in ids):
        ways.append((ids,[nodes[i][0] for i in ids],tags(way)))

im=Image.new("RGB",(WIDTH*SCALE,HEIGHT*SCALE),"#efefe9")
d=ImageDraw.Draw(im)

def line(points,fill,width):
    d.line(points,fill,width=max(1,round(width*SCALE)),joint="curve")

# Keep the base intentionally quiet so speed samples and crossings stand out.
for ids,points,t in ways:
    if ids[0]==ids[-1] and (t.get("leisure") in ("park","playground","garden","pitch") or t.get("landuse") in ("grass","forest","recreation_ground","meadow") or t.get("natural")=="wood"):
        d.polygon(points,fill="#e1ead9")
    if ids[0]==ids[-1] and t.get("building"):
        d.polygon(points,fill="#d8dbd9",outline="#c6cac8",width=SCALE)

# Render road casings before fills so adjoining roads share clean intersections.
road_styles={"primary":(13,"#fffdf7"),"secondary":(11,"#fffdf7"),"tertiary":(9,"#fffdf7"),
             "residential":(7,"#fbfbf8"),"living_street":(6,"#fbfbf8"),"service":(4,"#fafaf5"),
             "unclassified":(6,"#fbfbf8"),"track":(3,"#f7f5ee")}
for ids,p,t in ways:
    if t.get("highway") in ("cycleway","footway","path","pedestrian","steps"):
        line(p,"#c4c9c0",2.0)
        line(p,"#fcfcf8",1.0)
    if t.get("railway")=="rail":
        line(p,"#a4a9a7",2.2)
roads=[]
for ids,p,t in ways:
    if t.get("highway") in road_styles:
        width,fill=road_styles[t["highway"]]
        if t.get("oneway")=="yes": width=min(width,5)
        if t.get("name")=="Eskolantie": fill="#fffdf3"
        roads.append((p,width,fill,t.get("name")=="Eskolantie"))
for p,w,fill,main in roads:
    line(p,"#acb5b8" if main else "#c6ccc9",w+1.6)
for p,w,fill,main in roads:
    line(p,fill,w)

# Draw zebra symbols at mapped pedestrian crossings on Eskolantie.
# The two divided-road crossings are grouped into a single symbol.
crossings={}
for ids,p,t in ways:
    if t.get("name")!="Eskolantie": continue
    for i,nid in enumerate(ids):
        x,y=p[i]
        if not (0<=x<=WIDTH*SCALE and 0<=y<=HEIGHT*SCALE): continue
        nt=nodes[nid][1]
        if nt.get("highway")!="crossing" or nt.get("crossing")=="unmarked" or nt.get("crossing:markings")=="no": continue
        a,b=p[max(0,i-1)],p[min(len(p)-1,i+1)]
        if a==b: continue
        crossings[nid]=(x,y,math.atan2(b[1]-a[1],b[0]-a[0]))
groups=[]
for x,y,angle in crossings.values():
    match=next((group for group in groups if math.hypot(group[0][0]-x,group[0][1]-y)<8*SCALE),None)
    if match is None: groups.append([(x,y,angle)])
    else: match.append((x,y,angle))
for group in groups:
    x=sum(p[0] for p in group)/len(group);y=sum(p[1] for p in group)/len(group)
    angle=group[0][2]
    dx,dy=math.cos(angle),math.sin(angle)
    # transverse direction u, along-road direction v
    def point(u,v): return (x+SCALE*(-dy*u+dx*v),y+SCALE*(dx*u+dy*v))
    def rect(u0,u1,v0,v1,fill):
        d.polygon([point(u0,v0),point(u1,v0),point(u1,v1),point(u0,v1)],fill=fill)
    rect(-10,10,-3.3,3.3,"#62696a")
    for u in (-8.5,-4.5,-0.5,3.5,7.5):
        rect(u,u+1.8,-2.5,2.5,"#ffffff")

font=lambda size,bold=False:ImageFont.truetype("NotoSans-"+("Bold" if bold else "Regular")+".ttf",round(size*SCALE))
def label(at,text,size=10,anchor="mm",bold=False,color="#596463"):
    d.text(tuple(x*SCALE for x in at),text,font=font(size,bold),fill=color,anchor=anchor,stroke_width=SCALE,stroke_fill="#fbfbf7")

# Street names in the local road context, not on top of the measured street.
label((64,236),"Unikkotie",10,anchor="mm")
label((240,121),"Eskolankuja",10,anchor="mm")
label((155,465),"Säterintie",10,anchor="mm")
# Name the measured road once, off the trace.
label((214,264),"Eskolantie",13,bold=True,color="#535b58")

# Stop locations are actual OSM platform nodes. Keep glyphs and identifiers explicit.
def bus_stop(x,y):
    r=6.2*SCALE
    d.rounded_rectangle((x-r,y-r,x+r,y+r),radius=2*SCALE,fill="#1b6788",outline="white",width=SCALE)
    d.rounded_rectangle((x-3.1*SCALE,y-3.7*SCALE,x+3.1*SCALE,y+2.6*SCALE),radius=1.2*SCALE,fill="white")
    d.rectangle((x-2.2*SCALE,y-2.8*SCALE,x+2.2*SCALE,y-.6*SCALE),fill="#1b6788")
    for dx in (-2,2): d.ellipse((x+(dx-.8)*SCALE,y+1.3*SCALE,x+(dx+.8)*SCALE,y+3.3*SCALE),fill="white")

stops={
    "H3190":("Kenttätie H3190",-9,-2,"rm"),
    "H3189":("H3189",9,2,"lm"),
    "H3201":("Kenttätie H3201",9,0,"lm"),
    "H3187":("Eskolantie H3187",9,-2,"lm"),
    "H3188":("Eskolantie H3188",-9,-3,"rm"),
}
for nid,(p,t) in nodes.items():
    ref=t.get("ref")
    if t.get("highway")=="bus_stop" and ref in stops:
        x,y=p
        bus_stop(x,y)
        text,dx,dy,anchor=stops[ref]
        label((x/SCALE+dx,y/SCALE+dy),text,9.5,anchor=anchor,bold=True,color="#124961")

# Attribution is also printed beneath the composed map in the graph.
label((5,495),"© OpenStreetMap contributors",8,anchor="lb",color="#505b56")
im=im.resize((WIDTH,HEIGHT),Image.Resampling.LANCZOS)
im.save(Path(__file__).with_name("eskolantie-map.png"),optimize=True)
print("Mapped crossings:",len(groups),"OSM nodes:",len(crossings))
