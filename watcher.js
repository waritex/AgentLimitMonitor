const fs = require('fs');
const path = require('path');
const os = require('os');
const { getActiveAccounts, getConfig } = require('./collectors');
const { getIsInternalGrokWrite } = require('./collectors/grok');

class AgentFileWatcher {
  constructor(onAgentActive) {
    this.onAgentActive = onAgentActive;
    this.watchers = [];
    this.debounceTimers = new Map();
    this.lastTriggerTimes = new Map();
  }

  watch(filePath, accountId) {
    if (!filePath) return;
    if (!fs.existsSync(filePath)) {
      const dir = path.dirname(filePath);
      if (fs.existsSync(dir)) {
        this.watchDir(dir, path.basename(filePath), accountId);
      }
      return;
    }

    try {
      const watcher = fs.watch(filePath, (eventType) => {
        if (eventType === 'change') {
          this.triggerDebounced(accountId);
        }
      });
      this.watchers.push(watcher);
    } catch (e) {
      console.warn(`[Watcher] Failed to watch ${filePath}:`, e.message);
    }
  }

  watchDir(dirPath, targetFile, accountId) {
    if (!dirPath || !fs.existsSync(dirPath)) return;
    try {
      const watcher = fs.watch(dirPath, (eventType, filename) => {
        if (filename && filename.includes(targetFile)) {
          this.triggerDebounced(accountId);
        }
      });
      this.watchers.push(watcher);
    } catch (e) {
      console.warn(`[Watcher] Failed to watch dir ${dirPath}:`, e.message);
    }
  }

  triggerDebounced(accountId) {
    // If Grok is currently writing its own refreshed token, ignore internal write
    if (accountId.startsWith('grok') && typeof getIsInternalGrokWrite === 'function' && getIsInternalGrokWrite()) {
      return;
    }

    // Check account visibility before scheduling
    const cfg = getConfig();
    if (cfg.visibility && cfg.visibility[accountId] === false) {
      return; // Do not trigger for disabled/hidden models!
    }

    if (this.debounceTimers.has(accountId)) {
      clearTimeout(this.debounceTimers.get(accountId));
    }

    const timer = setTimeout(() => {
      this.debounceTimers.delete(accountId);

      // Enforce minimum 10-second cooldown between watcher triggers per account
      const now = Date.now();
      const lastTrigger = this.lastTriggerTimes.get(accountId) || 0;
      if (now - lastTrigger < 10000) {
        return;
      }
      this.lastTriggerTimes.set(accountId, now);

      if (typeof this.onAgentActive === 'function') {
        this.onAgentActive(accountId);
      }
    }, 4000); // 4-second debounce to let model turn finalize

    this.debounceTimers.set(accountId, timer);
  }

  start(accounts = null) {
    this.stop();
    // Only watch ACTIVE (visible) accounts!
    const list = accounts || getActiveAccounts();

    for (const acc of list) {
      const authDir = acc.authPath ? path.dirname(acc.authPath) : null;
      if (acc.provider === 'claude-code' && authDir) {
        this.watch(path.join(authDir, 'stats-cache.json'), acc.id);
        this.watch(path.join(authDir, '.credentials.json'), acc.id);
      } else if (acc.provider === 'codex' && authDir) {
        this.watch(path.join(authDir, 'logs_2.sqlite-wal'), acc.id);
        this.watch(path.join(authDir, 'auth.json'), acc.id);
        this.watch(path.join(authDir, 'thread_history_1.sqlite-wal'), acc.id);
      } else if (acc.provider === 'grok' && authDir) {
        this.watch(path.join(authDir, 'auth.json'), acc.id);
        this.watch(path.join(authDir, 'settings_cache.json'), acc.id);
        this.watch(path.join(authDir, 'logs', 'unified.jsonl'), acc.id);
      } else if (acc.provider === 'opencode-go') {
        const home = os.homedir();
        this.watch(path.join(home, '.local', 'share', 'opencode', 'opencode.db-wal'), acc.id);
      } else if (acc.provider === 'agy') {
        if (acc.dockerProfile) {
          // Watch Docker profile config
          const home = os.homedir();
          this.watch(path.join(home, '.agy-docker', 'profiles', `${acc.dockerProfile}.json`), acc.id);
        } else {
          // Host AGY: watch Antigravity IDE globalStorage state DB
          const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
          this.watch(path.join(appData, 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb'), acc.id);
        }
      }
    }

    console.log(`[Watcher] Agent file watchers initialized for ${list.length} active accounts.`);
  }

  stop() {
    for (const w of this.watchers) {
      try { w.close(); } catch (_) {}
    }
    this.watchers = [];
    for (const t of this.debounceTimers.values()) {
      clearTimeout(t);
    }
    this.debounceTimers.clear();
  }
}

module.exports = { AgentFileWatcher };
