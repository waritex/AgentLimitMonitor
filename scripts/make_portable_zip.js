const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version;

function createPortableZipWin() {
  const unpackedDir = path.join(distDir, 'win-unpacked');
  if (!fs.existsSync(unpackedDir)) {
    console.warn('[PortableZip] dist/win-unpacked not found, skipping portable zip.');
    return;
  }

  const stagingDir = path.join(distDir, '.portable-staging');
  const outZip = path.join(distDir, `AgentLimitsMonitor-${version}-win-x64-portable.zip`);

  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.cpSync(unpackedDir, stagingDir, { recursive: true });
  fs.writeFileSync(path.join(stagingDir, '.portable'), '', 'utf8');

  if (fs.existsSync(outZip)) fs.unlinkSync(outZip);

  execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path "${stagingDir}\\*" -DestinationPath "${outZip}" -Force`
    ],
    { stdio: 'inherit' }
  );

  fs.rmSync(stagingDir, { recursive: true, force: true });
  console.log('[PortableZip] Created:', outZip);
}

function writeChecksums() {
  if (!fs.existsSync(distDir)) return;
  const exts = ['.exe', '.zip', '.dmg', '.AppImage', '.deb', '.tar.gz'];
  const files = fs.readdirSync(distDir)
    .filter(f => exts.some(ext => f.endsWith(ext)))
    .sort();

  const lines = [];
  for (const file of files) {
    const full = path.join(distDir, file);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    lines.push(`${hash}  ${file}`);
  }
  if (lines.length > 0) {
    fs.writeFileSync(path.join(distDir, 'SHA256SUMS.txt'), lines.join('\n') + '\n', 'utf8');
    console.log('[Checksums] Wrote dist/SHA256SUMS.txt');
  }
}

if (process.platform === 'win32') {
  createPortableZipWin();
}
writeChecksums();
