const fs = require('fs');
const { getAntigravityVscdbPath } = require('./paths');

let sqlJsPromise = null;

async function getSqlJs() {
  if (!sqlJsPromise) {
    const initSqlJs = require('sql.js');
    const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
    const wasmBinary = fs.readFileSync(wasmPath);
    sqlJsPromise = initSqlJs({ wasmBinary });
  }
  return sqlJsPromise;
}

function parseProto(buf, depth = 0) {
  let i = 0;
  const res = [];
  while (i < buf.length) {
    let shift = 0;
    let tag = 0;
    while (true) {
      if (i >= buf.length) return res;
      const byte = buf[i++];
      tag |= (byte & 0x7f) << shift;
      if (!(byte & 0x80)) break;
      shift += 7;
    }

    const fieldNum = tag >>> 3;
    const wireType = tag & 7;

    if (wireType === 0) {
      let val = 0n;
      let vShift = 0n;
      while (true) {
        if (i >= buf.length) break;
        const byte = BigInt(buf[i++]);
        val |= (byte & 0x7fn) << vShift;
        if (!(byte & 0x80n)) break;
        vShift += 7n;
      }
      res.push([fieldNum, 'varint', Number(val)]);
    } else if (wireType === 1) {
      const val = buf.subarray(i, i + 8);
      i += 8;
      res.push([fieldNum, '64bit', val]);
    } else if (wireType === 2) {
      let len = 0;
      let lShift = 0;
      while (true) {
        if (i >= buf.length) break;
        const byte = buf[i++];
        len |= (byte & 0x7f) << lShift;
        if (!(byte & 0x80)) break;
        lShift += 7;
      }
      const val = buf.subarray(i, i + len);
      i += len;
      let sub = null;
      if (depth < 4 && val.length > 2) {
        try {
          sub = parseProto(val, depth + 1);
        } catch (_) {}
      }
      res.push([fieldNum, 'bytes', val, sub]);
    } else if (wireType === 5) {
      let val = 0;
      if (i + 4 <= buf.length) {
        val = buf.readFloatLE(i);
      }
      i += 4;
      res.push([fieldNum, 'float32', val]);
    } else {
      break;
    }
  }
  return res;
}

async function readAgyStateQuota(vscdbPath = getAntigravityVscdbPath()) {
  if (!vscdbPath || !fs.existsSync(vscdbPath)) {
    return null;
  }

  let db = null;
  try {
    const SQL = await getSqlJs();
    const fileBuf = fs.readFileSync(vscdbPath);
    db = new SQL.Database(new Uint8Array(fileBuf));

    const stmt = db.prepare("SELECT value FROM ItemTable WHERE key = 'antigravityUnifiedStateSync.userStatus';");
    let rowVal = null;
    if (stmt.step()) {
      const row = stmt.get();
      rowVal = row && row[0] ? row[0] : null;
    }
    stmt.free();

    if (!rowVal) return null;

    const raw = Buffer.from(String(rowVal), 'base64').toString('latin1');
    const chunks = raw.match(/[A-Za-z0-9+/=]{40,}/g) || [];

    let targetBin = null;
    for (const chunk of chunks) {
      try {
        const decoded = Buffer.from(chunk, 'base64');
        const str = decoded.toString('latin1');
        if (str.includes('Google AI Pro') || str.includes('g1-pro-tier')) {
          targetBin = decoded;
          break;
        }
      } catch (_) {}
    }

    if (!targetBin) return null;

    const parsed = parseProto(targetBin);
    let tier = 'Google AI Pro';
    const models = [];

    for (const item of parsed) {
      if (item[0] === 36 && item[3]) {
        for (const sf of item[3]) {
          if (sf[0] === 2 && sf[1] === 'bytes') {
            try {
              const decodedTier = sf[2].toString('utf8');
              if (decodedTier) tier = decodedTier;
            } catch (_) {}
          }
        }
      } else if (item[0] === 33 && item[3]) {
        for (const s of item[3]) {
          if (s[0] === 1 && s[3]) {
            let mName = '';
            let mFrac = 1.0;
            let mReset = null;

            for (const mf of s[3]) {
              if (mf[0] === 1 && mf[1] === 'bytes') {
                try {
                  mName = mf[2].toString('utf8');
                } catch (_) {}
              } else if (mf[0] === 15 && mf[3]) {
                for (const qf of mf[3]) {
                  if (qf[0] === 1 && qf[1] === 'float32') {
                    mFrac = qf[2];
                  } else if (qf[0] === 2 && qf[3]) {
                    for (const tf of qf[3]) {
                      if (tf[0] === 1 && tf[1] === 'varint') {
                        mReset = tf[2];
                      }
                    }
                  }
                }
              }
            }

            if (mName && mName.toLowerCase().includes('gemini')) {
              models.push({
                name: mName,
                remainingFraction: mFrac,
                usedPercent: Math.max(0, Math.min(100, Math.round((1.0 - mFrac) * 100))),
                remainingPercent: Math.max(0, Math.min(100, Math.round(mFrac * 100))),
                resetTimestamp: mReset
              });
            }
          }
        }
      }
    }

    return { tier, models };
  } catch (err) {
    return { error: err.message };
  } finally {
    if (db) {
      try { db.close(); } catch (_) {}
    }
  }
}

module.exports = {
  readAgyStateQuota,
  parseProto
};
