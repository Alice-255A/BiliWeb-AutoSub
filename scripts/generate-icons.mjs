import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const rootDir = path.resolve(import.meta.dirname, '..');
const outDir = path.join(rootDir, 'public', 'icons');
fs.mkdirSync(outDir, { recursive: true });

// Minimal pure-Node PNG encoder (RGBA, deflate) for crisp geometric extension icons
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function drawIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = size * 0.22;

  const setPixel = (x, y, r, g, b, a = 255) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const idx = (y * size + x) * 4;
    const alpha = a / 255;
    const inv = 1 - alpha;
    rgba[idx] = Math.round(r * alpha + rgba[idx] * inv);
    rgba[idx + 1] = Math.round(g * alpha + rgba[idx + 1] * inv);
    rgba[idx + 2] = Math.round(b * alpha + rgba[idx + 2] * inv);
    rgba[idx + 3] = Math.min(255, Math.round(a + rgba[idx + 3] * inv));
  };

  // Rounded-rect background with Bilibili cyan-to-pink subtle gradient
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.max(radius - x, 0, x - (size - 1 - radius));
      const dy = Math.max(radius - y, 0, y - (size - 1 - radius));
      const dist = Math.hypot(dx, dy);
      if (dist <= radius + 0.6) {
        const edgeAlpha = dist <= radius - 0.5 ? 255 : Math.max(0, Math.round((radius + 0.6 - dist) * 230));
        const t = (x + y) / (2 * size);
        // #00AEEC -> #FB7299 accent blend
        const r = Math.round(0 + (251 - 0) * Math.pow(t, 1.8) * 0.55);
        const g = Math.round(174 + (114 - 174) * Math.pow(t, 1.8) * 0.55);
        const b = Math.round(236 + (153 - 236) * Math.pow(t, 1.8) * 0.55);
        setPixel(x, y, r, g, b, edgeAlpha);
      }
    }
  }

  // Draw clean white subtitle frame + 2 subtitle text bars
  const padX = Math.round(size * 0.16);
  const padY = Math.round(size * 0.22);
  const boxW = size - padX * 2;
  const boxH = size - padY * 2;
  const border = Math.max(1, Math.round(size * 0.08));

  for (let y = padY; y < padY + boxH; y++) {
    for (let x = padX; x < padX + boxW; x++) {
      const onBorder =
        x < padX + border ||
        x >= padX + boxW - border ||
        y < padY + border ||
        y >= padY + boxH - border;
      if (onBorder) {
        setPixel(x, y, 255, 255, 255, 245);
      }
    }
  }

  // Subtitle bars inside box
  const barH = Math.max(1, Math.round(size * 0.095));
  const bar1Y = Math.round(size * 0.44);
  const bar2Y = Math.round(size * 0.60);
  const barLeft = Math.round(size * 0.27);
  const bar1Right = Math.round(size * 0.73);
  const bar2Right = Math.round(size * 0.60);

  for (let y = bar1Y; y < bar1Y + barH; y++) {
    for (let x = barLeft; x < bar1Right; x++) {
      setPixel(x, y, 255, 255, 255, 255);
    }
  }
  for (let y = bar2Y; y < bar2Y + barH; y++) {
    for (let x = barLeft; x < bar2Right; x++) {
      setPixel(x, y, 255, 255, 255, 225);
    }
  }

  return encodePng(size, size, rgba);
}

for (const size of [16, 48, 128]) {
  const png = drawIcon(size);
  fs.writeFileSync(path.join(outDir, `icon${size}.png`), png);
}
console.log('[icons] Generated 16/48/128 PNG icons in public/icons');
