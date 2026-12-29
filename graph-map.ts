import { Chart, Plugin } from "chart.js";
import { Image, loadImage } from "canvas";
import { resolve } from "path";
import { Observation, VehicleData } from "./types";
import { FINNISH_NUMBER_FORMAT, SPEED_LIMIT_KPH } from "./constants";

// The same extent and dimensions as assets/eskolantie-map.png.
const MAP_WIDTH = 330;
const MAP_HEIGHT = 500;
const MAP_TOP = 26;
const MAP_MARGIN = 10;
const MAP_BOUNDS = {
  north: 60.24802,
  south: 60.24305,
  west: 24.989445240081753,
  east: 24.99605475991825
};

export const ROUTE_MAP_PANEL_WIDTH = MAP_WIDTH + 2 * MAP_MARGIN;

type MapPoint = { x: number; y: number };
type SpeedPoint = MapPoint & { speed: number };

export const projectMapPoint = (latitude: number, longitude: number): MapPoint | null => {
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < MAP_BOUNDS.south ||
    latitude > MAP_BOUNDS.north ||
    longitude < MAP_BOUNDS.west ||
    longitude > MAP_BOUNDS.east
  ) {
    return null;
  }

  return {
    x: ((longitude - MAP_BOUNDS.west) / (MAP_BOUNDS.east - MAP_BOUNDS.west)) * MAP_WIDTH,
    y: ((MAP_BOUNDS.north - latitude) / (MAP_BOUNDS.north - MAP_BOUNDS.south)) * MAP_HEIGHT
  };
};

const getSpeedPoints = (observations: Observation[]): SpeedPoint[] =>
  observations.flatMap(({ latitude, longitude, speed }) => {
    const point = projectMapPoint(latitude, longitude);
    return point && Number.isFinite(speed) ? [{ ...point, speed }] : [];
  });

const MAP_SPEED_COLORS = ["#1c8763", "#e8bc5c", "#b33442"];
const getMapSpeedColor = (speed: number): string =>
  MAP_SPEED_COLORS[speed <= SPEED_LIMIT_KPH ? 0 : speed <= SPEED_LIMIT_KPH * 1.1 ? 1 : 2];

let mapImagePromise: Promise<Image | null> | undefined;
const getMapImage = (): Promise<Image | null> => {
  if (!mapImagePromise) {
    mapImagePromise = loadImage(resolve(process.cwd(), "assets/eskolantie-map.png")).catch((error) => {
      // A missing map must not prevent the original speed chart from being posted.
      console.error("Could not load Eskolantie map:", error);
      return null;
    });
  }
  return mapImagePromise;
};

// Position the arrow beyond the last point, using a distinct earlier position
// so repeated measurements at a stop do not result in a zero-length direction.
export const getTravelArrow = (points: MapPoint[]): { start: MapPoint; end: MapPoint } | null => {
  const last = points[points.length - 1];
  if (!last) return null;
  for (let i = points.length - 2; i >= 0; i--) {
    const dx = last.x - points[i].x;
    const dy = last.y - points[i].y;
    const distance = Math.hypot(dx, dy);
    if (distance < 10) continue;
    const ux = dx / distance;
    const uy = dy / distance;
    return {
      start: { x: last.x + ux * 5, y: last.y + uy * 5 },
      end: { x: last.x + ux * 23, y: last.y + uy * 23 }
    };
  }
  return null;
};

const drawTravelArrow = (ctx: CanvasRenderingContext2D, points: MapPoint[]): void => {
  const arrow = getTravelArrow(points);
  if (!arrow) return;
  const { start, end } = arrow;
  const angle = Math.atan2(end.y - start.y, end.x - start.x);
  const headLength = 9;
  ctx.beginPath();
  ctx.moveTo(start.x, start.y);
  ctx.lineTo(end.x, end.y);
  ctx.lineTo(end.x - headLength * Math.cos(angle - Math.PI / 5), end.y - headLength * Math.sin(angle - Math.PI / 5));
  ctx.moveTo(end.x, end.y);
  ctx.lineTo(end.x - headLength * Math.cos(angle + Math.PI / 5), end.y - headLength * Math.sin(angle + Math.PI / 5));
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 6;
  ctx.stroke();
  ctx.strokeStyle = "#143745";
  ctx.lineWidth = 3;
  ctx.stroke();
};

const drawSpeedPoints = (ctx: CanvasRenderingContext2D, points: SpeedPoint[]): void => {
  ctx.strokeStyle = "#60727d";
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  points.forEach(({ x, y }, i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
  ctx.stroke();

  points.forEach(({ x, y, speed }) => {
    ctx.beginPath();
    ctx.arc(x, y, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = getMapSpeedColor(speed);
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 0.8;
    ctx.stroke();
  });
  if (points.length) {
    const peak = points.reduce((highest, point) => (point.speed > highest.speed ? point : highest));
    ctx.beginPath();
    ctx.arc(peak.x, peak.y, 6, 0, Math.PI * 2);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.strokeStyle = "#25343b";
    ctx.lineWidth = 1.4;
    ctx.stroke();

    const labelOnLeft = peak.x > MAP_WIDTH / 3;
    const labelX = peak.x + (labelOnLeft ? -9 : 9);
    const labelY = Math.max(10, Math.min(MAP_HEIGHT - 10, peak.y));
    const label = FINNISH_NUMBER_FORMAT.format(peak.speed) + " km/h";
    ctx.font = "bold 11px Noto Sans";
    ctx.textAlign = labelOnLeft ? "right" : "left";
    ctx.textBaseline = "middle";
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 3;
    ctx.lineJoin = "round";
    ctx.strokeText(label, labelX, labelY);
    ctx.fillStyle = "#25343b";
    ctx.fillText(label, labelX, labelY);
  }
  drawTravelArrow(ctx, points);
};

const drawMapLegend = (ctx: CanvasRenderingContext2D): void => {
  const legendY = MAP_TOP + MAP_HEIGHT + 12;
  ctx.font = "12px Noto Sans";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const labels = ["≤ 30", "> 30–33", "> 33 km/h"];
  const offsets = [5, 85, 180];
  labels.forEach((label, index) => {
    const x = offsets[index];
    ctx.beginPath();
    ctx.arc(x + 5, legendY, 4, 0, Math.PI * 2);
    ctx.fillStyle = MAP_SPEED_COLORS[index];
    ctx.fill();
    ctx.fillStyle = "#26363c";
    ctx.fillText(label, x + 13, legendY);
  });

  // Use the same symbols as the static map.
  const keyY = legendY + 15;
  ctx.fillStyle = "#1b6788";
  ctx.fillRect(6, keyY - 5, 11, 10);
  ctx.fillStyle = "#fff";
  ctx.fillRect(9, keyY - 3, 5, 6);
  ctx.fillStyle = "#26363c";
  ctx.fillText("Pysäkki", 22, keyY);
  ctx.fillStyle = "#62696a";
  ctx.fillRect(96, keyY - 4, 18, 8);
  ctx.fillStyle = "#fff";
  for (let x = 98; x < 113; x += 4) {
    ctx.fillRect(x, keyY - 3, 2, 6);
  }
  ctx.fillStyle = "#26363c";
  ctx.fillText("Suojatie", 120, keyY);

  ctx.font = "10px Noto Sans";
  ctx.fillStyle = "#536168";
  ctx.fillText("© OpenStreetMap contributors · openstreetmap.org/copyright", 5, keyY + 14);
};

export const createRouteMapPlugin = async (vehicleData: VehicleData, chartWidth: number): Promise<Plugin> => {
  const image = await getMapImage();
  const points = getSpeedPoints(vehicleData.observations);
  return {
    id: "route-map",
    afterDraw: (chart: Chart) => {
      const ctx = chart.ctx;
      ctx.save();
      ctx.translate(chartWidth + MAP_MARGIN, 0);
      ctx.font = "bold 14px Noto Sans";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#26363c";
      const travelY = points.length > 1 ? points[points.length - 1].y - points[0].y : 0;
      const northbound = Math.abs(travelY) >= 10 ? travelY < 0 : vehicleData.direction === "northbound";
      const direction = northbound ? "Pohjoiseen" : "Etelään";
      ctx.fillText("Eskolantie · " + direction, MAP_WIDTH / 2, MAP_TOP / 2);

      if (image) {
        ctx.save();
        ctx.translate(0, MAP_TOP);
        ctx.beginPath();
        ctx.rect(0, 0, MAP_WIDTH, MAP_HEIGHT);
        ctx.clip();
        // Chart.js types its context as the DOM canvas; node-canvas supplies this image at runtime.
        ctx.drawImage(image as unknown as CanvasImageSource, 0, 0, MAP_WIDTH, MAP_HEIGHT);
        drawSpeedPoints(ctx, points);
        ctx.restore();
        drawMapLegend(ctx);
      } else {
        ctx.font = "12px Noto Sans";
        ctx.fillText("Kartta ei käytettävissä", MAP_WIDTH / 2, MAP_TOP + MAP_HEIGHT / 2);
      }
      ctx.restore();
    }
  };
};
