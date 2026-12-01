const { exec } = require('child_process');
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

  entry.inFlightPromise = new Promise((resolve) => {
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

    exec('muse usage --json', { timeout: 8000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        if (entry.data) {
          entry.data.status = 'warning';
          entry.data.error = err.message || stderr;
          return resolve(entry.data);
        }
        result.status = 'warning';
        result.error = err.message || stderr;
        return resolve(result);
      }

      try {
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
      } catch (parseErr) {
        if (entry.data) {
          entry.data.status = 'warning';
          entry.data.error = `Failed to parse muse output: ${parseErr.message}`;
          return resolve(entry.data);
        }
        result.status = 'error';
        result.error = `Failed to parse muse output: ${parseErr.message}`;
      } finally {
        entry.inFlightPromise = null;
      }

      resolve(result);
    });
  });

  return entry.inFlightPromise;
}

module.exports = { collectMuseUsage };
