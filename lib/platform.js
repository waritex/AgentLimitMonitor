const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, execFileSync } = require('child_process');

let pathHydrated = false;

function hydrateGuiPath() {
  if (pathHydrated || process.platform === 'win32') {
    pathHydrated = true;
    return;
  }
  pathHydrated = true;

  const home = os.homedir();
  const fallbackDirs = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.local', 'share', 'mise', 'shims')
  ];

  let shellPathEntries = [];
  try {
    const shell = process.env.SHELL || '/bin/sh';
    const out = execFileSync(shell, ['-ilc', 'printf "__ALM_PATH__%s__ALM_PATH__" "$PATH"'], {
      timeout: 2000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const match = out.match(/__ALM_PATH__(.*?)__ALM_PATH__/s);
    if (match && match[1]) {
      shellPathEntries = match[1].split(path.delimiter).filter(Boolean);
    }
  } catch (_) {}

  const existingEntries = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const merged = [];
  const seen = new Set();

  for (const dir of [...shellPathEntries, ...existingEntries, ...fallbackDirs]) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }

  process.env.PATH = merged.join(path.delimiter);
}

function isFileSafe(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch (_) {
    return false;
  }
}

function findBinary(name, extraCandidates = []) {
  for (const candidate of extraCandidates) {
    if (candidate && isFileSafe(candidate)) {
      return candidate;
    }
  }

  try {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(locator, [name], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const lines = out
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(p => p && isFileSafe(p));

    if (lines.length > 0) {
      if (process.platform === 'win32') {
        // Prefer .exe or .cmd over extensionless POSIX shell shims on Windows
        const preferred = lines.find(p => /\.(exe|cmd|bat)$/i.test(p));
        return preferred || lines[0];
      }
      return lines[0];
    }
  } catch (_) {}

  return null;
}

function execFileAsync(bin, args = [], opts = {}) {
  return new Promise((resolve, reject) => {
    let targetBin = bin;
    let targetArgs = Array.isArray(args) ? [...args] : [];

    if (process.platform === 'win32') {
      // Resolve bare command names so npm .cmd shims run via cmd.exe without shell string interpolation
      if (!/[\\/]/.test(targetBin) && !/\.(exe|cmd|bat|com)$/i.test(targetBin)) {
        const resolved = findBinary(targetBin);
        if (resolved) targetBin = resolved;
      } else if (/[\\/]/.test(targetBin) && !/\.(exe|cmd|bat|com)$/i.test(targetBin)) {
        // Upgrade stale extensionless POSIX npm shims (e.g. .../opencode) to .cmd/.exe if present
        for (const ext of ['.cmd', '.exe', '.bat']) {
          if (isFileSafe(targetBin + ext)) {
            targetBin = targetBin + ext;
            break;
          }
        }
      }
      if (/\.(cmd|bat)$/i.test(targetBin)) {
        targetArgs = ['/d', '/s', '/c', targetBin, ...targetArgs];
        targetBin = process.env.ComSpec || 'cmd.exe';
      }
    }

    execFile(
      targetBin,
      targetArgs,
      {
        timeout: opts.timeout ?? 8000,
        maxBuffer: opts.maxBuffer ?? 2 * 1024 * 1024,
        windowsHide: true,
        env: opts.env || process.env,
        cwd: opts.cwd
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      }
    );
  });
}

function isValidProfileName(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9._-]+$/.test(name);
}

module.exports = {
  hydrateGuiPath,
  findBinary,
  execFileAsync,
  isFileSafe,
  isValidProfileName
};
