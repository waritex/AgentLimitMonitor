const fs = require('fs');
const path = require('path');
const os = require('os');
const { collectClaudeUsage } = require('./claude');
const { collectCodexUsage } = require('./codex');
const { collectGrokUsage } = require('./grok');
const { collectMuseUsage } = require('./muse');
const { collectOpenCodeUsage } = require('./opencode');
const { collectAgyUsage } = require('./agy');

let cachedReport = null;
let isCollecting = false;

function getConfig() {
  const configPath = path.join(__dirname, '..', 'config.json');
  try {
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch (_) {}
  return {};
}

function getDefaultAccounts() {
  const home = os.homedir();
  const accounts = [
    {
      id: 'claude-code',
      provider: 'claude-code',
      displayName: 'Claude Code',
      shortName: 'Claude',
      authPath: path.join(home, '.claude', '.credentials.json')
    },
    {
      id: 'codex',
      provider: 'codex',
      displayName: 'Codex CLI',
      shortName: 'Codex',
      authPath: path.join(home, '.codex', 'auth.json')
    },
    {
      id: 'grok',
      provider: 'grok',
      displayName: 'Grok (xAI)',
      shortName: 'Grok',
      authPath: path.join(home, '.grok', 'auth.json')
    },
    {
      id: 'muse',
      provider: 'muse',
      displayName: 'Muse Code CLI',
      shortName: 'Muse'
    },
    {
      id: 'opencode-go',
      provider: 'opencode-go',
      displayName: 'OpenCode-Go',
      shortName: 'OpenCode'
    },
    {
      id: 'agy',
      provider: 'agy',
      displayName: 'AGY (Google Antigravity)',
      shortName: 'AGY'
    }
  ];

  const claudeSecond = path.join(home, '.claude-second', '.credentials.json');
  if (fs.existsSync(claudeSecond)) {
    accounts.splice(1, 0, {
      id: 'claude-code-2',
      provider: 'claude-code',
      displayName: 'Claude Code (2)',
      shortName: 'Claude 2',
      authPath: claudeSecond
    });
  }

  const codexSecond = path.join(home, '.codex-second', 'auth.json');
  if (fs.existsSync(codexSecond)) {
    const codexIndex = accounts.findIndex(a => a.id === 'codex');
    if (codexIndex !== -1) {
      accounts.splice(codexIndex + 1, 0, {
        id: 'codex-2',
        provider: 'codex',
        displayName: 'Codex CLI (2)',
        shortName: 'Codex 2',
        authPath: codexSecond
      });
    }
  }

  const agyDockerBin = path.join(home, '.agy-docker', 'bin', 'agy2.cmd');
  const agyDockerProfile = path.join(home, '.agy-docker', 'profiles', 'agy2.json');
  if (fs.existsSync(agyDockerBin) || fs.existsSync(agyDockerProfile)) {
    const agyIndex = accounts.findIndex(a => a.id === 'agy');
    if (agyIndex !== -1) {
      accounts.splice(agyIndex + 1, 0, {
        id: 'agy-2',
        provider: 'agy',
        displayName: 'AGY (2 - Docker)',
        shortName: 'AGY 2',
        authPath: agyDockerBin,
        dockerProfile: 'agy2'
      });
    }
  }

  return accounts;
}

function getConfiguredAccounts() {
  const cfg = getConfig();
  if (Array.isArray(cfg.accounts) && cfg.accounts.length > 0) {
    return cfg.accounts;
  }
  return getDefaultAccounts();
}

/**
 * Returns only accounts that are currently active / enabled (visibility !== false).
 * Hidden or disabled accounts are excluded from polling and watching.
 */
function getActiveAccounts(customConfig = null) {
  const cfg = customConfig || getConfig();
  const allAccounts = (Array.isArray(cfg.accounts) && cfg.accounts.length > 0)
    ? cfg.accounts
    : getDefaultAccounts();
  const visibility = cfg.visibility || {};

  return allAccounts.filter(acc => visibility[acc.id] !== false);
}

function runCollectorForAccount(acc, options = {}) {
  const opts = { ...acc, ...options };
  switch (acc.provider) {
    case 'claude-code':
      return collectClaudeUsage(opts);
    case 'codex':
      return collectCodexUsage(opts);
    case 'grok':
      return collectGrokUsage(opts);
    case 'muse':
      return collectMuseUsage(opts);
    case 'opencode-go':
      return collectOpenCodeUsage(opts);
    case 'agy':
      return collectAgyUsage(opts);
    default:
      return Promise.resolve({
        id: acc.id,
        providerId: acc.provider || 'unknown',
        displayName: acc.displayName || acc.id,
        shortName: acc.shortName || acc.displayName || acc.id,
        status: 'error',
        error: `Unknown provider: ${acc.provider}`,
        primaryWindow: { label: 'Limit', usedPercent: 0, remainingPercent: 100, countdown: 'Error' },
        secondaryWindow: { label: 'Weekly', usedPercent: 0, remainingPercent: 100, countdown: 'Error' },
        lastUpdated: new Date().toISOString()
      });
  }
}

function computeOverallStatus(agents) {
  let overallStatus = 'healthy';
  let maxUsed = 0;

  for (const a of agents) {
    const p = a.primaryWindow?.usedPercent || 0;
    const s = a.secondaryWindow?.usedPercent || 0;
    maxUsed = Math.max(maxUsed, p, s);

    if (a.status === 'exceeded' || p >= 90 || s >= 90) {
      overallStatus = 'exceeded';
    } else if (overallStatus !== 'exceeded' && (a.status === 'warning' || p >= 70 || s >= 70)) {
      overallStatus = 'warning';
    }
  }

  return { overallStatus, maxUsed };
}

/**
 * Collect usage for all active (enabled) accounts.
 * Hidden accounts are NOT polled or queried over the network.
 */
async function collectAllUsage(customAccounts = null, options = {}) {
  if (isCollecting && cachedReport && !options.force) {
    return cachedReport;
  }
  isCollecting = true;

  try {
    const cfg = getConfig();
    const visibility = cfg.visibility || {};

    let accounts = customAccounts || getActiveAccounts(cfg);
    if (!options.includeHidden) {
      accounts = accounts.filter(acc => visibility[acc.id] !== false);
    }

    const tasks = accounts.map(acc => runCollectorForAccount(acc, options));
    const results = await Promise.allSettled(tasks);

    const agents = results.map((r, i) => {
      if (r.status === 'fulfilled') return r.value;
      const acc = accounts[i];
      return {
        id: acc.id,
        providerId: acc.provider || 'unknown',
        displayName: acc.displayName || acc.id,
        shortName: acc.shortName || acc.displayName || acc.id,
        status: 'error',
        error: r.reason?.message || 'Collector failed',
        primaryWindow: { label: 'Limit', usedPercent: 0, remainingPercent: 100, countdown: 'Error' },
        secondaryWindow: { label: 'Weekly', usedPercent: 0, remainingPercent: 100, countdown: 'Error' },
        lastUpdated: new Date().toISOString()
      };
    });

    const { overallStatus, maxUsed } = computeOverallStatus(agents);

    cachedReport = {
      overallStatus,
      maxUsed,
      lastUpdated: new Date().toISOString(),
      agents
    };

    return cachedReport;
  } finally {
    isCollecting = false;
  }
}

/**
 * Collect usage for a single account (used by file watcher to avoid polling all agents).
 * If the account is hidden in config, it is completely ignored.
 */
async function collectSingleUsage(accountId, options = {}) {
  const cfg = getConfig();
  const visibility = cfg.visibility || {};

  // If this account is hidden/disabled in config, do NOT poll or query it!
  if (visibility[accountId] === false) {
    return cachedReport;
  }

  const allAccounts = getConfiguredAccounts();
  const targetAcc = allAccounts.find(a => a.id === accountId);
  if (!targetAcc) {
    return cachedReport;
  }

  try {
    const singleResult = await runCollectorForAccount(targetAcc, options);

    if (!cachedReport) {
      cachedReport = {
        overallStatus: singleResult.status,
        maxUsed: singleResult.primaryWindow?.usedPercent || 0,
        lastUpdated: new Date().toISOString(),
        agents: [singleResult]
      };
      return cachedReport;
    }

    // Merge into cachedReport.agents
    const existingIndex = cachedReport.agents.findIndex(a => (a.id || a.providerId) === accountId);
    if (existingIndex !== -1) {
      cachedReport.agents[existingIndex] = singleResult;
    } else {
      cachedReport.agents.push(singleResult);
    }

    // Filter out any accounts that are now hidden
    cachedReport.agents = cachedReport.agents.filter(a => visibility[a.id || a.providerId] !== false);

    const { overallStatus, maxUsed } = computeOverallStatus(cachedReport.agents);
    cachedReport.overallStatus = overallStatus;
    cachedReport.maxUsed = maxUsed;
    cachedReport.lastUpdated = new Date().toISOString();

    return cachedReport;
  } catch (err) {
    console.warn(`[Collectors] Failed single collect for ${accountId}:`, err.message);
    return cachedReport;
  }
}

function getCachedReport() {
  return cachedReport;
}

module.exports = {
  collectAllUsage,
  collectSingleUsage,
  getCachedReport,
  getDefaultAccounts,
  getConfiguredAccounts,
  getActiveAccounts,
  getConfig
};
