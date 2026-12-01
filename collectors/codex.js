const fs = require('fs');
const path = require('path');
const os = require('os');
const { formatCountdown } = require('./claude');

const USER_HOME = os.homedir();
const AUTH_PATH = path.join(USER_HOME, '.codex', 'auth.json');

// In-memory cache & rate limit protection
// Map: accountId -> { data, timestamp, cooldownUntil, inFlightPromise }
const codexCache = new Map();
const CACHE_TTL_MS = 60 * 1000; // 60s cache

async function collectCodexUsage(options = {}) {
  const accountId = options.id || 'codex';
  const providerId = options.provider || 'codex';
  const displayName = options.displayName || 'Codex CLI';
  const shortName = options.shortName || 'Codex';
  const authPath = options.authPath || AUTH_PATH;
  const customChatGptAccountId = options.accountId;
  const force = !!options.force;
  const now = Date.now();

  let entry = codexCache.get(accountId);
  if (!entry) {
    entry = { data: null, timestamp: 0, cooldownUntil: 0, inFlightPromise: null };
    codexCache.set(accountId, entry);
  }

  // 1. If currently in cooldown, return cached data with notice
  if (entry.cooldownUntil && now < entry.cooldownUntil) {
    const remMins = Math.ceil((entry.cooldownUntil - now) / 60000);
    if (entry.data) {
      entry.data.status = 'warning';
      entry.data.error = `Rate limited by OpenAI. Cooldown active (~${remMins}m remaining)`;
      return entry.data;
    }
  }

  // 2. If cached data is fresh and not forced, return cached data
  if (!force && entry.data && (now - entry.timestamp < CACHE_TTL_MS)) {
    return entry.data;
  }

  // 3. Deduplicate in-flight requests
  if (entry.inFlightPromise) {
    return entry.inFlightPromise;
  }

  entry.inFlightPromise = (async () => {
    const result = {
      id: accountId,
      providerId: providerId,
      displayName: displayName,
      shortName: shortName,
      badge: 'OpenAI',
      tier: 'Team',
      status: 'healthy',
      primaryWindow: {
        label: '5-Hour Limit',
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
      if (!fs.existsSync(authPath)) {
        result.status = 'warning';
        result.error = `Codex auth file not found (${path.basename(path.dirname(authPath))})`;
        return result;
      }

      const authRaw = fs.readFileSync(authPath, 'utf8');
      const auth = JSON.parse(authRaw);
      const token = auth.tokens?.access_token;
      const accountIdVal = customChatGptAccountId || auth.tokens?.account_id;

      if (!token) {
        result.status = 'warning';
        result.error = 'No Codex access token found in auth.json';
        return result;
      }

      const headers = {
        'Authorization': `Bearer ${token}`,
        'User-Agent': 'codex-cli/0.167.0'
      };
      if (accountIdVal) {
        headers['chatgpt-account-id'] = accountIdVal;
      }

      const resp = await fetch('https://chatgpt.com/backend-api/codex/usage', {
        headers,
        signal: AbortSignal.timeout(10000)
      });

      if (resp.status === 429) {
        const retrySec = parseInt(resp.headers.get('retry-after') || '120', 10);
        entry.cooldownUntil = Date.now() + (retrySec * 1000);
        const remMins = Math.ceil(retrySec / 60);

        if (entry.data) {
          entry.data.status = 'warning';
          entry.data.error = `Rate limited by OpenAI. Cooldown active (~${remMins}m remaining)`;
          return entry.data;
        }

        result.status = 'warning';
        result.error = `Rate limited by OpenAI. Cooldown active (~${remMins}m remaining)`;
        entry.data = result;
        entry.timestamp = Date.now();
        return result;
      }

      if (!resp.ok) {
        const errText = await resp.text();
        if (entry.data) {
          entry.data.status = 'warning';
          entry.data.error = `HTTP ${resp.status}: ${errText.slice(0, 100)}`;
          return entry.data;
        }
        result.status = 'error';
        result.error = `HTTP ${resp.status}: ${errText.slice(0, 100)}`;
        return result;
      }

      const data = await resp.json();
      if (data.plan_type) {
        result.tier = data.plan_type.toUpperCase();
      }

      const rateLimit = data.rate_limit;
      if (rateLimit) {
        if (rateLimit.primary_window) {
          const used = Math.round(rateLimit.primary_window.used_percent || 0);
          result.primaryWindow.usedPercent = used;
          result.primaryWindow.remainingPercent = Math.max(0, 100 - used);
          
          const resetDate = new Date(rateLimit.primary_window.reset_at * 1000);
          result.primaryWindow.resetsAt = resetDate.toISOString();
          result.primaryWindow.countdown = formatCountdown(resetDate);
        }

        if (rateLimit.secondary_window) {
          const used = Math.round(rateLimit.secondary_window.used_percent || 0);
          result.secondaryWindow.usedPercent = used;
          result.secondaryWindow.remainingPercent = Math.max(0, 100 - used);
          
          const resetDate = new Date(rateLimit.secondary_window.reset_at * 1000);
          result.secondaryWindow.resetsAt = resetDate.toISOString();
          result.secondaryWindow.countdown = formatCountdown(resetDate);
        }
      }

      if (result.primaryWindow.remainingPercent <= 10 || result.secondaryWindow.remainingPercent <= 10) {
        result.status = 'exceeded';
      } else if (result.primaryWindow.remainingPercent <= 30 || result.secondaryWindow.remainingPercent <= 30) {
        result.status = 'warning';
      } else {
        result.status = 'healthy';
      }

      if (data.rate_limit_reset_credits) {
        result.extraDetails.resetCredits = data.rate_limit_reset_credits.available_count || 0;
      }

      entry.data = result;
      entry.timestamp = Date.now();
      entry.cooldownUntil = 0;
      return result;

    } catch (err) {
      if (entry.data) {
        entry.data.status = 'warning';
        entry.data.error = err.message;
        return entry.data;
      }
      result.status = 'error';
      result.error = err.message;
      return result;
    } finally {
      entry.inFlightPromise = null;
    }
  })();

  return entry.inFlightPromise;
}

module.exports = { collectCodexUsage };
