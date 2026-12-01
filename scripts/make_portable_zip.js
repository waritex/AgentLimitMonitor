const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version;

function resolve7za() {
  try {
    const { path7za } = require('7zip-bin');
    if (path7za && fs.existsSync(path7za)) {
      return path7za;
    }
  } catch (_) {}

  try {
    execFileSync('7z', ['-h'], { stdio: 'ignore' });
    return '7z';
  } catch (_) {}

  return null;
}

function createPortableArchivesWin() {
  const unpackedDir = path.join(distDir, 'win-unpacked');
  if (!fs.existsSync(unpackedDir)) {
    console.warn('[PortableArchive] dist/win-unpacked not found, skipping portable archives.');
    return;
  }

  const stagingDir = path.join(distDir, '.portable-staging');
  const out7z = path.join(distDir, `AgentLimitsMonitor-${version}-win-x64-portable.7z`);
  const outZip = path.join(distDir, `AgentLimitsMonitor-${version}-win-x64-portable.zip`);

  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.cpSync(unpackedDir, stagingDir, { recursive: true });
  fs.writeFileSync(path.join(stagingDir, '.portable'), '', 'utf8');

  try {
    if (fs.existsSync(out7z)) fs.unlinkSync(out7z);
    if (fs.existsSync(outZip)) fs.unlinkSync(outZip);

    const bin7za = resolve7za();
    if (bin7za) {
      execFileSync(
        bin7za,
        ['a', '-t7z', '-mx=9', '-m0=lzma2', '-mmt=on', out7z, '.'],
        { cwd: stagingDir, stdio: 'inherit' }
      );
      console.log('[PortableArchive] Created:', out7z);

      execFileSync(
        bin7za,
        ['a', '-tzip', '-mx=9', '-mmt=on', outZip, '.'],
        { cwd: stagingDir, stdio: 'inherit' }
      );
      console.log('[PortableArchive] Created:', outZip);
    } else {
      console.warn('[PortableArchive] 7za not found; falling back to PowerShell Compress-Archive for .zip only.');
      execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Compress-Archive -Path "${stagingDir}\\*" -DestinationPath "${outZip}" -CompressionLevel Optimal -Force`
        ],
        { stdio: 'inherit' }
      );
      console.log('[PortableArchive] Created:', outZip);
    }
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

function writeChecksums() {
  if (!fs.existsSync(distDir)) return;
  const exts = ['.exe', '.zip', '.7z', '.dmg', '.AppImage', '.deb', '.tar.gz', '.tar.xz'];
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
  createPortableArchivesWin();
}
writeChecksums();
