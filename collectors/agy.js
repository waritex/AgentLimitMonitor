const path = require('path');
const fs = require('fs');
const { formatCountdown } = require('./claude');
const { getAgyDockerShimPath } = require('../lib/paths');
const { execFileAsync, isFileSafe, isValidProfileName } = require('../lib/platform');
const { readAgyStateQuota } = require('../lib/agy-sqlite');

// In-memory cache & process execution protection
// Map: accountId -> { data, timestamp, inFlightPromise }
const agyCache = new Map();
const CACHE_TTL_MS = 60 * 1000;

function parseAgyQuotaJson(stdout, result) {
  try {
    const data = JSON.parse(stdout.trim());
    const groups = data.command?.data?.groups || [];
    const geminiGroup = groups.find(g => g.name && g.name.toLowerCase().includes('gemini'));

    if (geminiGroup && geminiGroup.buckets && geminiGroup.buckets.length > 0) {
      if (geminiGroup.description) {
        result.extraDetails.modelsDescription = geminiGroup.description.replace('Models within this group: ', '');
      }

      const b5h = geminiGroup.buckets.find(b => b.window === '5h' || b.id.includes('5h') || (b.name && b.name.toLowerCase().includes('five hour')));
      if (b5h) {
        const rem = Math.max(0, Math.min(100, Math.round(b5h.remaining_fraction * 100)));
        result.primaryWindow.label = 'Five Hour Limit';
        result.primaryWindow.remainingPercent = rem;
        result.primaryWindow.usedPercent = Math.max(0, 100 - rem);
        if (b5h.reset_time) {
          const rDate = new Date(b5h.reset_time);
          result.primaryWindow.resetsAt = rDate.toISOString();
          result.primaryWindow.countdown = formatCountdown(rDate);
        }
      }

      const bWeekly = geminiGroup.buckets.find(b => b.window === 'weekly' || b.id.includes('weekly') || (b.name && b.name.toLowerCase().includes('weekly')));
      if (bWeekly) {
        const rem = Math.max(0, Math.min(100, Math.round(bWeekly.remaining_fraction * 100)));
        result.secondaryWindow.label = 'Weekly Limit';
        result.secondaryWindow.remainingPercent = rem;
        result.secondaryWindow.usedPercent = Math.max(0, 100 - rem);
        if (bWeekly.reset_time) {
          const rDate = new Date(bWeekly.reset_time);
          result.secondaryWindow.resetsAt = rDate.toISOString();
          result.secondaryWindow.countdown = formatCountdown(rDate);
        }
      }

      if (result.primaryWindow.remainingPercent <= 10 || result.secondaryWindow.remainingPercent <= 10) {
        result.status = 'exceeded';
      } else if (result.primaryWindow.remainingPercent <= 30 || result.secondaryWindow.remainingPercent <= 30) {
        result.status = 'warning';
      } else {
        result.status = 'healthy';
      }

      return true;
    }
  } catch (parseErr) {
    console.warn('[AGY] Parse error from agy /quota:', parseErr.message);
  }
  return false;
}

function collectAgyUsage(options = {}) {
  const accountId = options.id || 'agy';
  const providerId = options.provider || 'agy';
  const displayName = options.displayName || (accountId === 'agy-2' ? 'AGY (2 - Docker)' : 'AGY (Google Antigravity)');
  const shortName = options.shortName || (accountId === 'agy-2' ? 'AGY 2' : 'AGY');
  const dockerProfile = options.dockerProfile || (accountId === 'agy-2' || accountId.includes('docker') ? 'agy2' : null);
  const authPath = options.authPath || null;
  const force = !!options.force;
  const now = Date.now();

  let entry = agyCache.get(accountId);
  if (!entry) {
    entry = { data: null, timestamp: 0, inFlightPromise: null };
    agyCache.set(accountId, entry);
  }

  if (!force && entry.data && (now - entry.timestamp < CACHE_TTL_MS)) {
    return Promise.resolve(entry.data);
  }

  if (entry.inFlightPromise) {
    return entry.inFlightPromise;
  }

  entry.inFlightPromise = (async () => {
    const result = {
      id: accountId,
      providerId: providerId,
      displayName: displayName,
      shortName: shortName,
      badge: 'Google',
      tier: dockerProfile ? 'Google AI (Docker)' : 'Google AI Pro',
      status: 'healthy',
      primaryWindow: {
        label: 'Gemini 5h Limit',
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: null,
        countdown: 'N/A'
      },
      secondaryWindow: {
        label: 'Gemini Weekly Limit',
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: null,
        countdown: 'N/A'
      },
      extraDetails: {
        group: 'Gemini Models',
        modelsDescription: 'Gemini Flash, Gemini Pro'
      },
      lastUpdated: new Date().toISOString(),
      error: null
    };

    try {
      // Branch A: Docker-based AGY Profile
      if (dockerProfile) {
        if (!isValidProfileName(dockerProfile)) {
          result.status = 'warning';
          result.error = 'Invalid Docker profile name';
          result.primaryWindow.countdown = 'Invalid';
          result.secondaryWindow.countdown = 'Invalid';
          return result;
        }

        let containerId = null;
        try {
          const { stdout } = await execFileAsync(
            'docker',
            ['ps', '-q', '--filter', `label=agy.profile=${dockerProfile}`],
            { timeout: 4000 }
          );
          const trimmed = stdout.trim();
          if (trimmed) {
            containerId = trimmed.split(/\r?\n/)[0];
          }
        } catch (_) {}

        if (containerId) {
          try {
            const { stdout } = await execFileAsync(
              'docker',
              ['exec', containerId, 'agy', '--output-format', 'json', '-p', '/quota'],
              { timeout: 12000 }
            );
            if (stdout.trim() && parseAgyQuotaJson(stdout, result)) {
              entry.data = result;
              entry.timestamp = Date.now();
              return result;
            }
          } catch (_) {}
        }

        const defaultShim = getAgyDockerShimPath(dockerProfile);
        const shimToUse = (authPath && !/\.json$/i.test(authPath) && isFileSafe(authPath))
          ? authPath
          : (fs.existsSync(defaultShim) ? defaultShim : null);

        if (shimToUse) {
          try {
            const { stdout } = await execFileAsync(
              shimToUse,
              ['--output-format', 'json', '-p', '/quota'],
              { timeout: 12000 }
            );
            if (stdout.trim() && parseAgyQuotaJson(stdout, result)) {
              entry.data = result;
              entry.timestamp = Date.now();
              return result;
            }
            result.status = 'warning';
            result.error = `Docker profile '${dockerProfile}' returned no data`;
          } catch (cmdErr) {
            result.status = 'warning';
            result.error = cmdErr.message || `Failed to query ${dockerProfile}`;
          }
        } else {
          result.status = 'warning';
          result.error = `Docker profile '${dockerProfile}' container not running and wrapper not found`;
        }

        if (entry.data) {
          entry.data.status = 'warning';
          entry.data.error = result.error;
          return entry.data;
        }
        result.primaryWindow.countdown = 'Unavailable';
        result.secondaryWindow.countdown = 'Unavailable';
        return result;
      }

      // Branch B: Standard Host AGY
      const agyBin = (authPath && !/\.json$/i.test(authPath) && isFileSafe(authPath)) ? authPath : 'agy';
      try {
        const { stdout } = await execFileAsync(agyBin, ['--output-format', 'json', '-p', '/quota'], { timeout: 8000 });
        if (stdout.trim() && parseAgyQuotaJson(stdout, result)) {
          entry.data = result;
          entry.timestamp = Date.now();
          return result;
        }
      } catch (_) {}

      // Secondary fallback: pure JS/WASM SQLite reader for Antigravity IDE state.vscdb
      const data = await readAgyStateQuota();
      if (data && !data.error) {
        if (data.tier) result.tier = data.tier;
        if (data.models && data.models.length > 0) {
          const geminiModels = data.models.filter(m => m.name.toLowerCase().includes('gemini'));
          const p = geminiModels[0] || data.models[0];
          const s = geminiModels[1] || p;

          result.primaryWindow.remainingPercent = p.remainingPercent;
          result.primaryWindow.usedPercent = p.usedPercent;
          if (p.resetTimestamp) {
            const resetDate = new Date(p.resetTimestamp * 1000);
            result.primaryWindow.resetsAt = resetDate.toISOString();
            result.primaryWindow.countdown = formatCountdown(resetDate);
          }

          result.secondaryWindow.remainingPercent = s.remainingPercent;
          result.secondaryWindow.usedPercent = s.usedPercent;
          if (s.resetTimestamp) {
            const resetDate = new Date(s.resetTimestamp * 1000);
            result.secondaryWindow.resetsAt = resetDate.toISOString();
            result.secondaryWindow.countdown = formatCountdown(resetDate);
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
        }
      }

      if (entry.data) {
        entry.data.status = 'warning';
        entry.data.error = 'AGY CLI and Antigravity IDE state unavailable';
        return entry.data;
      }

      result.status = 'warning';
      result.error = 'AGY CLI and Antigravity IDE state unavailable';
      result.primaryWindow.countdown = 'Unavailable';
      result.secondaryWindow.countdown = 'Unavailable';
      return result;
    } finally {
      entry.inFlightPromise = null;
    }
  })();

  return entry.inFlightPromise;
}

module.exports = { collectAgyUsage };
