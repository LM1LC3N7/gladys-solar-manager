// Generates cover.png (800x534) for gladys-solar-manager: plain Node, no
// dependency. A sun over a solar panel, a house and a battery, on a sky
// gradient (no brand logo).
// Usage: node scripts/cover.mjs cover.png
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const W = 800;
const H = 534;
const px = Buffer.alloc(W * H * 3);
const set = (x, y, [r, g, b], a = 1) => {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 3;
  px[i] = px[i] * (1 - a) + r * a;
  px[i + 1] = px[i + 1] * (1 - a) + g * a;
  px[i + 2] = px[i + 2] * (1 - a) + b * a;
};
const disc = (cx, cy, r, color, alpha = 1) => {
  for (let y = Math.floor(cy - r - 1); y <= cy + r + 1; y += 1) {
    for (let x = Math.floor(cx - r - 1); x <= cx + r + 1; x += 1) {
      const a = Math.max(0, Math.min(1, r - Math.hypot(x - cx, y - cy) + 0.5));
      if (a > 0) set(x, y, color, a * alpha);
    }
  }
};
const box = (x0, y0, x1, y1, r, color, alpha = 1) => {
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const cx = Math.min(Math.max(x, x0 + r), x1 - r);
      const cy = Math.min(Math.max(y, y0 + r), y1 - r);
      const a = Math.max(0, Math.min(1, r - Math.hypot(x - cx, y - cy) + 0.5));
      if (a > 0) set(x, y, color, a * alpha);
    }
  }
};

const skyAt = (x, y) => {
  const t = (x / W) * 0.4 + (y / H) * 0.6;
  return [40 + 60 * t, 110 + 50 * t, 200 - 30 * t];
};
for (let y = 0; y < H; y += 1) {
  for (let x = 0; x < W; x += 1) set(x, y, skyAt(x, y));
}
const white = [255, 255, 255];
const sun = [255, 205, 60];
const panel = [24, 44, 96];
const cell = [60, 110, 190];
const green = [90, 210, 130];
const roof = [190, 70, 60];

// The sun and its rays.
disc(140, 120, 62, sun);
for (let k = 0; k < 12; k += 1) {
  const a = (k * Math.PI) / 6;
  for (let r = 80; r < 112; r += 1) disc(140 + r * Math.cos(a), 120 + r * Math.sin(a), 4, sun);
}

// The solar panel, tilted (a parallelogram of cells).
for (let row = 0; row < 3; row += 1) {
  for (let col = 0; col < 4; col += 1) {
    const x0 = 90 + col * 62 + row * 22;
    const y0 = 300 + row * 42;
    for (let y = y0; y < y0 + 36; y += 1) {
      const shift = Math.round((y - y0) * 0.5);
      for (let x = x0 + shift; x < x0 + shift + 56; x += 1) set(x, y, cell);
    }
  }
}
box(150, 430, 170, 500, 4, panel);
box(300, 430, 320, 500, 4, panel);

// The house.
box(440, 280, 620, 470, 6, white, 0.95);
for (let y = 190; y < 290; y += 1) {
  const half = ((y - 190) / 100) * 110;
  for (let x = Math.round(530 - half); x <= Math.round(530 + half); x += 1) set(x, y, roof);
}
box(510, 380, 550, 470, 4, panel);

// The battery, charging.
box(660, 300, 740, 470, 12, white, 0.95);
box(685, 285, 715, 302, 4, white, 0.95);
box(672, 380, 728, 458, 6, green);
box(672, 340, 728, 372, 6, green, 0.5);

// The flow of energy: dots from the panel to the house and the battery.
for (let x = 380; x < 440; x += 14) disc(x, 360, 5, sun);
for (let x = 624; x < 660; x += 14) disc(x, 400, 5, green);
// PNG encoding.
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8;
ihdr[9] = 2;
const raw = Buffer.alloc((W * 3 + 1) * H);
for (let y = 0; y < H; y += 1) {
  raw[y * (W * 3 + 1)] = 0;
  px.copy(raw, y * (W * 3 + 1) + 1, y * W * 3, (y + 1) * W * 3);
}
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
writeFileSync(process.argv[2] ?? 'cover.png', png);
console.log('cover', png.length, 'bytes');
