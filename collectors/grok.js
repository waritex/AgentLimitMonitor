const fs = require('fs');
const path = require('path');
const os = require('os');
const { formatCountdown } = require('./claude');

const USER_HOME = os.homedir();
const AUTH_PATH = path.join(USER_HOME, '.grok', 'auth.json');
const SETTINGS_PATH = path.join(USER_HOME, '.grok', 'settings_cache.json');

// In-memory cache & rate limit protection
// Map: accountId -> { data, timestamp, cooldownUntil, inFlightPromise }
const grokCache = new Map();
const CACHE_TTL_MS = 60 * 1000; // 60s cache

let isInternalGrokWrite = false;

/**
 * Proactively or reactively refresh Grok OAuth2/OIDC token using refresh_token.
 * Updates in-memory entry and writes back to ~/.grok/auth.json.
 */
async function refreshGrokToken(entry, authPath, fullAuthData, profileKey) {
  if (!entry || !entry.refresh_token) {
    return false;
  }

  const tokenEndpoint = (entry.oidc_issuer || 'https://auth.x.ai') + '/oauth2/token';
  const clientId = entry.oidc_client_id || 'b1a00492-073a-47ea-816f-4c329264a828';

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: entry.refresh_token
  });

  try {
    const res = await fetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(10000)
    });

    if (!res.ok) {
      const errText = await res.text();
      console.warn('[Grok Collector] Token refresh request failed:', res.status, errText.slice(0, 100));
      return false;
    }

    const data = await res.json();
    if (!data.access_token) {
      console.warn('[Grok Collector] No access_token returned from refresh endpoint');
      return false;
    }

    entry.key = data.access_token;
    if (data.refresh_token) {
      entry.refresh_token = data.refresh_token;
    }
    const expiresInSecs = Number(data.expires_in) || 3600;
    entry.expires_at = new Date(Date.now() + expiresInSecs * 1000).toISOString();

    if (fullAuthData && profileKey && authPath) {
      fullAuthData[profileKey] = entry;
      try {
        isInternalGrokWrite = true;
        fs.writeFileSync(authPath, JSON.stringify(fullAuthData, null, 2), 'utf8');
        setTimeout(() => { isInternalGrokWrite = false; }, 3000);
        console.log('[Grok Collector] Successfully refreshed and persisted Grok token to auth.json');
      } catch (writeErr) {
        isInternalGrokWrite = false;
        console.warn('[Grok Collector] Failed to write refreshed token to auth.json:', writeErr.message);
      }
    }

    return true;
  } catch (err) {
    console.warn('[Grok Collector] Exception during Grok token refresh:', err.message);
    return false;
  }
}

async function collectGrokUsage(options = {}) {
  const accountId = options.id || 'grok';
  const providerId = options.provider || 'grok';
  const displayName = options.displayName || 'Grok (xAI)';
  const shortName = options.shortName || 'Grok';
  const authPath = options.authPath || AUTH_PATH;
  const settingsPath = options.settingsPath || path.join(path.dirname(authPath), 'settings_cache.json');
  const force = !!options.force;
  const now = Date.now();

  let entry = grokCache.get(accountId);
  if (!entry) {
    entry = { data: null, timestamp: 0, cooldownUntil: 0, inFlightPromise: null };
    grokCache.set(accountId, entry);
  }

  // 1. If currently in cooldown, return cached data
  if (entry.cooldownUntil && now < entry.cooldownUntil) {
    const remMins = Math.ceil((entry.cooldownUntil - now) / 60000);
    if (entry.data) {
      entry.data.status = 'warning';
      entry.data.error = `Rate limited by xAI. Cooldown active (~${remMins}m remaining)`;
      return entry.data;
    }
  }

  // 2. Return fresh cached data if not forced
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
      badge: 'xAI',
      tier: 'SuperGrok',
      status: 'healthy',
      primaryWindow: {
        label: 'Monthly Credits Limit',
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: null,
        countdown: 'N/A'
      },
      secondaryWindow: {
        label: 'Billing Cycle',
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
        result.error = `Grok auth file not found (${path.basename(path.dirname(authPath))})`;
        return result;
      }

      let authData = {};
      try {
        const raw = fs.readFileSync(authPath, 'utf8');
        authData = JSON.parse(raw);
      } catch (e) {
        result.status = 'warning';
        result.error = 'Failed to parse auth.json';
        return result;
      }

      let profileKey = null;
      let profileEntry = null;

      for (const [k, v] of Object.entries(authData)) {
        if (v && typeof v === 'object' && (v.key || v.refresh_token)) {
          profileKey = k;
          profileEntry = v;
          break;
        }
      }

      if (!profileEntry || (!profileEntry.key && !profileEntry.refresh_token)) {
        result.status = 'warning';
        result.error = 'No Grok credentials found in auth.json (Run grok login)';
        return result;
      }

      if (profileEntry.email) {
        result.extraDetails.account = profileEntry.email;
      }

      if (fs.existsSync(settingsPath)) {
        try {
          const rawSettings = fs.readFileSync(settingsPath, 'utf8');
          const settingsJson = JSON.parse(rawSettings);
          if (settingsJson.payload) {
            const payload = JSON.parse(settingsJson.payload);
            const s = payload.settings || {};
            if (s.subscription_tier_display) {
              result.tier = s.subscription_tier_display;
            }
            if (s.default_model) {
              result.extraDetails.defaultModel = s.default_model;
            }
          }
        } catch (_) {}
      }

      const expiresAt = profileEntry.expires_at ? new Date(profileEntry.expires_at).getTime() : null;
      const isExpired = !profileEntry.key || (expiresAt && Date.now() >= expiresAt - 60000);

      let token = profileEntry.key;
      let refreshed = false;

      if (isExpired && profileEntry.refresh_token) {
        refreshed = await refreshGrokToken(profileEntry, authPath, authData, profileKey);
        if (refreshed) {
          token = profileEntry.key;
        }
      }

      if (!token) {
        result.status = 'warning';
        result.error = 'No valid Grok access token (Refresh failed, run grok login)';
        return result;
      }

      let resp = await fetch('https://cli-chat-proxy.grok.com/v1/billing?format=credits', {
        headers: {
          'Authorization': `Bearer ${token}`,
          'User-Agent': 'grok-cli/1.0.88'
        },
        signal: AbortSignal.timeout(8000)
      });

      if (resp.status === 401 && !refreshed && profileEntry.refresh_token) {
        console.log('[Grok Collector] Received 401, attempting token refresh...');
        const ok = await refreshGrokToken(profileEntry, authPath, authData, profileKey);
        if (ok) {
          token = profileEntry.key;
          resp = await fetch('https://cli-chat-proxy.grok.com/v1/billing?format=credits', {
            headers: {
              'Authorization': `Bearer ${token}`,
              'User-Agent': 'grok-cli/1.0.88'
            },
            signal: AbortSignal.timeout(8000)
          });
        }
      }

      if (resp.status === 429) {
        const retrySec = parseInt(resp.headers.get('retry-after') || '120', 10);
        entry.cooldownUntil = Date.now() + (retrySec * 1000);
        const remMins = Math.ceil(retrySec / 60);

        if (entry.data) {
          entry.data.status = 'warning';
          entry.data.error = `Rate limited by xAI. Cooldown active (~${remMins}m remaining)`;
          return entry.data;
        }

        result.status = 'warning';
        result.error = `Rate limited by xAI. Cooldown active (~${remMins}m remaining)`;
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
        result.status = 'warning';
        result.error = `HTTP ${resp.status}: ${errText.slice(0, 100)}`;
        return result;
      }

      const data = await resp.json();
      const config = data.config || {};

      const usedPercent = Math.round(Number(config.creditUsagePercent) || 0);
      const remainingPercent = Math.max(0, 100 - usedPercent);

      result.primaryWindow.usedPercent = usedPercent;
      result.primaryWindow.remainingPercent = remainingPercent;

      if (config.currentPeriod) {
        if (config.currentPeriod.type === 'USAGE_PERIOD_TYPE_WEEKLY') {
          result.primaryWindow.label = 'Weekly Credits Limit';
        }
        if (config.currentPeriod.end) {
          const resetDate = new Date(config.currentPeriod.end);
          result.primaryWindow.resetsAt = resetDate.toISOString();
          result.primaryWindow.countdown = formatCountdown(resetDate);
        }
      }

      if (config.billingPeriodEnd) {
        const cycleDate = new Date(config.billingPeriodEnd);
        result.secondaryWindow.resetsAt = cycleDate.toISOString();
        result.secondaryWindow.countdown = formatCountdown(cycleDate);
        result.secondaryWindow.usedPercent = usedPercent;
        result.secondaryWindow.remainingPercent = remainingPercent;

        const pStart = new Date(config.billingPeriodStart || config.currentPeriod?.start || 0);
        const days = Math.round((cycleDate - pStart) / (1000 * 60 * 60 * 24));
        result.secondaryWindow.label = days <= 8 ? 'Weekly Cycle' : 'Monthly Cycle';
      }

      if (config.productUsage && Array.isArray(config.productUsage) && config.productUsage.length > 0) {
        const p = config.productUsage[0];
        if (p.product) {
          result.extraDetails.product = p.product;
        }
      }

      if (config.prepaidBalance && config.prepaidBalance.val !== undefined && config.prepaidBalance.val > 0) {
        result.extraDetails.prepaidBalance = `$${config.prepaidBalance.val}`;
      }

      if (result.primaryWindow.remainingPercent <= 10) {
        result.status = 'exceeded';
      } else if (result.primaryWindow.remainingPercent <= 30) {
        result.status = 'warning';
      } else {
        result.status = 'healthy';
      }

      entry.data = result;
      entry.timestamp = Date.now();
      entry.cooldownUntil = 0;
      return result;

    } catch (err) {
      if (entry.data) {
        entry.data.status = 'warning';
        entry.data.error = err.message || 'Collector request failed';
        return entry.data;
      }
      result.status = 'error';
      result.error = err.message || 'Collector request failed';
      return result;
    } finally {
      entry.inFlightPromise = null;
    }
  })();

  return entry.inFlightPromise;
}

module.exports = { collectGrokUsage, refreshGrokToken, getIsInternalGrokWrite: () => isInternalGrokWrite };
