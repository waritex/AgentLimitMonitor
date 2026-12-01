const fs = require('fs');
const path = require('path');
const os = require('os');

const USER_HOME = os.homedir();
const CREDS_PATH = path.join(USER_HOME, '.claude', '.credentials.json');

// In-memory cache & rate limit protection
// Map: accountId -> { data, timestamp, cooldownUntil, inFlightPromise }
const claudeCache = new Map();
const CACHE_TTL_MS = 60 * 1000; // 60 seconds minimum between network calls

function formatCountdown(targetDate) {
  if (!targetDate) return 'N/A';
  const now = new Date();
  const target = new Date(targetDate);
  const diffMs = target - now;
  if (diffMs <= 0) return 'Ready / Full Quota';
  
  const totalMins = Math.floor(diffMs / (1000 * 60));
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  
  const timeStr = target.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (hours > 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return `${target.toLocaleDateString([], { weekday: 'short' })} ${timeStr} (${days}d ${remHours}h)`;
  }
  if (hours > 0) {
    return `${timeStr} (in ${hours}h ${mins}m)`;
  }
  return `${timeStr} (in ${mins}m)`;
}

async function collectClaudeUsage(options = {}) {
  const accountId = options.id || 'claude-code';
  const providerId = options.provider || 'claude-code';
  const displayName = options.displayName || 'Claude Code';
  const shortName = options.shortName || 'Claude';
  const credsPath = options.authPath || options.credsPath || CREDS_PATH;
  const force = !!options.force;
  const now = Date.now();

  let entry = claudeCache.get(accountId);
  if (!entry) {
    entry = { data: null, timestamp: 0, cooldownUntil: 0, inFlightPromise: null };
    claudeCache.set(accountId, entry);
  }

  // 1. If currently in a 429 cooldown, respect it and return last known good data with warning
  if (entry.cooldownUntil && now < entry.cooldownUntil) {
    const remMins = Math.ceil((entry.cooldownUntil - now) / 60000);
    if (entry.data) {
      entry.data.status = 'warning';
      entry.data.error = `Rate limited by Anthropic. Cooldown active (~${remMins}m remaining)`;
      return entry.data;
    }
  }

  // 2. If cached data is still fresh and not forced, return cached data immediately
  if (!force && entry.data && (now - entry.timestamp < CACHE_TTL_MS)) {
    return entry.data;
  }

  // 3. Deduplicate in-flight requests (prevent concurrent network fetches for the same account)
  if (entry.inFlightPromise) {
    return entry.inFlightPromise;
  }

  entry.inFlightPromise = (async () => {
    const result = {
      id: accountId,
      providerId: providerId,
      displayName: displayName,
      shortName: shortName,
      badge: 'Anthropic',
      tier: 'Pro',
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
      if (!fs.existsSync(credsPath)) {
        result.status = 'warning';
        result.error = `Claude credentials not found (${path.basename(path.dirname(credsPath))})`;
        return result;
      }

      const credsRaw = fs.readFileSync(credsPath, 'utf8');
      const creds = JSON.parse(credsRaw);
      const accessToken = creds.claudeAiOauth?.accessToken || creds.accessToken;
      if (creds.claudeAiOauth?.subscriptionType) {
        result.tier = creds.claudeAiOauth.subscriptionType.toUpperCase();
      }

      if (!accessToken) {
        result.status = 'warning';
        result.error = 'No Claude OAuth access token found';
        return result;
      }

      const resp = await fetch('https://api.anthropic.com/api/oauth/usage', {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'anthropic-client': 'claude-code',
          'anthropic-version': '2023-06-01',
          'User-Agent': 'claude-code/2.1.322'
        }
      });

      // Handle HTTP 429 Rate Limit specifically
      if (resp.status === 429) {
        const retrySec = parseInt(resp.headers.get('retry-after') || '300', 10);
        entry.cooldownUntil = Date.now() + (retrySec * 1000);
        const remMins = Math.ceil(retrySec / 60);

        // If we already have good cached data, keep the percentages and set a warning status
        if (entry.data) {
          entry.data.status = 'warning';
          entry.data.error = `Rate limited by Anthropic. Cooldown active (~${remMins}m remaining)`;
          return entry.data;
        }

        result.status = 'warning';
        result.error = `Rate limited by Anthropic. Cooldown active (~${remMins}m remaining)`;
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

      if (data.five_hour) {
        const used = Math.round(data.five_hour.utilization || 0);
        result.primaryWindow.usedPercent = used;
        result.primaryWindow.remainingPercent = Math.max(0, 100 - used);
        result.primaryWindow.resetsAt = data.five_hour.resets_at;
        result.primaryWindow.countdown = formatCountdown(data.five_hour.resets_at);
      }

      if (data.seven_day) {
        const used = Math.round(data.seven_day.utilization || 0);
        result.secondaryWindow.usedPercent = used;
        result.secondaryWindow.remainingPercent = Math.max(0, 100 - used);
        result.secondaryWindow.resetsAt = data.seven_day.resets_at;
        result.secondaryWindow.countdown = formatCountdown(data.seven_day.resets_at);
      }

      if (result.primaryWindow.remainingPercent <= 10 || result.secondaryWindow.remainingPercent <= 10) {
        result.status = 'exceeded';
      } else if (result.primaryWindow.remainingPercent <= 30 || result.secondaryWindow.remainingPercent <= 30) {
        result.status = 'warning';
      } else {
        result.status = 'healthy';
      }

      if (data.seven_day_breakdown) {
        result.extraDetails.breakdown = data.seven_day_breakdown.rows;
      }
      if (data.extra_usage) {
        result.extraDetails.extraCredits = data.extra_usage;
      }

      // Success: update cache and reset cooldown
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

module.exports = { collectClaudeUsage, formatCountdown };
