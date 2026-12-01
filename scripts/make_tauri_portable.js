const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist-tauri');
const tauriTargetRelease = path.join(rootDir, 'src-tauri', 'target', 'release');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version;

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

function packageWin() {
  const exeSrc = path.join(tauriTargetRelease, 'agent-limits-monitor.exe');
  if (!fs.existsSync(exeSrc)) {
    throw new Error(`Missing release binary: ${exeSrc}`);
  }

  fs.mkdirSync(distDir, { recursive: true });

  const portableExe = path.join(distDir, `AgentLimitsMonitor-${version}-win-x64-portable.exe`);
  fs.copyFileSync(exeSrc, portableExe);
  console.log('[TauriPortable] Created:', portableExe);

  const nsisDir = path.join(tauriTargetRelease, 'bundle', 'nsis');
  if (fs.existsSync(nsisDir)) {
    const setupFile = fs.readdirSync(nsisDir).find(f => f.endsWith('-setup.exe') || f.endsWith('.exe'));
    if (setupFile) {
      const setupOut = path.join(distDir, `AgentLimitsMonitor-Setup-${version}-win-x64.exe`);
      fs.copyFileSync(path.join(nsisDir, setupFile), setupOut);
      console.log('[TauriPortable] Copied NSIS setup:', setupOut);
    }
  }

  const stagingDir = path.join(distDir, '.portable-staging');
  const outZip = path.join(distDir, `AgentLimitsMonitor-${version}-win-x64-portable.zip`);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  fs.copyFileSync(exeSrc, path.join(stagingDir, 'Agent Limits Monitor.exe'));
  fs.writeFileSync(path.join(stagingDir, '.portable'), '', 'utf8');

  try {
    if (fs.existsSync(outZip)) fs.unlinkSync(outZip);
    const bin7za = resolve7za();
    if (bin7za) {
      execFileSync(bin7za, ['a', '-tzip', '-mx=9', '-mmt=on', outZip, '.'], {
        cwd: stagingDir,
        stdio: 'inherit'
      });
    } else {
      execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Compress-Archive -Path "${stagingDir}\\*" -DestinationPath "${outZip}" -CompressionLevel Optimal -Force`
        ],
        { stdio: 'inherit' }
      );
    }
    console.log('[TauriPortable] Created:', outZip);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

function writeChecksums() {
  if (!fs.existsSync(distDir)) return;
  const exts = ['.exe', '.zip', '.7z', '.dmg', '.AppImage', '.deb', '.tar.xz'];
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
    console.log('[Checksums] Wrote dist-tauri/SHA256SUMS.txt');
  }
}

if (process.platform === 'win32') {
  packageWin();
}
writeChecksums();
