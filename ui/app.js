// AI Agent Limits Monitor - Frontend Controller
const DEFAULT_CONFIG = {
  displayMode: 'remaining', // 'remaining' | 'used'
  pinMode: 'normal',        // 'normal' | 'pinned-full' | 'mini-widget'
  refreshInterval: 3,       // minutes
  accounts: [],
  order: [],
  visibility: {}
};

let currentConfig = { ...DEFAULT_CONFIG };
let currentReport = null;
let syncIntervalTimer = null;

// DOM Elements
const appContainer = document.getElementById('app');
const globalStatusDot = document.getElementById('global-status-dot');
const lastUpdatedText = document.getElementById('last-updated-text');
const btnToggleMode = document.getElementById('btn-toggle-mode');
const modeBadge = document.getElementById('mode-badge');
const btnPinFull = document.getElementById('btn-pin-full');
const btnMiniWidget = document.getElementById('btn-mini-widget');
const btnSettings = document.getElementById('btn-settings');
const btnRefresh = document.getElementById('btn-refresh');
const refreshIcon = document.getElementById('refresh-icon');
const btnMinimize = document.getElementById('btn-minimize');

const mainCardsView = document.getElementById('main-cards-view');
const agentCardsList = document.getElementById('agent-cards-list');
const compactWidgetView = document.getElementById('compact-widget-view');
const compactGrid = document.getElementById('compact-grid');
const mainFooter = document.getElementById('main-footer');
const refreshIntervalLabel = document.getElementById('refresh-interval-label');
const btnQuickConfig = document.getElementById('btn-quick-config');

// Settings Modal Elements
const settingsModal = document.getElementById('settings-modal');
const btnCloseSettings = document.getElementById('btn-close-settings');
const modeRemainingRadio = document.getElementById('mode-remaining');
const modeUsedRadio = document.getElementById('mode-used');
const selectRefreshInterval = document.getElementById('select-refresh-interval');
const customIntervalWrapper = document.getElementById('custom-interval-wrapper');
const inputCustomInterval = document.getElementById('input-custom-interval');
const autoRefreshPill = document.querySelector('.auto-refresh-pill');
const agentOrderList = document.getElementById('agent-order-list');
const btnDetectAgents = document.getElementById('btn-detect-agents');
const detectStatusBanner = document.getElementById('detect-status-banner');
const btnResetDefaults = document.getElementById('btn-reset-defaults');
const btnSaveSettings = document.getElementById('btn-save-settings');

// Add Account Elements
const btnToggleAddAccount = document.getElementById('btn-toggle-add-account');
const addAccountForm = document.getElementById('add-account-form');
const newAccountProvider = document.getElementById('new-account-provider');
const newAccountName = document.getElementById('new-account-name');
const newAccountPath = document.getElementById('new-account-path');
const btnCancelAddAccount = document.getElementById('btn-cancel-add-account');
const btnConfirmAddAccount = document.getElementById('btn-confirm-add-account');

let detectedAgents = null;

// --- Helper Functions ---
function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getAgentLetter(providerId, accountId = '', shortName = '') {
  let letter = 'AI';
  switch (providerId) {
    case 'claude-code': letter = 'C'; break;
    case 'codex': letter = 'X'; break;
    case 'grok': letter = 'G'; break;
    case 'muse': letter = 'M'; break;
    case 'opencode-go': letter = 'O'; break;
    case 'agy': letter = 'A'; break;
  }

  // Check if account is numbered or second
  const match = (accountId || '').match(/[-_](\d+)$/) || (shortName || '').match(/\s*(\d+)$/);
  if (match) {
    const num = parseInt(match[1], 10);
    const subs = ['₀', '₁', '₂', '₃', '₄', '₅', '₆', '₇', '₈', '₉'];
    return letter + (subs[num] || num);
  }
  if ((accountId || '').includes('-second')) {
    return letter + '₂';
  }
  // If this is primary and a second exists:
  if (currentConfig.accounts && currentConfig.accounts.some(a => a.provider === providerId && a.id !== accountId)) {
    if (accountId === 'claude-code' || accountId === 'codex' || accountId === 'agy') {
      return letter + '₁';
    }
  }

  return letter;
}

function getBadgeClass(providerId) {
  switch (providerId) {
    case 'claude-code': return 'badge-claude';
    case 'codex': return 'badge-codex';
    case 'grok': return 'badge-grok';
    case 'muse': return 'badge-muse';
    case 'opencode-go': return 'badge-opencode';
    case 'agy': return 'badge-agy';
    default: return '';
  }
}

function getMetricClass(percent, mode) {
  if (mode === 'remaining') {
    if (percent <= 10) return 'metric-exceeded';
    if (percent <= 30) return 'metric-warning';
    return 'metric-healthy';
  } else {
    // Used mode
    if (percent >= 90) return 'metric-exceeded';
    if (percent >= 70) return 'metric-warning';
    return 'metric-healthy';
  }
}

function calculateLiveCountdown(isoString) {
  if (!isoString) return 'Active';
  const target = new Date(isoString);
  const now = new Date();
  const diffMs = target - now;
  if (diffMs <= 0) return 'Ready / Full Quota';

  const totalSecs = Math.floor(diffMs / 1000);
  const totalMins = Math.floor(totalSecs / 60);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  const secs = totalSecs % 60;

  const timeStr = target.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (hours > 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return `${target.toLocaleDateString([], { weekday: 'short' })} ${timeStr} (${days}d ${remHours}h)`;
  }
  if (hours > 0) {
    return `${timeStr} (in ${hours}h ${mins}m)`;
  }
  return `${timeStr} (in ${mins}m ${secs}s)`;
}

function formatIntervalText(minutes) {
  const m = parseInt(minutes, 10);
  if (isNaN(m) || m <= 1) return 'Every 1m';
  if (m < 60) return `Every ${m}m`;
  if (m % 60 === 0) {
    const h = m / 60;
    return `Every ${h}h`;
  }
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `Every ${h}h ${remM}m`;
}

// --- Configuration Management ---
function loadConfig() {
  try {
    const local = localStorage.getItem('agentMonitorConfig');
    if (local) {
      currentConfig = { ...DEFAULT_CONFIG, ...JSON.parse(local) };
    }
  } catch (_) {}

  // Query server for synchronized config file
  fetch('/api/config')
    .then(r => r.json())
    .then(cfg => {
      if (cfg && typeof cfg === 'object') {
        currentConfig = { ...DEFAULT_CONFIG, ...currentConfig, ...cfg };
        if (currentConfig.refreshInterval) {
          currentConfig.refreshInterval = Math.max(1, parseInt(currentConfig.refreshInterval, 10) || 3);
        }
        applyConfigToUI();
        if (currentReport) renderUI(currentReport);
      }
      fetchDiscoveredAgents();
    })
    .catch(() => {});

  applyConfigToUI();
}

function saveConfig() {
  try {
    localStorage.setItem('agentMonitorConfig', JSON.stringify(currentConfig));
  } catch (_) {}

  fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(currentConfig)
  }).catch(() => {});
}

function applyConfigToUI() {
  modeBadge.innerText = currentConfig.displayMode === 'remaining' ? '% Left' : '% Used';
  
  const refreshMins = Math.max(1, parseInt(currentConfig.refreshInterval, 10) || 3);
  currentConfig.refreshInterval = refreshMins;
  refreshIntervalLabel.innerText = formatIntervalText(refreshMins);

  // Update Pin buttons
  btnPinFull.classList.toggle('active', currentConfig.pinMode === 'pinned-full');
  btnMiniWidget.classList.toggle('active', currentConfig.pinMode === 'mini-widget');

  // Handle Mini Widget vs Full view
  if (currentConfig.pinMode === 'mini-widget') {
    mainCardsView.style.display = 'none';
    mainFooter.style.display = 'none';
    compactWidgetView.classList.remove('hidden');
    appContainer.classList.add('compact-mode');
  } else {
    mainCardsView.style.display = 'flex';
    mainFooter.style.display = 'flex';
    compactWidgetView.classList.add('hidden');
    appContainer.classList.remove('compact-mode');
  }

  // Set Auto Sync Interval (passive cache read fallback; server pushes live updates via SSE)
  if (syncIntervalTimer) clearInterval(syncIntervalTimer);
  const ms = refreshMins * 60 * 1000;
  syncIntervalTimer = setInterval(() => fetchUsage(false), ms);
}

// --- Render Engine ---
function renderUI(report) {
  if (!report || !report.agents) return;
  currentReport = report;

  // Global indicator
  globalStatusDot.className = `status-dot ${report.overallStatus || 'healthy'}`;
  const updatedDate = new Date(report.lastUpdated || Date.now());
  lastUpdatedText.innerText = `Updated ${updatedDate.toLocaleTimeString()}`;

  // Filter and order agents according to currentConfig
  const agentMap = new Map();
  for (const a of report.agents) {
    agentMap.set(a.id || a.providerId, a);
  }

  // Ensure all configured agents are handled in order
  const orderedList = [];
  const orderList = (currentConfig.order && currentConfig.order.length > 0)
    ? currentConfig.order
    : Array.from(agentMap.keys());

  for (const id of orderList) {
    if (agentMap.has(id)) {
      orderedList.push(agentMap.get(id));
      agentMap.delete(id);
    }
  }
  // Append any newly discovered agents
  for (const remaining of agentMap.values()) {
    orderedList.push(remaining);
  }

  const isRemainingMode = currentConfig.displayMode === 'remaining';

  // Render Full Cards
  agentCardsList.innerHTML = '';
  compactGrid.innerHTML = '';

  for (const agent of orderedList) {
    const accountId = agent.id || agent.providerId;
    // Check visibility
    const isVisible = currentConfig.visibility[accountId] !== false;
    if (!isVisible) continue;

    const p1 = agent.primaryWindow || {};
    const p2 = agent.secondaryWindow || {};

    const p1Left = p1.remainingPercent !== undefined ? p1.remainingPercent : Math.max(0, 100 - (p1.usedPercent || 0));
    const p2Left = p2.remainingPercent !== undefined ? p2.remainingPercent : Math.max(0, 100 - (p2.usedPercent || 0));

    const p1Used = p1.usedPercent !== undefined ? p1.usedPercent : Math.max(0, 100 - p1Left);
    const p2Used = p2.usedPercent !== undefined ? p2.usedPercent : Math.max(0, 100 - p2Left);

    // Primary values depending on mode
    const p1MainValue = isRemainingMode ? p1Left : p1Used;
    const p1MainUnit = isRemainingMode ? '% left' : '% used';
    const p1SubValue = isRemainingMode ? p1Used : p1Left;
    const p1SubUnit = isRemainingMode ? '% used' : '% left';
    const p1BarFill = isRemainingMode ? p1Left : p1Used;
    const p1MetricClass = getMetricClass(p1MainValue, currentConfig.displayMode);

    // Secondary values depending on mode
    const p2MainValue = isRemainingMode ? p2Left : p2Used;
    const p2MainUnit = isRemainingMode ? '% left' : '% used';
    const p2SubValue = isRemainingMode ? p2Used : p2Left;
    const p2SubUnit = isRemainingMode ? '% used' : '% left';
    const p2BarFill = isRemainingMode ? p2Left : p2Used;
    const p2MetricClass = getMetricClass(p2MainValue, currentConfig.displayMode);

    const badgeLetter = getAgentLetter(agent.providerId, accountId, agent.shortName);
    const badgeClass = getBadgeClass(agent.providerId);

    const hasError = !!agent.error;
    const tierPillClass = hasError ? (agent.status === 'error' ? 'tier-pill-error' : 'tier-pill-warning') : '';
    const escapedError = escapeHtml(agent.error || '');
    const tierPillTitle = agent.error ? `title="${escapedError}"` : '';
    const tierText = hasError ? `⚠ ${escapeHtml(agent.tier || 'ISSUE')}` : escapeHtml(agent.tier || 'STANDARD');
    const p1CountdownText = (hasError && (!p1.countdown || p1.countdown === 'N/A'))
      ? escapeHtml(agent.error.length > 32 ? agent.error.slice(0, 30) + '...' : agent.error)
      : escapeHtml(p1.countdown || 'N/A');

    const card = document.createElement('div');
    card.className = 'agent-card';
    card.innerHTML = `
      <div class="card-header">
        <div class="agent-identity">
          <div class="agent-badge-icon ${escapeHtml(badgeClass)}">${escapeHtml(badgeLetter)}</div>
          <span class="agent-name">${escapeHtml(agent.displayName)}</span>
        </div>
        <span class="tier-pill ${tierPillClass}" ${tierPillTitle}>${tierText}</span>
      </div>

      <div class="limit-sections">
        <!-- Primary Limit Row -->
        <div class="limit-row">
          <div class="limit-meta">
            <span class="limit-label">${escapeHtml(p1.label || 'Rolling Limit')}</span>
            <div class="limit-stats">
              <span class="limit-percent ${p1MetricClass}">${p1MainValue}${p1MainUnit}</span>
              <span class="limit-sub-badge">(${p1SubValue}${p1SubUnit})</span>
              <span class="limit-countdown" data-reset="${escapeHtml(p1.resetsAt || '')}" ${hasError ? tierPillTitle : ''}>${p1CountdownText}</span>
            </div>
          </div>
          <div class="progress-track">
            <div class="progress-fill ${p1MetricClass}" style="width: ${Math.min(100, Math.max(0, p1BarFill))}%"></div>
          </div>
        </div>

        <!-- Secondary Limit Row -->
        <div class="limit-row">
          <div class="limit-meta">
            <span class="limit-label">${escapeHtml(p2.label || 'Weekly Limit')}</span>
            <div class="limit-stats">
              <span class="limit-percent ${p2MetricClass}">${p2MainValue}${p2MainUnit}</span>
              <span class="limit-sub-badge">(${p2SubValue}${p2SubUnit})</span>
              <span class="limit-countdown" data-reset="${escapeHtml(p2.resetsAt || '')}">${escapeHtml(p2.countdown || 'N/A')}</span>
            </div>
          </div>
          <div class="progress-track">
            <div class="progress-fill ${p2MetricClass}" style="width: ${Math.min(100, Math.max(0, p2BarFill))}%"></div>
          </div>
        </div>
      </div>
    `;

    agentCardsList.appendChild(card);

    // Mini Widget Item
    const compactItem = document.createElement('div');
    compactItem.className = 'compact-item';
    const compactTitle = agent.shortName || agent.displayName.split(' ')[0];
    compactItem.innerHTML = `
      <div class="compact-item-name" title="${escapeHtml(agent.displayName)}">${escapeHtml(compactTitle)}</div>
      <div class="compact-item-percent ${p1MetricClass}">${p1MainValue}%</div>
      <div class="compact-item-sub">${isRemainingMode ? 'left' : 'used'}</div>
    `;
    compactItem.addEventListener('click', () => {
      setPinMode('pinned-full');
    });
    compactGrid.appendChild(compactItem);
  }
}

// Live local countdown ticker (every second)
setInterval(() => {
  const elements = document.querySelectorAll('.limit-countdown[data-reset]');
  for (const el of elements) {
    const iso = el.getAttribute('data-reset');
    if (iso) {
      el.innerText = calculateLiveCountdown(iso);
    }
  }
}, 1000);

// Fetch Data from Server
async function fetchUsage(force = false) {
  refreshIcon.classList.add('spinning');
  try {
    const url = force ? '/api/refresh' : '/api/usage';
    const method = force ? 'POST' : 'GET';
    const res = await fetch(url, { method });
    const data = await res.json();
    renderUI(data.report || data);
  } catch (err) {
    console.error('Fetch error:', err);
    lastUpdatedText.innerText = 'Connection error, retrying...';
  } finally {
    setTimeout(() => refreshIcon.classList.remove('spinning'), 500);
  }
}

// Connect to SSE for Live Watcher Updates
function connectSSE() {
  const evtSource = new EventSource('/api/events');
  evtSource.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      renderUI(data);
    } catch (_) {}
  };
  evtSource.onerror = () => {
    evtSource.close();
    setTimeout(connectSSE, 5000);
  };
}

// --- Pin Mode Actions ---
function setPinMode(mode) {
  currentConfig.pinMode = mode;
  saveConfig();
  applyConfigToUI();
  if (window.electronAPI) {
    window.electronAPI.setPinMode(mode);
  }
}

btnPinFull.addEventListener('click', () => {
  const newMode = currentConfig.pinMode === 'pinned-full' ? 'normal' : 'pinned-full';
  setPinMode(newMode);
});

btnMiniWidget.addEventListener('click', () => {
  const newMode = currentConfig.pinMode === 'mini-widget' ? 'normal' : 'mini-widget';
  setPinMode(newMode);
});

// Fast Display Mode Toggle Button in Titlebar
btnToggleMode.addEventListener('click', () => {
  currentConfig.displayMode = currentConfig.displayMode === 'remaining' ? 'used' : 'remaining';
  saveConfig();
  applyConfigToUI();
  if (currentReport) renderUI(currentReport);
});

btnRefresh.addEventListener('click', () => fetchUsage(true));

btnMinimize.addEventListener('click', () => {
  if (window.electronAPI) {
    window.electronAPI.minimize();
  } else {
    window.close();
  }
});

// --- Settings Modal Controller ---
let wasMiniWidgetBeforeModal = false;

function openSettingsModal() {
  if (currentConfig.pinMode === 'mini-widget') {
    wasMiniWidgetBeforeModal = true;
    mainCardsView.style.display = 'flex';
    mainFooter.style.display = 'flex';
    compactWidgetView.classList.add('hidden');
    appContainer.classList.remove('compact-mode');
    if (window.electronAPI) {
      window.electronAPI.setPinMode('pinned-full');
    }
  } else {
    wasMiniWidgetBeforeModal = false;
  }

  // Populate Radio for display mode
  if (currentConfig.displayMode === 'remaining') {
    modeRemainingRadio.checked = true;
  } else {
    modeUsedRadio.checked = true;
  }

  // Populate Radio for pin mode
  const pinRadios = document.querySelectorAll('input[name="pinMode"]');
  for (const r of pinRadios) {
    r.checked = (r.value === currentConfig.pinMode);
  }

  // Populate interval
  const standardIntervals = ['1', '3', '5', '10', '15', '30', '60'];
  const intervalStr = String(currentConfig.refreshInterval || 3);

  if (standardIntervals.includes(intervalStr)) {
    selectRefreshInterval.value = intervalStr;
    if (customIntervalWrapper) customIntervalWrapper.classList.add('hidden');
    if (inputCustomInterval) inputCustomInterval.value = intervalStr;
  } else {
    selectRefreshInterval.value = 'custom';
    if (customIntervalWrapper) customIntervalWrapper.classList.remove('hidden');
    if (inputCustomInterval) inputCustomInterval.value = intervalStr;
  }

  // Fetch agent discovery status in background to show badges
  fetchDiscoveredAgents();

  // Populate Accounts & Agent Order List
  renderSettingsOrderList();

  // Hide add account form if open
  if (addAccountForm) addAccountForm.classList.add('hidden');

  settingsModal.classList.remove('hidden');
}

async function fetchDiscoveredAgents() {
  try {
    const res = await fetch('/api/discover');
    const data = await res.json();
    if (data && data.discovered) {
      detectedAgents = data.discovered;
      renderSettingsOrderList();
    }
  } catch (_) {}
}

async function runAutoDiscoveryAndSync() {
  if (btnDetectAgents) {
    btnDetectAgents.disabled = true;
    btnDetectAgents.innerHTML = `
      <svg class="icon-detect-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="animation: spin 1s linear infinite;">
        <path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.3"/>
      </svg>
      <span>Scanning...</span>
    `;
  }

  try {
    const res = await fetch('/api/discover', { method: 'POST' });
    const data = await res.json();
    if (data && data.ok) {
      detectedAgents = data.discovered;
      if (data.config) {
        if (data.config.accounts) currentConfig.accounts = data.config.accounts;
        if (data.config.order) currentConfig.order = data.config.order;
        if (data.config.visibility) currentConfig.visibility = { ...currentConfig.visibility, ...data.config.visibility };
      }
      renderSettingsOrderList();

      const totalCount = Object.keys(detectedAgents).length;
      const activeCount = Object.values(detectedAgents).filter(d => d.installed && (d.authenticated || d.provider === 'muse' || d.provider === 'opencode-go' || d.provider === 'agy')).length;
      if (detectStatusBanner) {
        detectStatusBanner.textContent = `✓ Auto-detected ${activeCount}/${totalCount} accounts active on this computer. Accounts list updated!`;
        detectStatusBanner.classList.remove('hidden');
        setTimeout(() => {
          if (detectStatusBanner) detectStatusBanner.classList.add('hidden');
        }, 5000);
      }

      saveConfig();
    }
  } catch (err) {
    console.error('Failed to run discovery:', err);
  } finally {
    if (btnDetectAgents) {
      btnDetectAgents.disabled = false;
      btnDetectAgents.innerHTML = `
        <svg class="icon-detect-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="11" cy="11" r="8"></circle>
          <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
        </svg>
        <span>Auto-Detect</span>
      `;
    }
  }
}

function closeSettingsModal() {
  settingsModal.classList.add('hidden');
  if (wasMiniWidgetBeforeModal && currentConfig.pinMode === 'mini-widget') {
    setPinMode('mini-widget');
  }
}

// Close on Escape key
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !settingsModal.classList.contains('hidden')) {
    closeSettingsModal();
  }
});

function renderSettingsOrderList() {
  agentOrderList.innerHTML = '';
  
  // Make sure accounts and order are synced
  const accountsMap = new Map();
  if (Array.isArray(currentConfig.accounts)) {
    for (const acc of currentConfig.accounts) {
      accountsMap.set(acc.id, acc);
    }
  }

  // Ensure config.order has all items
  const orderList = Array.isArray(currentConfig.order) && currentConfig.order.length > 0
    ? [...currentConfig.order]
    : Array.from(accountsMap.keys());

  orderList.forEach((accountId, index) => {
    const acc = accountsMap.get(accountId) || (detectedAgents ? detectedAgents[accountId] : null) || {
      id: accountId,
      provider: accountId.split('-')[0] || 'codex',
      displayName: accountId
    };

    const isVisible = currentConfig.visibility[accountId] !== false;
    const disc = detectedAgents ? detectedAgents[accountId] : null;

    let badgeHtml = '';
    if (disc) {
      if (disc.installed && (disc.authenticated || disc.provider === 'muse' || disc.provider === 'opencode-go' || disc.provider === 'agy')) {
        badgeHtml = `<span class="detect-pill detected" title="${escapeHtml(disc.path || '')}">✓ Installed</span>`;
      } else if (disc.installed) {
        badgeHtml = `<span class="detect-pill warning" title="${escapeHtml(disc.details)}">⚠️ Needs Auth</span>`;
      } else {
        badgeHtml = `<span class="detect-pill missing" title="Not found on this computer">Not Found</span>`;
      }
    }

    const isSystemPreset = ['claude-code', 'codex', 'grok', 'muse', 'opencode-go', 'agy'].includes(accountId);
    const escapedId = escapeHtml(accountId);
    const deleteBtnHtml = !isSystemPreset
      ? `<button class="btn-delete-account" data-id="${escapedId}" title="Remove account profile">✕</button>`
      : '';

    const badgeClass = getBadgeClass(acc.provider);
    const badgeLetter = getAgentLetter(acc.provider, acc.id, acc.shortName);

    const row = document.createElement('div');
    row.className = 'agent-order-row';
    row.innerHTML = `
      <div class="order-agent-info">
        <input type="checkbox" class="order-checkbox" id="check-${escapedId}" ${isVisible ? 'checked' : ''}>
        <div class="agent-badge-icon ${escapeHtml(badgeClass)}">${escapeHtml(badgeLetter)}</div>
        <div class="agent-label-col">
          <label for="check-${escapedId}" class="order-agent-name" title="${escapeHtml(acc.authPath || '')}">${escapeHtml(acc.displayName || accountId)}</label>
          ${badgeHtml}
        </div>
      </div>
      <div class="order-actions">
        ${deleteBtnHtml}
        <button class="btn-arrow" data-action="up" data-index="${index}" ${index === 0 ? 'disabled' : ''} title="Move Up">▲</button>
        <button class="btn-arrow" data-action="down" data-index="${index}" ${index === orderList.length - 1 ? 'disabled' : ''} title="Move Down">▼</button>
      </div>
    `;

    // Checkbox toggle
    const chk = row.querySelector('.order-checkbox');
    chk.addEventListener('change', () => {
      currentConfig.visibility[accountId] = chk.checked;
    });

    // Delete custom account
    const delBtn = row.querySelector('.btn-delete-account');
    if (delBtn) {
      delBtn.addEventListener('click', () => {
        if (confirm(`Remove profile "${acc.displayName || accountId}"?`)) {
          currentConfig.accounts = (currentConfig.accounts || []).filter(a => a.id !== accountId);
          currentConfig.order = (currentConfig.order || []).filter(id => id !== accountId);
          delete currentConfig.visibility[accountId];
          renderSettingsOrderList();
          saveConfig();
        }
      });
    }

    // Up / Down buttons
    row.querySelectorAll('.btn-arrow').forEach(btn => {
      btn.addEventListener('click', () => {
        const action = btn.getAttribute('data-action');
        const idx = parseInt(btn.getAttribute('data-index'), 10);
        if (action === 'up' && idx > 0) {
          const temp = currentConfig.order[idx];
          currentConfig.order[idx] = currentConfig.order[idx - 1];
          currentConfig.order[idx - 1] = temp;
          renderSettingsOrderList();
        } else if (action === 'down' && idx < currentConfig.order.length - 1) {
          const temp = currentConfig.order[idx];
          currentConfig.order[idx] = currentConfig.order[idx + 1];
          currentConfig.order[idx + 1] = temp;
          renderSettingsOrderList();
        }
      });
    });

    agentOrderList.appendChild(row);
  });
}

// Add Account Actions
if (btnToggleAddAccount) {
  btnToggleAddAccount.addEventListener('click', () => {
    addAccountForm.classList.toggle('hidden');
    if (!addAccountForm.classList.contains('hidden')) {
      newAccountName.focus();
    }
  });
}

if (newAccountProvider) {
  newAccountProvider.addEventListener('change', () => {
    if (newAccountProvider.value === 'agy') {
      newAccountName.placeholder = 'Account Name (e.g. AGY 2 Docker)';
      newAccountPath.placeholder = 'Docker Profile (e.g. agy2) or path to agy2 shim';
    } else {
      newAccountName.placeholder = 'Account Name (e.g. Codex Work)';
      newAccountPath.placeholder = 'Path to auth.json or .credentials.json';
    }
  });
}

if (btnCancelAddAccount) {
  btnCancelAddAccount.addEventListener('click', () => {
    addAccountForm.classList.add('hidden');
    newAccountName.value = '';
    newAccountPath.value = '';
  });
}

if (btnConfirmAddAccount) {
  btnConfirmAddAccount.addEventListener('click', () => {
    const provider = newAccountProvider.value;
    let name = newAccountName.value.trim();
    let authPath = newAccountPath.value.trim();

    if (!name) {
      const existingOfProvider = (currentConfig.accounts || []).filter(a => a.provider === provider).length;
      name = `${provider.toUpperCase()} (${existingOfProvider + 1})`;
    }

    const timestamp = Date.now().toString().slice(-4);
    const newId = `${provider}-${timestamp}`;
    const shortName = `${name.split(' ')[0]} ${timestamp}`;

    if (!Array.isArray(currentConfig.accounts)) currentConfig.accounts = [];
    if (!Array.isArray(currentConfig.order)) currentConfig.order = [];

    const newAccount = {
      id: newId,
      provider: provider,
      displayName: name,
      shortName: shortName,
      authPath: authPath || undefined
    };

    if (provider === 'agy') {
      const isDockerName = authPath && !authPath.includes('\\') && !authPath.includes('/') && authPath.trim().length > 0;
      if (isDockerName) {
        newAccount.dockerProfile = authPath.trim();
        newAccount.authPath = undefined;
      } else if (name.toLowerCase().includes('2') || name.toLowerCase().includes('docker')) {
        newAccount.dockerProfile = 'agy2';
      }
    }

    currentConfig.accounts.push(newAccount);
    currentConfig.order.push(newId);
    currentConfig.visibility[newId] = true;

    // Reset and hide form
    newAccountName.value = '';
    newAccountPath.value = '';
    addAccountForm.classList.add('hidden');

    renderSettingsOrderList();
    saveConfig();
  });
}

if (selectRefreshInterval) {
  selectRefreshInterval.addEventListener('change', () => {
    if (selectRefreshInterval.value === 'custom') {
      if (customIntervalWrapper) customIntervalWrapper.classList.remove('hidden');
      if (inputCustomInterval) {
        if (!inputCustomInterval.value) {
          inputCustomInterval.value = currentConfig.refreshInterval || 15;
        }
        inputCustomInterval.focus();
        inputCustomInterval.select();
      }
    } else {
      if (customIntervalWrapper) customIntervalWrapper.classList.add('hidden');
      if (inputCustomInterval) {
        inputCustomInterval.value = selectRefreshInterval.value;
      }
    }
  });
}

btnSettings.addEventListener('click', openSettingsModal);
btnQuickConfig.addEventListener('click', openSettingsModal);
if (autoRefreshPill) {
  autoRefreshPill.style.cursor = 'pointer';
  autoRefreshPill.title = 'Click to configure auto-sync frequency';
  autoRefreshPill.addEventListener('click', openSettingsModal);
}
btnCloseSettings.addEventListener('click', closeSettingsModal);
if (btnDetectAgents) {
  btnDetectAgents.addEventListener('click', runAutoDiscoveryAndSync);
}

btnResetDefaults.addEventListener('click', () => {
  currentConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  saveConfig();
  runAutoDiscoveryAndSync();
  applyConfigToUI();
  if (window.electronAPI) {
    window.electronAPI.setPinMode('normal');
    if (window.electronAPI.setRefreshInterval) {
      window.electronAPI.setRefreshInterval(DEFAULT_CONFIG.refreshInterval);
    }
  }
  closeSettingsModal();
});

btnSaveSettings.addEventListener('click', () => {
  // Read display mode
  currentConfig.displayMode = modeRemainingRadio.checked ? 'remaining' : 'used';

  // Read pin mode
  const checkedPin = document.querySelector('input[name="pinMode"]:checked');
  if (checkedPin) {
    currentConfig.pinMode = checkedPin.value;
  }

  // Read refresh interval
  const intervalVal = selectRefreshInterval.value;
  if (intervalVal === 'custom') {
    const customNum = parseInt(inputCustomInterval.value, 10);
    if (!isNaN(customNum) && customNum >= 1) {
      currentConfig.refreshInterval = Math.min(1440, Math.max(1, customNum));
    } else {
      currentConfig.refreshInterval = 15;
    }
  } else {
    currentConfig.refreshInterval = parseInt(intervalVal, 10) || 3;
  }

  saveConfig();
  applyConfigToUI();
  if (window.electronAPI) {
    window.electronAPI.setPinMode(currentConfig.pinMode);
    if (window.electronAPI.setRefreshInterval) {
      window.electronAPI.setRefreshInterval(currentConfig.refreshInterval);
    }
  }
  closeSettingsModal();
  if (currentReport) renderUI(currentReport);
});

if (window.electronAPI && window.electronAPI.onConfigUpdated) {
  window.electronAPI.onConfigUpdated((cfg) => {
    if (cfg && cfg.refreshInterval) {
      currentConfig.refreshInterval = Math.max(1, parseInt(cfg.refreshInterval, 10) || 3);
      applyConfigToUI();
    }
  });
}

// Close modal on outside click
settingsModal.addEventListener('click', (e) => {
  if (e.target === settingsModal) {
    closeSettingsModal();
  }
});

// Platform-aware UI hints
const shortcutKbd = document.getElementById('shortcut-kbd');
const isMacPlatform = (window.electronAPI && window.electronAPI.platform === 'darwin')
  || (navigator.platform && navigator.platform.toLowerCase().includes('mac'));
if (shortcutKbd && isMacPlatform) {
  shortcutKbd.textContent = '⌘⌥U';
}

const openWebLink = document.getElementById('btn-open-web');
if (openWebLink && window.location && window.location.origin) {
  openWebLink.href = window.location.origin;
}

// Boot Application
loadConfig();
fetchUsage();
connectSSE();
