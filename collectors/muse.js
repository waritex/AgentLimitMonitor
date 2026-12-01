const { execFileAsync, isFileSafe } = require('../lib/platform');
const { formatCountdown } = require('./claude');

// In-memory cache & process execution protection
// Map: accountId -> { data, timestamp, inFlightPromise }
const museCache = new Map();
const CACHE_TTL_MS = 60 * 1000;

function collectMuseUsage(options = {}) {
  const accountId = options.id || 'muse';
  const providerId = options.provider || 'muse';
  const displayName = options.displayName || 'Muse Code CLI';
  const shortName = options.shortName || 'Muse';
  const binPath = (options.authPath && isFileSafe(options.authPath)) ? options.authPath : 'muse';
  const force = !!options.force;
  const now = Date.now();

  let entry = museCache.get(accountId);
  if (!entry) {
    entry = { data: null, timestamp: 0, inFlightPromise: null };
    museCache.set(accountId, entry);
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
      badge: 'Meta',
      tier: 'Everyday',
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
      const { stdout } = await execFileAsync(binPath, ['usage', '--json'], { timeout: 8000 });
      const data = JSON.parse(stdout.trim());
      const allowance = data.allowance;
      if (allowance) {
        if (allowance.tier) {
          result.tier = allowance.tier;
        }

        if (allowance.window) {
          const used = Math.round(allowance.window.usedPercent || 0);
          result.primaryWindow.usedPercent = used;
          result.primaryWindow.remainingPercent = Math.max(0, 100 - used);
          if (allowance.window.resetsAtMs) {
            const resetDate = new Date(allowance.window.resetsAtMs);
            result.primaryWindow.resetsAt = resetDate.toISOString();
            result.primaryWindow.countdown = formatCountdown(resetDate);
          }
        }

        if (allowance.weekly) {
          const used = Math.round(allowance.weekly.usedPercent || 0);
          result.secondaryWindow.usedPercent = used;
          result.secondaryWindow.remainingPercent = Math.max(0, 100 - used);
          if (allowance.weekly.resetsAtMs) {
            const resetDate = new Date(allowance.weekly.resetsAtMs);
            result.secondaryWindow.resetsAt = resetDate.toISOString();
            result.secondaryWindow.countdown = formatCountdown(resetDate);
          }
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
      const msg = err.message || err.stderr || 'Muse CLI error';
      if (entry.data) {
        entry.data.status = 'warning';
        entry.data.error = msg;
        return entry.data;
      }
      result.status = err instanceof SyntaxError ? 'error' : 'warning';
      result.error = err instanceof SyntaxError ? `Failed to parse muse output: ${msg}` : msg;
      return result;
    } finally {
      entry.inFlightPromise = null;
    }
  })();

  return entry.inFlightPromise;
}

module.exports = { collectMuseUsage };
