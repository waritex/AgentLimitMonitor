const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const unpackedDir = path.join(distDir, 'win-unpacked');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version;

function dirSizeBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += dirSizeBytes(full);
    } else if (entry.isFile()) {
      total += fs.statSync(full).size;
    }
  }
  return total;
}

function toMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2);
}

function readAsarManifest(asarPath) {
  const buf = fs.readFileSync(asarPath);
  const headerSize = buf.readUInt32LE(12);
  const header = JSON.parse(buf.slice(16, 16 + headerSize).toString('utf8'));
  const files = [];
  function walk(node, prefix = '') {
    if (node.files) {
      for (const [name, child] of Object.entries(node.files)) {
        walk(child, prefix ? `${prefix}/${name}` : name);
      }
    } else {
      files.push({ path: prefix, size: node.size || 0 });
    }
  }
  walk(header);
  return files;
}

function resolve7za() {
  try {
    const { path7za } = require('7zip-bin');
    if (path7za && fs.existsSync(path7za)) return path7za;
  } catch (_) {}
  try {
    execFileSync('7z', ['-h'], { stdio: 'ignore' });
    return '7z';
  } catch (_) {}
  return null;
}

function assertArchiveHasPortableMarker(archivePath, bin7za) {
  const out = execFileSync(bin7za, ['l', '-slt', archivePath], { encoding: 'utf8' });
  const hasMarker = /^Path = \.portable$/m.test(out);
  assert(hasMarker, `Expected .portable marker at root of ${path.basename(archivePath)}`);
}

function run() {
  assert(fs.existsSync(unpackedDir), `Missing ${unpackedDir}. Run "npm run dist:win" first.`);

  // 1. ASAR audit
  const asarPath = path.join(unpackedDir, 'resources', 'app.asar');
  assert(fs.existsSync(asarPath), `Missing ${asarPath}`);
  const asarSize = fs.statSync(asarPath).size;
  assert(asarSize < 2 * 1024 * 1024, `app.asar (${toMB(asarSize)} MB) exceeds 2.00 MB budget`);

  const asarFiles = readAsarManifest(asarPath);
  const asarPaths = new Set(asarFiles.map(f => f.path));
  assert(asarPaths.has('node_modules/sql.js/dist/sql-wasm.js'), 'Missing sql-wasm.js in app.asar');
  assert(asarPaths.has('node_modules/sql.js/dist/sql-wasm.wasm'), 'Missing sql-wasm.wasm in app.asar');

  for (const f of asarFiles) {
    if (f.path.startsWith('node_modules/sql.js/dist/')) {
      assert(!/debug|sql-asm|browser|inline|\.zip$/i.test(f.path), `Unexpected bloated sql.js file in app.asar: ${f.path}`);
    }
    assert(!/^(config\.json|screenshot_.*\.png|Tasks\/)|\.log$/i.test(f.path), `Unexpected leak in app.asar: ${f.path}`);
  }

  // 2. Locales audit
  const localesDir = path.join(unpackedDir, 'locales');
  assert(fs.existsSync(localesDir), `Missing ${localesDir}`);
  const pakFiles = fs.readdirSync(localesDir).filter(f => f.endsWith('.pak'));
  assert.deepStrictEqual(pakFiles, ['en-US.pak'], `Expected only en-US.pak in locales/, got: ${pakFiles.join(', ')}`);
  const localesSize = dirSizeBytes(localesDir);
  assert(localesSize < 2 * 1024 * 1024, `locales/ (${toMB(localesSize)} MB) exceeds 2.00 MB budget`);

  // 3. Portable isolation audit
  assert(!fs.existsSync(path.join(unpackedDir, '.portable')), 'dist/win-unpacked must NOT contain .portable (contaminates NSIS installer)');

  const portable7z = path.join(distDir, `AgentLimitsMonitor-${version}-win-x64-portable.7z`);
  const portableZip = path.join(distDir, `AgentLimitsMonitor-${version}-win-x64-portable.zip`);
  const portableExe = path.join(distDir, `AgentLimitsMonitor-${version}-win-x64-portable.exe`);
  const setupExe = path.join(distDir, `AgentLimitsMonitor-Setup-${version}-win-x64.exe`);

  assert(fs.existsSync(portable7z), `Missing ${portable7z}`);
  assert(fs.existsSync(portableZip), `Missing ${portableZip}`);
  assert(fs.existsSync(portableExe), `Missing ${portableExe}`);
  assert(fs.existsSync(setupExe), `Missing ${setupExe}`);

  const bin7za = resolve7za();
  assert(bin7za, '7za binary not found to verify portable archives');
  assertArchiveHasPortableMarker(portable7z, bin7za);
  assertArchiveHasPortableMarker(portableZip, bin7za);

  // 4. Size budget & summary
  const unpackedSize = dirSizeBytes(unpackedDir);
  const portable7zSize = fs.statSync(portable7z).size;
  const portableZipSize = fs.statSync(portableZip).size;
  const portableExeSize = fs.statSync(portableExe).size;
  const setupExeSize = fs.statSync(setupExe).size;

  assert(portable7zSize < 95 * 1024 * 1024, `portable.7z (${toMB(portable7zSize)} MB) exceeds 95.00 MB budget`);

  console.log('\n=== Tier 1 Bundle Size Audit ===');
  console.table([
    { Artifact: 'dist/win-unpacked (total)', 'Size (MB)': toMB(unpackedSize), Files: asarFiles.length + ' in ASAR' },
    { Artifact: 'resources/app.asar', 'Size (MB)': toMB(asarSize), Files: asarFiles.length },
    { Artifact: 'locales/', 'Size (MB)': toMB(localesSize), Files: pakFiles.join(', ') },
    { Artifact: path.basename(portable7z), 'Size (MB)': toMB(portable7zSize), Files: 'LZMA2 -mx=9 + .portable' },
    { Artifact: path.basename(portableExe), 'Size (MB)': toMB(portableExeSize), Files: 'Self-extracting' },
    { Artifact: path.basename(setupExe), 'Size (MB)': toMB(setupExeSize), Files: 'NSIS max compression' },
    { Artifact: path.basename(portableZip), 'Size (MB)': toMB(portableZipSize), Files: '7za DEFLATE + .portable' }
  ]);
  console.log('ALL BUNDLE SIZE CHECKS PASSED');
}

run();
