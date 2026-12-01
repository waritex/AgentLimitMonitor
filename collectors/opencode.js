const { execFileAsync, isFileSafe } = require('../lib/platform');
const { formatCountdown } = require('./claude');

// In-memory cache & process execution protection
// Map: accountId -> { data, timestamp, inFlightPromise }
const opencodeCache = new Map();
const CACHE_TTL_MS = 60 * 1000;

function collectOpenCodeUsage(options = {}) {
  const accountId = options.id || 'opencode-go';
  const providerId = options.provider || 'opencode-go';
  const displayName = options.displayName || 'OpenCode-Go';
  const shortName = options.shortName || 'OpenCode';
  const binPath = (options.authPath && isFileSafe(options.authPath)) ? options.authPath : 'opencode';
  const force = !!options.force;
  const now = Date.now();

  let entry = opencodeCache.get(accountId);
  if (!entry) {
    entry = { data: null, timestamp: 0, inFlightPromise: null };
    opencodeCache.set(accountId, entry);
  }

  // 1. Fresh cache check
  if (!force && entry.data && (now - entry.timestamp < CACHE_TTL_MS)) {
    return Promise.resolve(entry.data);
  }

  // 2. Deduplicate in-flight execution
  if (entry.inFlightPromise) {
    return entry.inFlightPromise;
  }

  entry.inFlightPromise = (async () => {
    const result = {
      id: accountId,
      providerId: providerId,
      displayName: displayName,
      shortName: shortName,
      badge: 'OpenCode',
      tier: 'Personal-Go',
      status: 'healthy',
      primaryWindow: {
        label: 'Rolling Limit',
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: null,
        countdown: 'N/A'
      },
      secondaryWindow: {
        label: 'Weekly Limit',
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: null,
        countdown: 'N/A'
      },
      extraDetails: {},
      lastUpdated: new Date().toISOString(),
      error: null
    };

    try {
      const { stdout } = await execFileAsync(binPath, ['api', 'GET', '/api/experimental/usage/limits'], { timeout: 8000 });
      const resp = JSON.parse(stdout.trim());
      const goData = resp.data?.go;

      if (resp.data?.workspace?.name) {
        result.tier = `Go (${resp.data.workspace.name})`;
      }

      if (goData) {
        if (goData.rolling) {
          const used = Math.round(goData.rolling.percent || 0);
          result.primaryWindow.usedPercent = used;
          result.primaryWindow.remainingPercent = Math.max(0, 100 - used);
          if (goData.rolling.resetsAt) {
            const resetDate = new Date(goData.rolling.resetsAt);
            result.primaryWindow.resetsAt = resetDate.toISOString();
            result.primaryWindow.countdown = formatCountdown(resetDate);
          }
        }

        if (goData.weekly) {
          const used = Math.round(goData.weekly.percent || 0);
          result.secondaryWindow.usedPercent = used;
          result.secondaryWindow.remainingPercent = Math.max(0, 100 - used);
          if (goData.weekly.resetsAt) {
            const resetDate = new Date(goData.weekly.resetsAt);
            result.secondaryWindow.resetsAt = resetDate.toISOString();
            result.secondaryWindow.countdown = formatCountdown(resetDate);
          }
        }

        if (goData.monthly) {
          result.extraDetails.monthly = {
            percent: goData.monthly.percent,
            resetsAt: goData.monthly.resetsAt ? new Date(goData.monthly.resetsAt).toLocaleDateString() : null
          };
        }
      }

      if (result.primaryWindow.remainingPercent <= 10 || result.secondaryWindow.remainingPercent <= 10) {
        result.status = 'exceeded';
      } else if (result.primaryWindow.remainingPercent <= 30 || result.secondaryWindow.remainingPercent <= 30) {
        result.status = 'warning';
      } else {
        result.status = 'healthy';
      }

      entry.data = result;
      entry.timestamp = Date.now();
      return result;
    } catch (err) {
      const msg = err.message || err.stderr || 'OpenCode CLI error';
      if (entry.data) {
        entry.data.status = 'warning';
        entry.data.error = msg;
        return entry.data;
      }
      result.status = err instanceof SyntaxError ? 'error' : 'warning';
      result.error = err instanceof SyntaxError ? `Failed to parse opencode output: ${msg}` : msg;
      return result;
    } finally {
      entry.inFlightPromise = null;
    }
  })();

  return entry.inFlightPromise;
}

module.exports = { collectOpenCodeUsage };
