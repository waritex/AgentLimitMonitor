const fs = require('fs');
const zlib = require('zlib');
const path = require('path');

function createSolidPng(r, g, b, a = 255, size = 32) {
  const width = size;
  const height = size;
  
  // Create uncompressed raw image data (filter byte 0 per scanline)
  const rowSize = 1 + width * 4;
  const rawData = Buffer.alloc(rowSize * height);
  
  const radius = size / 2 - 2;
  const center = size / 2;
  
  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowSize;
    rawData[rowOffset] = 0; // Filter type 0 (None)
    for (let x = 0; x < width; x++) {
      const pxOffset = rowOffset + 1 + x * 4;
      const dist = Math.sqrt((x - center) ** 2 + (y - center) ** 2);
      if (dist <= radius) {
        // Inner circle
        rawData[pxOffset] = r;
        rawData[pxOffset + 1] = g;
        rawData[pxOffset + 2] = b;
        rawData[pxOffset + 3] = a;
      } else if (dist <= radius + 1) {
        // Anti-aliased border
        const alpha = Math.max(0, Math.min(255, Math.round((radius + 1 - dist) * 255)));
        rawData[pxOffset] = r;
        rawData[pxOffset + 1] = g;
        rawData[pxOffset + 2] = b;
        rawData[pxOffset + 3] = alpha;
      } else {
        // Transparent
        rawData[pxOffset] = 0;
        rawData[pxOffset + 1] = 0;
        rawData[pxOffset + 2] = 0;
        rawData[pxOffset + 3] = 0;
      }
    }
  }

  const deflated = zlib.deflateSync(rawData);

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

  function makeChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    const toCrc = Buffer.concat([typeBuf, data]);
    crcBuf.writeUInt32BE(crc32(toCrc), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const ihdrChunk = makeChunk('IHDR', ihdr);
  const idatChunk = makeChunk('IDAT', deflated);
  const iendChunk = makeChunk('IEND', Buffer.alloc(0));

  return Buffer.concat([signature, ihdrChunk, idatChunk, iendChunk]);
}

const assetsDir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

// Green (Healthy)
fs.writeFileSync(path.join(assetsDir, 'tray-green.png'), createSolidPng(16, 185, 129));
// Yellow (Warning)
fs.writeFileSync(path.join(assetsDir, 'tray-yellow.png'), createSolidPng(245, 158, 11));
// Red (Danger)
fs.writeFileSync(path.join(assetsDir, 'tray-red.png'), createSolidPng(239, 68, 68));
// Blue / Purple (Main App Icon)
fs.writeFileSync(path.join(assetsDir, 'app-icon.png'), createSolidPng(99, 102, 241, 255, 64));

console.log('Icons generated successfully in', assetsDir);
