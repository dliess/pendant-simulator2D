#!/usr/bin/env node
// Offline LED renderer for video: drives the same FLIP fluid and LED rule as the
// website with a pendant motion file exported from Blender, at fixed time steps,
// and writes one LED state and one display image per video frame.
//
//   node scripts/video-leds.mjs --motion cut_motion.json --out dir [options]
//
// Motion file (Scripts/pendant-video/blender_export_motion.py in the vault):
//   fps, substeps, dt, frame_start, samples[{frame, force_display:[x,y] m/s^2}],
//   optional fill_level, brightness [[frame, 0..1], ...],
//   events [{frame, type:"splash", x, y, strength}, {frame, type:"push", x, y, dx, dy, radius}
//   or {frame, type:"scatter", clusters, spread, seed} (power-on: blobs at random places)]
//   (x, y, dx, dy in display radii, y down).
//
// Options: --layout layout-B  --particles 2000  --fill 0.25  --gravity 14
//          --size 512  --color green|blue  --ratio 2  --warmup 1.5  --no-png
// Output:  <out>/leds.json and <out>/display_####.png (RGBA, the display disc
//          fills the image; transparent outside it). Same input → same output.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { FluidSimulation } from '../src/fluid.ts';
import { DISPLAY_RADIUS, LED_LAYOUTS, LED_ON_DENSITY, ledPositions, sampleDensity } from '../src/leds.ts';

const EARTH_GRAVITY = 9.80665;
const args = parseArgs(process.argv.slice(2));
if (!args.motion || !args.out) {
  console.error('Usage: node scripts/video-leds.mjs --motion <motion.json> --out <dir> [options]');
  process.exit(2);
}
const motion = JSON.parse(readFileSync(resolve(args.motion), 'utf8'));
const out = resolve(args.out);
mkdirSync(out, { recursive: true });

const layout = args.layout ?? 'layout-B';
if (!(layout in LED_LAYOUTS)) throw new Error(`Unknown layout ${layout}`);
const particleCount = Number(args.particles ?? 2000);
const fill = Number(args.fill ?? motion.fill_level ?? 0.25);
const gravity = Number(args.gravity ?? 14);          // website default: 14 = 1 g
const size = Number(args.size ?? 512);
const ratio = Number(args.ratio ?? 2);
const warmup = Number(args.warmup ?? 1.5);
const color = args.color ?? 'green';
const writePng = !args['no-png'];

const scale = gravity / EARTH_GRAVITY;
const leds = ledPositions(layout);
const fluid = new FluidSimulation(1, particleCount, fill);
const samples = motion.samples;
const dt = motion.dt;
const substeps = motion.substeps;

// Settle in the first sample's force, as if the pendant had been at rest before the cut.
const [fx0, fy0] = samples[0].force_display;
fluid.setGravity(fx0 * scale, fy0 * scale);
for (let t = 0; t < warmup; t += 1 / 120) fluid.update(1 / 120);

const events = new Map();
for (const e of motion.events ?? []) {
  const key = Math.round(e.frame * substeps);
  events.set(key, [...(events.get(key) ?? []), e]);
}

const frames = [];
for (let k = 0; k < samples.length; k++) {
  const s = samples[k];
  const sub = Math.round(s.frame * substeps);
  for (const e of events.get(sub) ?? []) applyEvent(e);
  fluid.setGravity(s.force_display[0] * scale, s.force_display[1] * scale);
  if (sub % substeps === 0) record(Math.round(s.frame));
  if (k < samples.length - 1) fluid.update(dt);
}

const rows = LED_LAYOUTS[layout].rows;
writeFileSync(join(out, 'leds.json'), JSON.stringify({
  source: args.motion, layout, rows, order: 'bottom row first, left to right',
  particles: particleCount, fill, gravity, fps: motion.fps,
  frames,
}, null, 1));
console.log(`${frames.length} frames → ${out}`);

function record(frame) {
  const on = leds.map(l => sampleDensity(fluid.particles, l.x, l.y) >= LED_ON_DENSITY);
  const brightness = envelope(motion.brightness, frame);
  frames.push({ frame, brightness, lit: on.filter(Boolean).length,
    on: on.map(v => (v ? '1' : '0')).join('') });
  if (writePng) {
    const name = `display_${String(frame).padStart(4, '0')}.png`;
    writeFileSync(join(out, name), renderDisplay(on, brightness));
  }
}

function applyEvent(e) {
  if (e.type === 'push') {
    // A sideways jolt of the liquid (a shake the fluid's time scale is too slow to follow):
    // drag the liquid near (x, y) by (dx, dy), in display radii.
    fluid.dragParticles(e.x, e.y, e.x + e.dx, e.y + e.dy, 0.05, e.radius ?? 0.6);
    return;
  }
  if (e.type === 'scatter') {
    // Power-on: the liquid starts as blobs at random places on the display and then falls.
    // clusters: number of blobs, spread: blob radius (display radii), seed: repeatable layout.
    const rand = mulberry32(e.seed ?? 1);
    const clusters = Math.max(1, e.clusters ?? 6);
    // Default blob size holds the liquid at its rest density, so the blobs do not burst.
    const spread = e.spread ?? Math.sqrt(fill / clusters);
    const limit = 0.9;
    const centers = [];
    for (let tries = 0; centers.length < clusters && tries < 20000; tries++) {
      const x = rand() * 2 - 1, y = rand() * 2 - 1;
      if (Math.hypot(x, y) > limit - spread) continue;
      if (centers.some(([cx, cy]) => Math.hypot(x - cx, y - cy) < 2.1 * spread)) continue;
      centers.push([x, y]);
    }
    while (centers.length < clusters) centers.push(centers[centers.length % Math.max(1, centers.length)] ?? [0, 0]);
    fluid.particles.forEach((p, i) => {
      const [cx, cy] = centers[i % clusters];
      const a = rand() * Math.PI * 2, r = spread * Math.sqrt(rand());
      let x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      const d = Math.hypot(x, y);
      if (d > limit) { x *= limit / d; y *= limit / d; }
      p.x = x; p.y = y; p.vx = 0; p.vy = 0;
    });
    return;
  }
  if (e.type !== 'splash') throw new Error(`Unknown event ${e.type}`);
  // A drop landing on the glass: push the liquid outward from the impact point.
  const strength = e.strength ?? 1;
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    const reach = 0.45 * strength;
    fluid.dragParticles(e.x, e.y, e.x + Math.cos(a) * reach, e.y + Math.sin(a) * reach, 0.05, 0.3);
  }
}

function envelope(keys, frame) {
  if (!keys?.length) return 1;
  if (frame <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    const [f1, v1] = keys[i];
    const [f0, v0] = keys[i - 1];
    if (frame <= f1) return v0 + (v1 - v0) * (frame - f0) / (f1 - f0);
  }
  return keys[keys.length - 1][1];
}

// ---------------------------------------------------------------- rendering
// Same look as the website: dark display, rounded LED cores, soft additive halos.
function renderDisplay(on, brightness) {
  const glow = color === 'green' ? [0, 255, 110] : [0, 190, 255];
  const core = color === 'green' ? [130, 255, 175] : [100, 220, 255];
  const px = size / 2 / DISPLAY_RADIUS;              // image pixels per website pixel
  const ledW = Math.min(7, 14 / ratio) * px;
  const ledH = Math.min(14, 7 * ratio) * px;
  const halo = 9 * px;                                // gaussian sigma of the glow
  const rgb = new Float32Array(size * size * 3);
  const c = size / 2;

  for (const [i, l] of leds.entries()) {
    if (!on[i] || brightness <= 0) continue;
    const cx = c + l.x * c;
    const cy = c + l.y * c;
    const reach = Math.ceil(halo * 3);
    for (let y = Math.max(0, Math.floor(cy - reach)); y < Math.min(size, cy + reach); y++) {
      for (let x = Math.max(0, Math.floor(cx - reach)); x < Math.min(size, cx + reach); x++) {
        const dx = x + 0.5 - cx;
        const dy = y + 0.5 - cy;
        const g = 0.55 * Math.exp(-(dx * dx + dy * dy) / (2 * halo * halo)) * brightness;
        const cov = roundedRectCoverage(dx, dy, ledW / 2, ledH / 2, Math.min(ledW, ledH) / 2) * brightness;
        const o = (y * size + x) * 3;
        for (let ch = 0; ch < 3; ch++) rgb[o + ch] += glow[ch] * g + core[ch] * cov;
      }
    }
  }

  const bg = [2, 7, 11];
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x + 0.5 - c, y + 0.5 - c);
      const alpha = Math.max(0, Math.min(1, c - r + 0.5));
      const o = (y * size + x) * 3;
      const p = row + 1 + x * 4;
      for (let ch = 0; ch < 3; ch++) raw[p + ch] = Math.min(255, Math.round(bg[ch] + rgb[o + ch]));
      raw[p + 3] = Math.round(alpha * 255);
    }
  }
  return encodePng(size, size, raw);
}

function roundedRectCoverage(dx, dy, hw, hh, r) {
  const qx = Math.abs(dx) - (hw - r);
  const qy = Math.abs(dy) - (hh - r);
  const d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  return Math.max(0, Math.min(1, 0.5 - d));
}

function encodePng(width, height, raw) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function parseArgs(list) {
  const o = {};
  for (let i = 0; i < list.length; i++) {
    if (!list[i].startsWith('--')) continue;
    const key = list[i].slice(2);
    o[key] = list[i + 1] && !list[i + 1].startsWith('--') ? list[++i] : true;
  }
  return o;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
