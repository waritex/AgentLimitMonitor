const { exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { formatCountdown } = require('./claude');

const SCRIPT_PATH = path.join(__dirname, '..', 'scripts', 'get_agy_quota.py');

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

      // Find 5h bucket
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

      // Find weekly bucket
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
      badge: 'Google',
      tier: dockerProfile ? 'Google AI (Docker)' : 'Google AI Pro',
      status: 'healthy',
      primaryWindow: {
        label: 'Gemini 5h Limit',
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: null,
        countdown: '100% Available'
      },
      secondaryWindow: {
        label: 'Gemini Weekly Limit',
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: null,
        countdown: '100% Available'
      },
      extraDetails: {
        group: 'Gemini Models',
        modelsDescription: 'Gemini Flash, Gemini Pro'
      },
      lastUpdated: new Date().toISOString(),
      error: null
    };

    // Branch A: Docker-based AGY Profile (e.g. agy2)
    if (dockerProfile) {
      exec(`docker ps -q --filter "label=agy.profile=${dockerProfile}"`, { timeout: 4000, windowsHide: true }, (psErr, psOut) => {
        const containerId = (!psErr && psOut && psOut.trim()) ? psOut.trim().split(/\r?\n/)[0] : null;

        const runQuotaCmd = (cmdToRun, fallbackFn) => {
          exec(cmdToRun, { timeout: 12000, windowsHide: true }, (cmdErr, stdout) => {
            if (!cmdErr && stdout && stdout.trim()) {
              const ok = parseAgyQuotaJson(stdout, result);
              if (ok) {
                entry.data = result;
                entry.timestamp = Date.now();
                entry.inFlightPromise = null;
                return resolve(result);
              }
            }
            if (fallbackFn) {
              return fallbackFn();
            }
            result.status = 'warning';
            result.error = cmdErr ? cmdErr.message : `Failed to parse quota from ${dockerProfile}`;
            entry.inFlightPromise = null;
            return resolve(entry.data || result);
          });
        };

        const tryShimWrapper = () => {
          const defaultShim = path.join(os.homedir(), '.agy-docker', 'bin', `${dockerProfile}.cmd`);
          const shimToUse = (authPath && fs.existsSync(authPath)) ? authPath : (fs.existsSync(defaultShim) ? defaultShim : null);

          if (shimToUse) {
            runQuotaCmd(`"${shimToUse}" --output-format json -p "/quota"`, () => {
              result.status = 'warning';
              result.error = `Docker profile '${dockerProfile}' returned no data`;
              entry.inFlightPromise = null;
              return resolve(entry.data || result);
            });
          } else {
            result.status = 'warning';
            result.error = `Docker profile '${dockerProfile}' container not running and wrapper not found`;
            entry.inFlightPromise = null;
            return resolve(entry.data || result);
          }
        };

        if (containerId) {
          // Fast-path: Container is already running, exec into it directly (~3s)
          runQuotaCmd(`docker exec ${containerId} agy --output-format json -p "/quota"`, tryShimWrapper);
        } else {
          // Container not currently running: invoke shim wrapper (which handles docker run --rm)
          tryShimWrapper();
        }
      });
      return;
    }

    // Branch B: Standard Host AGY
    exec('agy --output-format json -p "/quota"', { timeout: 8000, windowsHide: true }, (err, stdout) => {
      if (!err && stdout.trim()) {
        const ok = parseAgyQuotaJson(stdout, result);
        if (ok) {
          entry.data = result;
          entry.timestamp = Date.now();
          entry.inFlightPromise = null;
          return resolve(result);
        }
      }

      // Secondary fallback: Python script decoding host state.vscdb
      exec(`python "${SCRIPT_PATH}"`, { timeout: 6000 }, (scriptErr, scriptOut) => {
        if (!scriptErr && scriptOut.trim()) {
          try {
            const data = JSON.parse(scriptOut.trim());
            if (data && data.tier) result.tier = data.tier;
            if (data && data.models && data.models.length > 0) {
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

              entry.data = result;
              entry.timestamp = Date.now();
              entry.inFlightPromise = null;
              return resolve(result);
            }
          } catch (_) {}
        }

        entry.inFlightPromise = null;
        if (entry.data) {
          return resolve(entry.data);
        }
        resolve(result);
      });
    });
  });

  return entry.inFlightPromise;
}

module.exports = { collectAgyUsage };
