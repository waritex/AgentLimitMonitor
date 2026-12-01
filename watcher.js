const fs = require('fs');
const path = require('path');
const os = require('os');
const { getActiveAccounts, getConfig } = require('./collectors');
const { getIsInternalGrokWrite } = require('./collectors/grok');
const { getAntigravityVscdbPath, getOpenCodeDbPath } = require('./lib/paths');

class AgentFileWatcher {
  constructor(onAgentActive) {
    this.onAgentActive = onAgentActive;
    // Map: dirPath -> { watcher, targets: Map<basename, Set<accountId>> }
    this.dirWatchers = new Map();
    this.debounceTimers = new Map();
    this.lastTriggerTimes = new Map();
  }

  watch(filePath, accountId) {
    if (!filePath) return;
    const dirPath = path.dirname(filePath);
    const targetName = path.basename(filePath);
    if (!dirPath || !fs.existsSync(dirPath)) return;

    let entry = this.dirWatchers.get(dirPath);
    if (!entry) {
      const targets = new Map();
      try {
        const watcher = fs.watch(dirPath, (eventType, filename) => {
          if (!filename) return;
          for (const [target, accountIds] of targets.entries()) {
            if (filename === target || filename.includes(target)) {
              for (const id of accountIds) {
                this.triggerDebounced(id);
              }
            }
          }
        });
        entry = { watcher, targets };
        this.dirWatchers.set(dirPath, entry);
      } catch (e) {
        console.warn(`[Watcher] Failed to watch dir ${dirPath}:`, e.message);
        return;
      }
    }

    if (!entry.targets.has(targetName)) {
      entry.targets.set(targetName, new Set());
    }
    entry.targets.get(targetName).add(accountId);
  }

  triggerDebounced(accountId) {
    if (accountId.startsWith('grok') && typeof getIsInternalGrokWrite === 'function' && getIsInternalGrokWrite()) {
      return;
    }

    const cfg = getConfig();
    if (cfg.visibility && cfg.visibility[accountId] === false) {
      return;
    }

    if (this.debounceTimers.has(accountId)) {
      clearTimeout(this.debounceTimers.get(accountId));
    }

    const timer = setTimeout(() => {
      this.debounceTimers.delete(accountId);

      const now = Date.now();
      const lastTrigger = this.lastTriggerTimes.get(accountId) || 0;
      if (now - lastTrigger < 10000) {
        return;
      }
      this.lastTriggerTimes.set(accountId, now);

      if (typeof this.onAgentActive === 'function') {
        this.onAgentActive(accountId);
      }
    }, 4000);

    this.debounceTimers.set(accountId, timer);
  }

  start(accounts = null) {
    this.stop();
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
        this.watch(getOpenCodeDbPath(), acc.id);
      } else if (acc.provider === 'agy') {
        if (acc.dockerProfile) {
          const home = os.homedir();
          this.watch(path.join(home, '.agy-docker', 'profiles', `${acc.dockerProfile}.json`), acc.id);
        } else {
          this.watch(getAntigravityVscdbPath(), acc.id);
        }
      }
    }

    console.log(`[Watcher] Agent file watchers initialized for ${list.length} active accounts (${this.dirWatchers.size} dirs).`);
  }

  stop() {
    for (const entry of this.dirWatchers.values()) {
      try { entry.watcher.close(); } catch (_) {}
    }
    this.dirWatchers.clear();
    for (const t of this.debounceTimers.values()) {
      clearTimeout(t);
    }
    this.debounceTimers.clear();
  }
}

module.exports = { AgentFileWatcher };
