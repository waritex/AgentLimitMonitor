const fs = require('fs');
const zlib = require('zlib');
const path = require('path');

function crc32(buf) {
  let crc = -1;
  for (let i = 0; i < buf.length; i++) {
    let byte = buf[i];
    for (let j = 0; j < 8; j++) {
      if ((crc ^ byte) & 1) {
        crc = (crc >>> 1) ^ 0xedb88320;
      } else {
        crc = crc >>> 1;
      }
      byte = byte >>> 1;
    }
  }
  return (crc ^ -1) >>> 0;
}

function encodePng(width, height, rgbaBuffer) {
  const rowSize = 1 + width * 4;
  const rawData = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const srcOffset = y * width * 4;
    const dstOffset = y * rowSize;
    rawData[dstOffset] = 0; // Filter type 0 (None)
    rgbaBuffer.copy(rawData, dstOffset + 1, srcOffset, srcOffset + width * 4);
  }

  const deflated = zlib.deflateSync(rawData, { level: 9 });

  function makeChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', deflated),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function createSolidPng(r, g, b, a = 255, size = 32) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = size / 2 - Math.max(1.5, size * 0.06);
  const center = (size - 1) / 2;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dist = Math.hypot(x - center, y - center);
      if (dist <= radius) {
        rgba[idx] = r;
        rgba[idx + 1] = g;
        rgba[idx + 2] = b;
        rgba[idx + 3] = a;
      } else if (dist <= radius + 1) {
        const alpha = Math.max(0, Math.min(255, Math.round((radius + 1 - dist) * a)));
        rgba[idx] = r;
        rgba[idx + 1] = g;
        rgba[idx + 2] = b;
        rgba[idx + 3] = alpha;
      }
    }
  }

  return encodePng(size, size, rgba);
}

function createAppIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const pad = size * 0.06;
  const cornerR = size * 0.22;
  const half = size / 2;
  const boxHalf = half - pad - cornerR;

  const ringR = size * 0.27;
  const ringThick = Math.max(1.5, size * 0.075);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const idx = (y * size + x) * 4;

      // Signed distance to rounded rectangle
      const dx = Math.max(Math.abs(px - half) - boxHalf, 0);
      const dy = Math.max(Math.abs(py - half) - boxHalf, 0);
      const sd = Math.hypot(dx, dy) - cornerR;

      if (sd > 1.0) continue;
      const edgeAlpha = sd <= 0 ? 1.0 : Math.max(0, 1.0 - sd);

      // Subtle indigo-to-violet gradient background
      const t = (px + py) / (2 * size);
      let r = Math.round(79 + t * 40);
      let g = Math.round(70 + t * 32);
      let b = Math.round(229 + t * 18);

      // Draw inner gauge ring + status dot
      const distCenter = Math.hypot(px - half, py - half);
      const ringDist = Math.abs(distCenter - ringR);
      if (ringDist < ringThick * 0.5 + 0.8) {
        const ringAlpha = ringDist <= ringThick * 0.5
          ? 1.0
          : Math.max(0, 1.0 - (ringDist - ringThick * 0.5) / 0.8);
        // Emerald arc on top/right, crisp white on rest
        const angle = Math.atan2(py - half, px - half); // -PI..PI
        const isAccent = angle > -Math.PI * 0.75 && angle < Math.PI * 0.25;
        const fr = isAccent ? 16 : 240;
        const fg = isAccent ? 215 : 244;
        const fb = isAccent ? 145 : 255;
        r = Math.round(r * (1 - ringAlpha) + fr * ringAlpha);
        g = Math.round(g * (1 - ringAlpha) + fg * ringAlpha);
        b = Math.round(b * (1 - ringAlpha) + fb * ringAlpha);
      }

      // Center pulse dot
      const dotR = size * 0.085;
      if (distCenter < dotR + 0.8) {
        const dotAlpha = distCenter <= dotR ? 1.0 : Math.max(0, 1.0 - (distCenter - dotR) / 0.8);
        r = Math.round(r * (1 - dotAlpha) + 255 * dotAlpha);
        g = Math.round(g * (1 - dotAlpha) + 255 * dotAlpha);
        b = Math.round(b * (1 - dotAlpha) + 255 * dotAlpha);
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = Math.round(255 * edgeAlpha);
    }
  }

  return encodePng(size, size, rgba);
}

function buildMultiResIco(sizes) {
  const frames = sizes.map(s => ({ size: s, png: createAppIconPng(s) }));
  const headerSize = 6;
  const entrySize = 16;
  let offset = headerSize + entrySize * frames.length;

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type: 1 = ICO
  header.writeUInt16LE(frames.length, 4);

  const entries = [];
  for (const frame of frames) {
    const entry = Buffer.alloc(entrySize);
    entry[0] = frame.size >= 256 ? 0 : frame.size;
    entry[1] = frame.size >= 256 ? 0 : frame.size;
    entry[2] = 0; // Palette
    entry[3] = 0; // Reserved
    entry.writeUInt16LE(1, 4); // Color planes
    entry.writeUInt16LE(32, 6); // Bits per pixel
    entry.writeUInt32LE(frame.png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += frame.png.length;
  }

  return Buffer.concat([header, ...entries, ...frames.map(f => f.png)]);
}

const assetsDir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

// Tray status icons (32x32)
fs.writeFileSync(path.join(assetsDir, 'tray-green.png'), createSolidPng(16, 185, 129, 255, 32));
fs.writeFileSync(path.join(assetsDir, 'tray-yellow.png'), createSolidPng(245, 158, 11, 255, 32));
fs.writeFileSync(path.join(assetsDir, 'tray-red.png'), createSolidPng(239, 68, 68, 255, 32));

// High-res PNG app icon (512x512 for Linux & macOS auto-icns)
fs.writeFileSync(path.join(assetsDir, 'app-icon.png'), createAppIconPng(512));

// Multi-resolution Windows ICO (16, 24, 32, 48, 64, 128, 256)
fs.writeFileSync(path.join(assetsDir, 'app-icon.ico'), buildMultiResIco([16, 24, 32, 48, 64, 128, 256]));

console.log('Icons generated successfully in', assetsDir);
