const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

function runCmdSilent(cmd, timeoutMs = 2500) {
  try {
    return execSync(cmd, {
      stdio: 'pipe',
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs
    }).trim();
  } catch (_) {
    return null;
  }
}

/**
 * Discover all supported AI coding agents and account profiles on this machine.
 * Returns discovery status, installation paths, and auth readiness for each account.
 */
function discoverAgents() {
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const results = {};

  // Helper to test if a JSON credentials file has valid tokens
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
  const claudeWhere = runCmdSilent('where claude');
  const primaryClaudeCreds = path.join(home, '.claude', '.credentials.json');
  const primaryClaudeAuth = testClaudeAuth(primaryClaudeCreds);

  results['claude-code'] = {
    id: 'claude-code',
    provider: 'claude-code',
    displayName: 'Claude Code',
    shortName: 'Claude',
    installed: !!(claudeWhere || fs.existsSync(path.join(home, '.claude'))),
    authenticated: primaryClaudeAuth,
    path: primaryClaudeCreds,
    details: primaryClaudeAuth ? 'Detected & Authenticated' : (claudeWhere ? 'CLI installed (Needs login)' : 'Not found')
  };

  // Find all .claude* directories in home directory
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
  const codexWhere = runCmdSilent('where codex');
  const codexKnownExe = path.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
  const primaryCodexAuthPath = path.join(home, '.codex', 'auth.json');
  const primaryCodexAuth = testCodexAuth(primaryCodexAuthPath);

  results['codex'] = {
    id: 'codex',
    provider: 'codex',
    displayName: 'Codex CLI',
    shortName: 'Codex',
    installed: !!(codexWhere || fs.existsSync(codexKnownExe) || fs.existsSync(path.join(home, '.codex'))),
    authenticated: primaryCodexAuth,
    path: primaryCodexAuthPath,
    details: primaryCodexAuth ? 'Detected & Authenticated' : (codexWhere ? 'CLI installed (Needs auth)' : 'Not found')
  };

  // Find all .codex* directories in home directory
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
  const grokWhere = runCmdSilent('where grok');
  const grokKnownExe = path.join(home, '.grok', 'bin', 'grok.exe');
  const grokAuthPath = path.join(home, '.grok', 'auth.json');
  const grokHasAuth = testGrokAuth(grokAuthPath);

  results['grok'] = {
    id: 'grok',
    provider: 'grok',
    displayName: 'Grok (xAI)',
    shortName: 'Grok',
    installed: !!(grokWhere || fs.existsSync(grokKnownExe) || fs.existsSync(path.join(home, '.grok'))),
    authenticated: grokHasAuth,
    path: grokAuthPath,
    details: grokHasAuth ? 'Detected & Authenticated' : (grokWhere || fs.existsSync(grokKnownExe) ? 'CLI installed (Needs login)' : 'Not found')
  };

  // Find any .grok* secondary directories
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
  const museWhere = runCmdSilent('where muse');
  const museKnown = path.join(localAppData, 'Programs', 'muse', 'muse.cmd');
  const museInstalled = !!(museWhere || fs.existsSync(museKnown));

  results['muse'] = {
    id: 'muse',
    provider: 'muse',
    displayName: 'Muse Code CLI',
    shortName: 'Muse',
    installed: museInstalled,
    authenticated: museInstalled,
    path: museWhere ? museWhere.split('\r\n')[0] : (museInstalled ? museKnown : null),
    details: museInstalled ? 'Detected & Ready' : 'Not found'
  };

  // 5. OpenCode-Go
  const opencodeWhere = runCmdSilent('where opencode');
  const opencodeInstalled = !!opencodeWhere;

  results['opencode-go'] = {
    id: 'opencode-go',
    provider: 'opencode-go',
    displayName: 'OpenCode-Go',
    shortName: 'OpenCode',
    installed: opencodeInstalled,
    authenticated: opencodeInstalled,
    path: opencodeWhere ? opencodeWhere.split('\r\n')[0] : null,
    details: opencodeInstalled ? 'Detected & Ready' : 'Not found'
  };

  // 6. AGY (Google Antigravity - Primary Host)
  const agyWhere = runCmdSilent('where agy');
  const agyKnown = path.join(localAppData, 'agy', 'bin', 'agy.exe');
  const geminiDir = path.join(home, '.gemini');
  const agyInstalled = !!(agyWhere || fs.existsSync(agyKnown) || fs.existsSync(geminiDir));

  results['agy'] = {
    id: 'agy',
    provider: 'agy',
    displayName: 'AGY (Google Antigravity)',
    shortName: 'AGY',
    installed: agyInstalled,
    authenticated: agyInstalled,
    path: agyWhere ? agyWhere.split('\r\n')[0] : (fs.existsSync(agyKnown) ? agyKnown : geminiDir),
    details: agyInstalled ? 'Detected & Active' : 'Not found'
  };

  // 6b. AGY Docker Profiles (e.g. agy2, agy3)
  const agyDockerDir = path.join(home, '.agy-docker');
  const agyProfilesDir = path.join(agyDockerDir, 'profiles');
  const agyBinDir = path.join(agyDockerDir, 'bin');

  if (fs.existsSync(agyProfilesDir)) {
    try {
      const profileFiles = fs.readdirSync(agyProfilesDir).filter(f => f.endsWith('.json'));
      for (const pFile of profileFiles) {
        const profileName = pFile.replace('.json', '');
        const pPath = path.join(agyProfilesDir, pFile);
        const cmdPath = path.join(agyBinDir, `${profileName}.cmd`);
        const hasCmd = fs.existsSync(cmdPath);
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
          path: hasCmd ? cmdPath : pPath,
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
function syncDiscoveredConfig(configPath = path.join(__dirname, 'config.json')) {
  let config = {
    displayMode: 'remaining',
    pinMode: 'normal',
    refreshInterval: 3,
    accounts: [],
    order: [],
    visibility: {},
    onlyGeminiForAgy: true
  };

  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8');
      config = { ...config, ...JSON.parse(raw) };
    }
  } catch (_) {}

  const discovered = discoverAgents();

  if (!Array.isArray(config.accounts)) {
    config.accounts = [];
  }
  if (!config.visibility) config.visibility = {};
  if (!Array.isArray(config.order)) config.order = [];

  // Index existing accounts
  const existingAccountIds = new Set(config.accounts.map(a => a.id));

  // Merge discovered accounts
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
      // Ensure dockerProfile is preserved on existing account if discovered
      const existing = config.accounts.find(a => a.id === accountId);
      if (existing && disc.dockerProfile && !existing.dockerProfile) {
        existing.dockerProfile = disc.dockerProfile;
      }
    }

    // Set default visibility if not yet configured
    if (config.visibility[accountId] === undefined) {
      config.visibility[accountId] = disc.installed && (disc.authenticated || disc.provider === 'muse' || disc.provider === 'opencode-go' || disc.provider === 'agy');
    }
  }

  // Ensure config.order contains all accounts
  for (const acc of config.accounts) {
    if (!config.order.includes(acc.id)) {
      // Try to place secondary accounts immediately following their primary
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

  // Write updated config back to disk
  try {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  } catch (err) {
    console.error('[Discovery] Failed to write config:', err.message);
  }

  return { discovered, config };
}

module.exports = {
  discoverAgents,
  syncDiscoveredConfig
};
