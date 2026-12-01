const fs = require('fs');
const path = require('path');
const os = require('os');

const APP_DIR_NAME = 'AgentLimitsMonitor';

function isWritableDir(dirPath) {
  try {
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function getExecutableDir() {
  if (process.env.APPIMAGE) {
    return path.dirname(process.env.APPIMAGE);
  }
  const exeDir = path.dirname(process.execPath);
  if (process.platform === 'darwin' && /[\\/]Contents[\\/]MacOS$/i.test(exeDir)) {
    return path.resolve(exeDir, '..', '..', '..');
  }
  return exeDir;
}

function hasPortableMarkerAtExe() {
  const exeDir = getExecutableDir();
  const hasMarker =
    fs.existsSync(path.join(exeDir, '.portable')) ||
    fs.existsSync(path.join(exeDir, 'data'));
  return hasMarker && isWritableDir(exeDir);
}

function isPortableMode() {
  if (process.env.AGENT_MONITOR_DATA_DIR && process.env.AGENT_MONITOR_DATA_DIR.trim()) {
    return true;
  }
  if (process.env.PORTABLE_EXECUTABLE_DIR && process.env.PORTABLE_EXECUTABLE_DIR.trim()) {
    return true;
  }
  return hasPortableMarkerAtExe();
}

function getDataDir() {
  if (process.env.AGENT_MONITOR_DATA_DIR && process.env.AGENT_MONITOR_DATA_DIR.trim()) {
    return path.resolve(process.env.AGENT_MONITOR_DATA_DIR.trim());
  }
  if (process.env.PORTABLE_EXECUTABLE_DIR && process.env.PORTABLE_EXECUTABLE_DIR.trim()) {
    return path.join(process.env.PORTABLE_EXECUTABLE_DIR.trim(), 'data');
  }
  if (hasPortableMarkerAtExe()) {
    return path.join(getExecutableDir(), 'data');
  }

  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, APP_DIR_NAME);
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', APP_DIR_NAME);
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdgConfig, APP_DIR_NAME);
}

function getConfigPath() {
  return path.join(getDataDir(), 'config.json');
}

function ensureConfigMigrated(targetPath = getConfigPath()) {
  if (fs.existsSync(targetPath)) return;
  if (__dirname.includes('app.asar')) return;

  const legacyPath = path.join(__dirname, '..', 'config.json');
  if (path.resolve(legacyPath) === path.resolve(targetPath)) return;
  if (!fs.existsSync(legacyPath)) return;

  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(legacyPath, targetPath);
  } catch (err) {
    console.warn('[Paths] Legacy config migration skipped:', err.message);
  }
}

function readConfig(defaultVal = {}, customPath = null) {
  const targetPath = customPath || getConfigPath();
  if (!customPath) {
    ensureConfigMigrated(targetPath);
  }
  try {
    if (fs.existsSync(targetPath)) {
      const raw = fs.readFileSync(targetPath, 'utf8');
      return JSON.parse(raw);
    }
  } catch (_) {}
  return defaultVal;
}

function writeConfig(cfg, customPath = null) {
  const targetPath = customPath || getConfigPath();
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify(cfg, null, 2);
  const tmpPath = `${targetPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (_) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {}
    fs.writeFileSync(targetPath, payload, 'utf8');
  }
}

function getAntigravityVscdbPath() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb');
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdgConfig, 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb');
}

function getOpenCodeDbPath() {
  const home = os.homedir();
  const xdgData = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const primary = path.join(xdgData, 'opencode', 'opencode.db-wal');
  if (process.platform === 'darwin' && !fs.existsSync(primary)) {
    const macAlt = path.join(home, 'Library', 'Application Support', 'opencode', 'opencode.db-wal');
    if (fs.existsSync(macAlt)) return macAlt;
  }
  return primary;
}

function getAgyDockerShimPath(profileName) {
  const binDir = path.join(os.homedir(), '.agy-docker', 'bin');
  const candidates = process.platform === 'win32'
    ? [`${profileName}.cmd`, `${profileName}.exe`, profileName]
    : [profileName, `${profileName}.sh`];

  for (const name of candidates) {
    const full = path.join(binDir, name);
    if (fs.existsSync(full)) return full;
  }
  return path.join(binDir, candidates[0]);
}

function resolveAssetPath(filename) {
  const normal = path.join(__dirname, '..', 'assets', filename);
  if (normal.includes('app.asar') && !normal.includes('app.asar.unpacked')) {
    const unpacked = normal.replace('app.asar', 'app.asar.unpacked');
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return normal;
}

module.exports = {
  APP_DIR_NAME,
  isPortableMode,
  getDataDir,
  getConfigPath,
  ensureConfigMigrated,
  readConfig,
  writeConfig,
  getAntigravityVscdbPath,
  getOpenCodeDbPath,
  getAgyDockerShimPath,
  resolveAssetPath
};
