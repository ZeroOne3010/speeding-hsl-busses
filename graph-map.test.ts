import { test } from "node:test";
import assert from "node:assert/strict";
import { createCanvas, loadImage } from "canvas";
import { createPngChart } from "./graph";
import { getTravelArrow, projectMapPoint, ROUTE_MAP_PANEL_WIDTH } from "./graph-map";
import { Observation, VehicleData } from "./types";

test("map projection is north-up and agrees with the static map's stop locations", async () => {
  assert.deepEqual(projectMapPoint(60.24802, 24.989445240081753), { x: 0, y: 0 });
  assert.deepEqual(projectMapPoint(60.24305, 24.99605475991825), { x: 330, y: 500 });
  assert.equal(projectMapPoint(60.242, 24.993), null);
  assert.equal(projectMapPoint(NaN, 24.993), null);

  const map = await loadImage("assets/eskolantie-map.png");
  assert.equal(map.width, 330);
  assert.equal(map.height, 500);
  const ctx = createCanvas(map.width, map.height).getContext("2d");
  ctx.drawImage(map, 0, 0);

  // The mapped Eskolantie and Kenttätie platforms contain blue stop glyphs.
  for (const [lat, lon] of [
    [60.2439698, 24.9940518],
    [60.243204, 24.9944331],
    [60.2471899, 24.9918663],
    [60.2473074, 24.991543]
  ]) {
    const { x, y } = projectMapPoint(lat, lon)!;
    const pixels = ctx.getImageData(Math.round(x) - 5, Math.round(y) - 5, 11, 11).data;
    assert([...pixels].some((r, i) => i % 4 === 0 && r < 50 && pixels[i + 1] > 80 && pixels[i + 2] > 100));
  }
});

test("travel arrow follows the track in both directions and skips stationary tails", () => {
  const north = { x: 90, y: 40 };
  const south = { x: 240, y: 450 };
  const northArrow = getTravelArrow([south, north, north])!;
  assert(northArrow.end.y < northArrow.start.y);
  assert(northArrow.end.x < northArrow.start.x);
  const southArrow = getTravelArrow([north, south, south])!;
  assert(southArrow.end.y > southArrow.start.y);
  assert(southArrow.end.x > southArrow.start.x);
  assert.equal(getTravelArrow([north, north]), null);
  assert.equal(getTravelArrow([]), null);
});

test("rendered speed graph contains the offline map and colored passing points", async () => {
  const observations: Observation[] = [
    { latitude: 60.2438, longitude: 24.9941, speed: 28 },
    { latitude: 60.245, longitude: 24.9932, speed: 32 },
    { latitude: 60.2468, longitude: 24.9921, speed: 44 }
  ].map((point, index) => ({
    ...point,
    timestamp: 1782361170 + index * 10,
    direction: 340,
    acceleration: 0.1,
    offsetFromSchedule: 0,
    gps: true,
    doorsOpen: false
  }));

  const vehicleData: VehicleData = {
    startTime: "06:40",
    operatorCode: 12,
    operatorName: "Testiauto",
    vehicleNumber: 1,
    line: "69",
    direction: "northbound",
    observations
  };
  const png = await createPngChart(vehicleData);
  const image = await loadImage(png);
  assert.equal(image.width, 1024 + ROUTE_MAP_PANEL_WIDTH);
  assert.equal(image.height, 576);
  assert(png.length < 1_000_000);
  const ctx = createCanvas(image.width, image.height).getContext("2d");
  ctx.drawImage(image, 0, 0);
  const expectedColors = [
    [28, 135, 99],
    [232, 188, 92],
    [179, 52, 66]
  ];
  observations.forEach(({ latitude, longitude }, index) => {
    const { x, y } = projectMapPoint(latitude, longitude)!;
    const pixel = Array.from(ctx.getImageData(Math.round(x) + 1034, Math.round(y) + 26, 1, 1).data);
    assert.deepEqual(pixel.slice(0, 3), expectedColors[index]);
  });
});
