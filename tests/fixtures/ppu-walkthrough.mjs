// A tiny hourly PPU recipe, executed by wpkg from a temporary Draft. It needs no
// checkout, external PPU tools, or project data: CSVs and QA are derived from inputs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";

const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, "utf8"));
const input = (slot) => ctx.inputs[slot].resolved_path;
const write = (file, data) => fs.writeFileSync(path.join(ctx.out_dir, file), data);

function table(file, header, delimiter) {
  const [actual, ...rows] = fs.readFileSync(file, "utf8").trimEnd().split(/\r?\n/);
  assert.equal(actual, header);
  assert(rows.length > 0, `Expected records in ${file}`);
  return rows.map((row) => row.split(delimiter));
}

const hourlyFile = "hourly-ppu.csv";
const hourlyHeader = "hour,power_kw,capacity_kw,ppu";
function writeHourly(rows) {
  const lines = rows.map(({ hour, kw, capacity }) => `${hour},${kw.toFixed(2)},${capacity},${(kw / capacity).toFixed(4)}`);
  write(hourlyFile, [hourlyHeader, ...lines, ""].join("\n"));
}

function readHourly(file) {
  return table(file, hourlyHeader, ",").map(([hour, power, rated, ppu]) => {
    const [kw, capacity] = [Number(power), Number(rated)];
    assert(kw >= 0 && capacity > 0 && kw <= capacity, `Invalid power or capacity at ${hour}`);
    assert.equal(ppu, (kw / capacity).toFixed(4));
    return { hour, kw, capacity };
  });
}

function aggregate() {
  const raw = input("raw");
  const curve = table(path.join(raw, "curve.wtg"), "wind_mps,power_kw", ",")
    .map(([wind, power]) => [Number(wind), Number(power)]);
  const capacity = Number(ctx.params.turbine_kw);
  const turbines = fs.readdirSync(raw).filter((name) => name.endsWith(".txt")).sort();
  assert(turbines.length > 0 && capacity > 0);
  const byHour = new Map();
  for (const turbine of turbines) {
    const seen = new Set();
    for (const [hour, speed] of table(path.join(raw, turbine), "hour\twind_mps", "\t")) {
      assert(!seen.has(hour), `Duplicate hour in ${turbine}`);
      seen.add(hour);
      const wind = Number(speed);
      const end = curve.findIndex(([mps]) => mps >= wind);
      assert(end >= 0 && wind >= curve[0][0], `Wind outside the test curve: ${speed}`);
      const [rightSpeed, rightKw] = curve[end];
      const [leftSpeed, leftKw] = curve[Math.max(0, end - 1)];
      const kw = end === 0 ? rightKw : leftKw + (rightKw - leftKw) * (wind - leftSpeed) / (rightSpeed - leftSpeed);
      const previous = byHour.get(hour) ?? { hour, kw: 0, capacity: 0 };
      byHour.set(hour, { hour, kw: previous.kw + kw, capacity: previous.capacity + capacity });
    }
  }
  const rows = [...byHour.values()].sort((a, b) => a.hour.localeCompare(b.hour));
  assert(rows.every((row) => row.capacity === turbines.length * capacity), "Turbine hours must align");
  writeHourly(rows);
}

function adjust() {
  const { policy, factor, threshold_kw, below, above, cap_kw } = ctx.params;
  const rows = readHourly(input("hourly")).map((row) => {
    let kw;
    switch (policy) {
      case "uniform": kw = row.kw * factor; break;
      case "land-risk": kw = row.kw * (row.kw < threshold_kw ? below : above); break;
      case "dispatch-cap": kw = Math.min(row.kw, cap_kw); break;
      default: throw new Error(`Unknown loss policy: ${policy}`);
    }
    assert(kw >= 0 && kw <= row.capacity);
    return { ...row, kw };
  });
  writeHourly(rows);
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function renderChart(rows) {
  const height = 32;
  const width = rows.length * 10;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // Grayscale, 8 bits per pixel.
  const scanlines = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const bar = Math.round(height * rows[Math.floor(x / 10)].ppu);
      scanlines[y * (width + 1) + x + 1] = x % 10 < 8 && y >= height - bar ? 32 : 255;
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function verify() {
  let commonHoursAndCapacity;
  const rows = Object.keys(ctx.inputs).sort().map((name) => {
    assert.match(name, /^[a-z][a-z0-9-]*$/);
    const hours = readHourly(input(name));
    const hoursAndCapacity = hours.map(({ hour, capacity }) => [hour, capacity]);
    commonHoursAndCapacity ??= hoursAndCapacity;
    assert.deepEqual(hoursAndCapacity, commonHoursAndCapacity, "Compared schemes must use the same hours and capacity");
    const energy = hours.reduce((sum, row) => sum + row.kw, 0); // One-hour periods.
    const capacityHours = hours.reduce((sum, row) => sum + row.capacity, 0);
    return { name, energy, ppu: energy / capacityHours };
  });
  const body = rows.map(({ name, energy, ppu }) => `<tr><th>${name}</th><td>${energy.toFixed(2)}</td><td>${ppu.toFixed(4)}</td></tr>`).join("\n");
  write("index.html", `<!doctype html><meta charset="utf-8"><title>Hourly PPU verification</title>
<h1>Hourly PPU verification</h1><img src="ppu.png" alt="Mean PPU by scheme">
<table><thead><tr><th>Scheme</th><th>Energy (kWh)</th><th>Mean PPU</th></tr></thead><tbody>
${body}
</tbody></table>\n`);
  write("ppu.png", renderChart(rows));
}

switch (process.argv[2]) {
  case "aggregate": aggregate(); break;
  case "adjust": adjust(); break;
  case "verify": verify(); break;
  default: throw new Error(`Unknown recipe: ${process.argv[2]}`);
}
