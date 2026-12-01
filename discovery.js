const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { getConfigPath, readConfig, writeConfig, getAgyDockerShimPath } = require('./lib/paths');
const { findBinary } = require('./lib/platform');

function hasMacClaudeKeychain() {
  if (process.platform !== 'darwin') return false;
  try {
    const out = execFileSync(
      'security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const parsed = JSON.parse(out.trim());
    return !!(parsed.claudeAiOauth?.accessToken || parsed.accessToken);
  } catch (_) {
    return false;
  }
}

/**
 * Discover all supported AI coding agents and account profiles on this machine.
 * Returns discovery status, installation paths, and auth readiness for each account.
 */
function discoverAgents() {
  const home = os.homedir();
  const isWin = process.platform === 'win32';
  const localAppData = isWin ? (process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')) : null;
  const results = {};

  function testClaudeAuth(credsPath) {
    if (!fs.existsSync(credsPath)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      return !!(parsed.claudeAiOauth?.accessToken || parsed.accessToken);
    } catch (_) {
      return false;
    }
  }

  function testCodexAuth(authPath) {
    if (!fs.existsSync(authPath)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      return !!(parsed.tokens?.access_token || parsed.session);
    } catch (_) {
      return false;
    }
  }

  function testGrokAuth(authPath) {
    if (!fs.existsSync(authPath)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      for (const v of Object.values(parsed)) {
        if (v && (v.key || v.refresh_token)) return true;
      }
    } catch (_) {}
    return false;
  }

  // 1. Claude Code - Primary and Multi-Account Discovery
  const claudeBin = findBinary('claude', isWin
    ? [path.join(localAppData, 'Programs', 'claude', 'claude.exe')]
    : ['/opt/homebrew/bin/claude', '/usr/local/bin/claude', path.join(home, '.local', 'bin', 'claude')]);
  const primaryClaudeCreds = path.join(home, '.claude', '.credentials.json');
  const primaryClaudeAuth = testClaudeAuth(primaryClaudeCreds) || hasMacClaudeKeychain();

  results['claude-code'] = {
    id: 'claude-code',
    provider: 'claude-code',
    displayName: 'Claude Code',
    shortName: 'Claude',
    installed: !!(claudeBin || primaryClaudeAuth || fs.existsSync(path.join(home, '.claude'))),
    authenticated: primaryClaudeAuth,
    path: primaryClaudeCreds,
    details: primaryClaudeAuth ? 'Detected & Authenticated' : (claudeBin ? 'CLI installed (Needs login)' : 'Not found')
  };

  try {
    const entries = fs.readdirSync(home, { withFileTypes: true });
    entries
      .filter(e => e.isDirectory() && e.name.startsWith('.claude') && e.name !== '.claude')
      .forEach((dir, idx) => {
        const dirPath = path.join(home, dir.name);
        const credsPath = path.join(dirPath, '.credentials.json');
        if (fs.existsSync(credsPath)) {
          const isAuthed = testClaudeAuth(credsPath);
          const suffix = dir.name.replace('.claude-', '').replace('.claude', '');
          const label = dir.name === '.claude-second' ? 'Claude Code (2)' : `Claude (${suffix || idx + 2})`;
          const short = dir.name === '.claude-second' ? 'Claude 2' : `Cla ${suffix || idx + 2}`;
          const accountId = dir.name === '.claude-second' ? 'claude-code-2' : `claude-${suffix || idx + 2}`;

          results[accountId] = {
            id: accountId,
            provider: 'claude-code',
            displayName: label,
            shortName: short,
            installed: true,
            authenticated: isAuthed,
            path: credsPath,
            details: isAuthed ? `Profile ${dir.name} Authenticated` : `Found ${dir.name} (Needs auth)`
          };
        }
      });
  } catch (_) {}

  // 2. Codex CLI - Primary and Multi-Account Discovery
  const codexBin = findBinary('codex', isWin
    ? [path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')]
    : ['/opt/homebrew/bin/codex', '/usr/local/bin/codex', path.join(home, '.local', 'bin', 'codex')]);
  const primaryCodexAuthPath = path.join(home, '.codex', 'auth.json');
  const primaryCodexAuth = testCodexAuth(primaryCodexAuthPath);

  results['codex'] = {
    id: 'codex',
    provider: 'codex',
    displayName: 'Codex CLI',
    shortName: 'Codex',
    installed: !!(codexBin || fs.existsSync(path.join(home, '.codex'))),
    authenticated: primaryCodexAuth,
    path: primaryCodexAuthPath,
    details: primaryCodexAuth ? 'Detected & Authenticated' : (codexBin ? 'CLI installed (Needs auth)' : 'Not found')
  };

  try {
    const entries = fs.readdirSync(home, { withFileTypes: true });
    entries
      .filter(e => e.isDirectory() && e.name.startsWith('.codex') && e.name !== '.codex')
      .forEach((dir, idx) => {
        const dirPath = path.join(home, dir.name);
        const authPath = path.join(dirPath, 'auth.json');
        if (fs.existsSync(authPath)) {
          const isAuthed = testCodexAuth(authPath);
          const suffix = dir.name.replace('.codex-', '').replace('.codex', '');
          const label = dir.name === '.codex-second' ? 'Codex CLI (2)' : `Codex (${suffix || idx + 2})`;
          const short = dir.name === '.codex-second' ? 'Codex 2' : `Cod ${suffix || idx + 2}`;
          const accountId = dir.name === '.codex-second' ? 'codex-2' : `codex-${suffix || idx + 2}`;

          results[accountId] = {
            id: accountId,
            provider: 'codex',
            displayName: label,
            shortName: short,
            installed: true,
            authenticated: isAuthed,
            path: authPath,
            details: isAuthed ? `Profile ${dir.name} Authenticated` : `Found ${dir.name} (Needs auth)`
          };
        }
      });
  } catch (_) {}

  // 3. Grok (xAI) - Primary and Multi-Account Discovery
  const grokBin = findBinary('grok', isWin
    ? [path.join(home, '.grok', 'bin', 'grok.exe')]
    : [path.join(home, '.grok', 'bin', 'grok'), '/opt/homebrew/bin/grok', '/usr/local/bin/grok']);
  const grokAuthPath = path.join(home, '.grok', 'auth.json');
  const grokHasAuth = testGrokAuth(grokAuthPath);

  results['grok'] = {
    id: 'grok',
    provider: 'grok',
    displayName: 'Grok (xAI)',
    shortName: 'Grok',
    installed: !!(grokBin || fs.existsSync(path.join(home, '.grok'))),
    authenticated: grokHasAuth,
    path: grokAuthPath,
    details: grokHasAuth ? 'Detected & Authenticated' : (grokBin ? 'CLI installed (Needs login)' : 'Not found')
  };

  try {
    const entries = fs.readdirSync(home, { withFileTypes: true });
    entries
      .filter(e => e.isDirectory() && e.name.startsWith('.grok') && e.name !== '.grok')
      .forEach((dir, idx) => {
        const dirPath = path.join(home, dir.name);
        const authPath = path.join(dirPath, 'auth.json');
        if (fs.existsSync(authPath)) {
          const isAuthed = testGrokAuth(authPath);
          const suffix = dir.name.replace('.grok-', '').replace('.grok', '');
          const label = `Grok (${suffix || idx + 2})`;
          const short = `Grok ${suffix || idx + 2}`;
          const accountId = `grok-${suffix || idx + 2}`;

          results[accountId] = {
            id: accountId,
            provider: 'grok',
            displayName: label,
            shortName: short,
            installed: true,
            authenticated: isAuthed,
            path: authPath,
            details: isAuthed ? `Profile ${dir.name} Authenticated` : `Found ${dir.name} (Needs auth)`
          };
        }
      });
  } catch (_) {}

  // 4. Muse Code CLI
  const museBin = findBinary('muse', isWin
    ? [path.join(localAppData, 'Programs', 'muse', 'muse.cmd')]
    : ['/opt/homebrew/bin/muse', '/usr/local/bin/muse', path.join(home, '.local', 'bin', 'muse')]);
  const museInstalled = !!museBin;

  results['muse'] = {
    id: 'muse',
    provider: 'muse',
    displayName: 'Muse Code CLI',
    shortName: 'Muse',
    installed: museInstalled,
    authenticated: museInstalled,
    path: museBin,
    details: museInstalled ? 'Detected & Ready' : 'Not found'
  };

  // 5. OpenCode-Go
  const opencodeBin = findBinary('opencode', isWin
    ? []
    : ['/opt/homebrew/bin/opencode', '/usr/local/bin/opencode', path.join(home, '.local', 'bin', 'opencode')]);
  const opencodeInstalled = !!opencodeBin;

  results['opencode-go'] = {
    id: 'opencode-go',
    provider: 'opencode-go',
    displayName: 'OpenCode-Go',
    shortName: 'OpenCode',
    installed: opencodeInstalled,
    authenticated: opencodeInstalled,
    path: opencodeBin,
    details: opencodeInstalled ? 'Detected & Ready' : 'Not found'
  };

  // 6. AGY (Google Antigravity - Primary Host)
  const agyBin = findBinary('agy', isWin
    ? [path.join(localAppData, 'agy', 'bin', 'agy.exe')]
    : ['/opt/homebrew/bin/agy', '/usr/local/bin/agy', path.join(home, '.local', 'bin', 'agy')]);
  const geminiDir = path.join(home, '.gemini');
  const agyInstalled = !!(agyBin || fs.existsSync(geminiDir));

  results['agy'] = {
    id: 'agy',
    provider: 'agy',
    displayName: 'AGY (Google Antigravity)',
    shortName: 'AGY',
    installed: agyInstalled,
    authenticated: agyInstalled,
    path: agyBin || (fs.existsSync(geminiDir) ? geminiDir : null),
    details: agyInstalled ? 'Detected & Active' : 'Not found'
  };

  // 6b. AGY Docker Profiles (e.g. agy2, agy3)
  const agyDockerDir = path.join(home, '.agy-docker');
  const agyProfilesDir = path.join(agyDockerDir, 'profiles');

  if (fs.existsSync(agyProfilesDir)) {
    try {
      const profileFiles = fs.readdirSync(agyProfilesDir).filter(f => f.endsWith('.json'));
      for (const pFile of profileFiles) {
        const profileName = pFile.replace('.json', '');
        const pPath = path.join(agyProfilesDir, pFile);
        const shimPath = getAgyDockerShimPath(profileName);
        const hasShim = fs.existsSync(shimPath);
        const accountId = profileName === 'agy2' ? 'agy-2' : profileName;
        const numMatch = profileName.match(/(\d+)$/);
        const num = numMatch ? numMatch[1] : '2';

        results[accountId] = {
          id: accountId,
          provider: 'agy',
          displayName: `AGY (${num} - Docker)`,
          shortName: `AGY ${num}`,
          installed: true,
          authenticated: true,
          dockerProfile: profileName,
          path: hasShim ? shimPath : null,
          details: `Docker Profile (${profileName})`
        };
      }
    } catch (_) {}
  }

  return results;
}

/**
 * Sync discovered agents and accounts with user config.
 * Automatically adds detected accounts (including secondary/work profiles),
 * enables available accounts, and preserves custom ordering and labels.
 */
function syncDiscoveredConfig(configPath = getConfigPath()) {
  const defaultCfg = {
    displayMode: 'remaining',
    pinMode: 'normal',
    refreshInterval: 3,
    accounts: [],
    order: [],
    visibility: {},
    onlyGeminiForAgy: true
  };

  let config = { ...defaultCfg, ...readConfig({}, configPath) };

  const discovered = discoverAgents();

  if (!Array.isArray(config.accounts)) {
    config.accounts = [];
  }
  if (!config.visibility) config.visibility = {};
  if (!Array.isArray(config.order)) config.order = [];

  const existingAccountIds = new Set(config.accounts.map(a => a.id));

  for (const [accountId, disc] of Object.entries(discovered)) {
    if (!existingAccountIds.has(accountId)) {
      config.accounts.push({
        id: accountId,
        provider: disc.provider,
        displayName: disc.displayName,
        shortName: disc.shortName,
        authPath: disc.path,
        dockerProfile: disc.dockerProfile || undefined
      });
      existingAccountIds.add(accountId);
    } else {
      const existing = config.accounts.find(a => a.id === accountId);
      if (existing && disc.dockerProfile && !existing.dockerProfile) {
        existing.dockerProfile = disc.dockerProfile;
      }
      if (
        existing &&
        process.platform === 'win32' &&
        ['muse', 'opencode-go', 'agy'].includes(disc.provider) &&
        !disc.dockerProfile &&
        disc.path &&
        /\.(exe|cmd|bat)$/i.test(disc.path) &&
        (!existing.authPath || !/\.(exe|cmd|bat)$/i.test(existing.authPath))
      ) {
        existing.authPath = disc.path;
      }
    }

    if (config.visibility[accountId] === undefined) {
      config.visibility[accountId] = disc.installed && (disc.authenticated || disc.provider === 'muse' || disc.provider === 'opencode-go' || disc.provider === 'agy');
    }
  }

  for (const acc of config.accounts) {
    if (!config.order.includes(acc.id)) {
      if (acc.id.includes('-2') || acc.id.includes('-second')) {
        const primaryId = acc.id.replace('-2', '').replace('-second', '');
        const primaryIdx = config.order.indexOf(primaryId);
        if (primaryIdx !== -1) {
          config.order.splice(primaryIdx + 1, 0, acc.id);
          continue;
        }
      }
      config.order.push(acc.id);
    }
  }

  try {
    writeConfig(config, configPath);
  } catch (err) {
    console.error('[Discovery] Failed to write config:', err.message);
  }

  return { discovered, config };
}

module.exports = {
  discoverAgents,
  syncDiscoveredConfig
};
