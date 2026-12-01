const { app, BrowserWindow, Tray, Menu, screen, globalShortcut, ipcMain, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { startServer, broadcastReport, PORT } = require('./server');
const { collectAllUsage, collectSingleUsage, getActiveAccounts } = require('./collectors');
const { AgentFileWatcher } = require('./watcher');
const { discoverAgents, syncDiscoveredConfig } = require('./discovery');

// Prevent multiple instances from running
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let tray = null;
let currentPinMode = 'normal'; // 'normal' | 'pinned-full' | 'mini-widget'
let autoRefreshTimer = null;
let currentRefreshInterval = 3;
let fileWatcher = null;
let savedPosition = null;

function setupAutoRefresh(intervalMinutes) {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  const minutes = Math.max(1, parseInt(intervalMinutes, 10) || 3);
  currentRefreshInterval = minutes;
  autoRefreshTimer = setInterval(async () => {
    try {
      const report = await collectAllUsage();
      broadcastReport(report);
      updateTrayStatus(report);
    } catch (err) {
      console.error('[AutoRefresh] Refresh error:', err.message);
    }
  }, minutes * 60 * 1000);
  console.log(`[AutoRefresh] Timer active: scheduled every ${minutes} minute(s)`);
}

function updateConfigIntervalAndSave(newMinutes) {
  setupAutoRefresh(newMinutes);
  try {
    const configPath = path.join(__dirname, 'config.json');
    let cfg = {};
    if (fs.existsSync(configPath)) {
      cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
    cfg.refreshInterval = newMinutes;
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('config-updated', cfg);
    }
  } catch (err) {
    console.error('[Config] Failed to save config interval:', err.message);
  }
}

// Window size constants
const WINDOW_WIDTH = 440;
const WINDOW_HEIGHT = 630;
const WIDGET_WIDTH = 460;
const WIDGET_HEIGHT = 150;

function getTrayIcon(status) {
  const iconName = status === 'exceeded' ? 'tray-red.png' : (status === 'warning' ? 'tray-yellow.png' : 'tray-green.png');
  const iconPath = path.join(__dirname, 'assets', iconName);
  return nativeImage.createFromPath(iconPath);
}

function updateTrayStatus(report) {
  if (!tray || !report) return;
  tray.setImage(getTrayIcon(report.overallStatus));

  // Build glanceable tooltip
  const lines = ['AI Agent Limits Monitor'];
  if (report.agents) {
    for (const a of report.agents) {
      const left = a.primaryWindow?.remainingPercent !== undefined 
        ? a.primaryWindow.remainingPercent 
        : (100 - (a.primaryWindow?.usedPercent || 0));
      lines.push(`${a.shortName || a.displayName}: ${left}% left`);
    }
  }
  tray.setToolTip(lines.join(' | '));
}

function positionWindowNearTray() {
  if (!mainWindow || !tray) return;

  const trayBounds = tray.getBounds();
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width: screenWidth, height: screenHeight } = primaryDisplay.workAreaSize;

  let x = Math.round(trayBounds.x + (trayBounds.width / 2) - (WINDOW_WIDTH / 2));
  let y = Math.round(trayBounds.y - WINDOW_HEIGHT - 10);

  if (x + WINDOW_WIDTH > screenWidth) {
    x = screenWidth - WINDOW_WIDTH - 15;
  }
  if (x < 15) x = 15;
  if (y < 15) {
    y = Math.max(15, screenHeight - WINDOW_HEIGHT - 15);
  }

  savedPosition = [x, y];
  mainWindow.setPosition(x, y, false);
}

function toggleWindow() {
  if (!mainWindow) return;

  if (mainWindow.isVisible()) {
    if (currentPinMode === 'normal') {
      mainWindow.hide();
    } else {
      if (mainWindow.isFocused()) {
        mainWindow.hide();
      } else {
        mainWindow.focus();
      }
    }
  } else {
    if (!savedPosition) {
      positionWindowNearTray();
    }
    mainWindow.show();
    mainWindow.focus();
  }
}

function buildTrayContextMenu() {
  const isStartWithWindows = app.getLoginItemSettings().openAtLogin;

  return Menu.buildFromTemplate([
    {
      label: 'Open Limits Dashboard',
      click: () => {
        if (!savedPosition) positionWindowNearTray();
        mainWindow.show();
        mainWindow.focus();
      }
    },
    {
      label: 'Refresh All Limits',
      click: async () => {
        const report = await collectAllUsage(null, { force: true });
        broadcastReport(report);
        updateTrayStatus(report);
      }
    },
    {
      label: 'Auto-Detect Installed Agents',
      click: async () => {
        const { discovered, config } = syncDiscoveredConfig();
        if (fileWatcher) fileWatcher.start(getActiveAccounts(config));
        const report = await collectAllUsage();
        broadcastReport(report);
        updateTrayStatus(report);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.reload();
        }
      }
    },
    {
      label: `Auto-Sync: Every ${currentRefreshInterval}m`,
      submenu: [
        { label: 'Every 1 minute', type: 'radio', checked: currentRefreshInterval === 1, click: () => updateConfigIntervalAndSave(1) },
        { label: 'Every 3 minutes', type: 'radio', checked: currentRefreshInterval === 3, click: () => updateConfigIntervalAndSave(3) },
        { label: 'Every 5 minutes', type: 'radio', checked: currentRefreshInterval === 5, click: () => updateConfigIntervalAndSave(5) },
        { label: 'Every 10 minutes', type: 'radio', checked: currentRefreshInterval === 10, click: () => updateConfigIntervalAndSave(10) },
        { label: 'Every 15 minutes', type: 'radio', checked: currentRefreshInterval === 15, click: () => updateConfigIntervalAndSave(15) },
        { label: 'Every 30 minutes', type: 'radio', checked: currentRefreshInterval === 30, click: () => updateConfigIntervalAndSave(30) },
        { label: 'Every 60 minutes (1h)', type: 'radio', checked: currentRefreshInterval === 60, click: () => updateConfigIntervalAndSave(60) },
        ...(![1, 3, 5, 10, 15, 30, 60].includes(currentRefreshInterval) ? [
          { label: `Custom (${currentRefreshInterval} min)`, type: 'radio', checked: true }
        ] : [])
      ]
    },
    { type: 'separator' },
    {
      label: 'Start with Windows',
      type: 'checkbox',
      checked: isStartWithWindows,
      click: (item) => {
        app.setLoginItemSettings({
          openAtLogin: item.checked,
          path: process.execPath
        });
      }
    },
    {
      label: 'Reset Window to Tray',
      click: () => {
        savedPosition = null;
        positionWindowNearTray();
      }
    },
    {
      label: 'Open in Browser',
      click: () => {
        require('electron').shell.openExternal(`http://127.0.0.1:${PORT}`);
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        app.isQuitting = true;
        app.quit();
      }
    }
  ]);
}

function createTray() {
  tray = new Tray(getTrayIcon('healthy'));
  tray.setToolTip('AI Agent Limits Monitor (Click to open)');

  tray.on('click', () => {
    toggleWindow();
  });

  tray.on('right-click', () => {
    tray.popUpContextMenu(buildTrayContextMenu());
  });
}

function createWindow() {
  const iconPath = path.join(__dirname, 'assets', 'app-icon.ico');

  mainWindow = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    minWidth: 320,
    minHeight: 90,
    show: false,
    frame: false,
    transparent: true,
    resizable: true,
    skipTaskbar: true,
    alwaysOnTop: false,
    icon: fs.existsSync(iconPath) ? iconPath : path.join(__dirname, 'assets', 'app-icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  mainWindow.loadURL(`http://127.0.0.1:${PORT}`);

  mainWindow.on('move', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      savedPosition = mainWindow.getPosition();
    }
  });

  mainWindow.on('blur', () => {
    // Only auto-hide on blur if NOT pinned (neither full nor mini widget)
    if (currentPinMode === 'normal' && mainWindow && mainWindow.isVisible()) {
      mainWindow.hide();
    }
  });

  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function applyPinMode(mode) {
  currentPinMode = mode;
  if (!mainWindow || mainWindow.isDestroyed()) return;

  const [currentX, currentY] = mainWindow.getPosition();
  const currentDisplay = screen.getDisplayNearestPoint({ x: currentX, y: currentY });
  const workArea = currentDisplay.workArea;

  if (mode === 'mini-widget') {
    // Compact pinned horizontal dock
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
    mainWindow.setSkipTaskbar(false);
    mainWindow.setBounds({
      x: currentX,
      y: currentY,
      width: WIDGET_WIDTH,
      height: WIDGET_HEIGHT
    }, true);
  } else if (mode === 'pinned-full') {
    // Full dashboard always-on-top, won't hide on blur
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
    mainWindow.setSkipTaskbar(false);

    let targetY = currentY;
    if (targetY + WINDOW_HEIGHT > workArea.y + workArea.height) {
      targetY = Math.max(workArea.y + 10, workArea.y + workArea.height - WINDOW_HEIGHT - 10);
    }
    mainWindow.setBounds({
      x: currentX,
      y: targetY,
      width: WINDOW_WIDTH,
      height: WINDOW_HEIGHT
    }, true);
  } else {
    // Normal tray pop-up (closes on blur)
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setSkipTaskbar(true);

    let targetY = currentY;
    if (targetY + WINDOW_HEIGHT > workArea.y + workArea.height) {
      targetY = Math.max(workArea.y + 10, workArea.y + workArea.height - WINDOW_HEIGHT - 10);
    }
    mainWindow.setBounds({
      x: currentX,
      y: targetY,
      width: WINDOW_WIDTH,
      height: WINDOW_HEIGHT
    }, true);
  }
}

// Second instance focus
app.on('second-instance', () => {
  if (mainWindow) {
    if (!mainWindow.isVisible()) {
      if (!savedPosition) positionWindowNearTray();
      mainWindow.show();
    }
    mainWindow.focus();
  }
});

// IPC Handlers
ipcMain.on('window-minimize', () => {
  if (mainWindow) mainWindow.hide();
});

ipcMain.on('set-pin-mode', (_, mode) => {
  applyPinMode(mode);
});

ipcMain.on('refresh-now', async () => {
  const report = await collectAllUsage(null, { force: true });
  broadcastReport(report);
  updateTrayStatus(report);
});

ipcMain.handle('discover-agents', () => {
  return discoverAgents();
});

ipcMain.handle('sync-discovery', () => {
  return syncDiscoveredConfig();
});

ipcMain.on('set-refresh-interval', (_, minutes) => {
  setupAutoRefresh(minutes);
});

// App Lifecycle
app.whenReady().then(async () => {
  // 1. Auto-discover agents and sync config on launch
  let startupConfig = null;
  try {
    const syncRes = syncDiscoveredConfig();
    startupConfig = syncRes ? syncRes.config : null;
  } catch (e) {
    console.warn('[Discovery] Startup sync warning:', e.message);
  }

  if (!startupConfig) {
    try {
      const configPath = path.join(__dirname, 'config.json');
      if (fs.existsSync(configPath)) {
        startupConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      }
    } catch (_) {}
  }

  const initialInterval = (startupConfig && startupConfig.refreshInterval) ? startupConfig.refreshInterval : 3;

  // 2. Start Mini API / Web Server
  startServer((report) => {
    updateTrayStatus(report);
  }, (newConfig) => {
    if (newConfig && newConfig.refreshInterval) {
      setupAutoRefresh(newConfig.refreshInterval);
    }
    if (fileWatcher) {
      fileWatcher.start(getActiveAccounts(newConfig));
    }
  });

  // 3. Setup Tray & Window
  createTray();
  createWindow();

  // 4. Register Global Hotkey
  try {
    globalShortcut.register('CommandOrControl+Alt+U', () => {
      toggleWindow();
    });
  } catch (e) {
    console.warn('[Hotkey] Could not register global shortcut:', e.message);
  }

  // 5. Initial Collection (only active accounts)
  const initialReport = await collectAllUsage();
  broadcastReport(initialReport);
  updateTrayStatus(initialReport);

  // 6. Setup Recurring Refresh using configured interval
  setupAutoRefresh(initialInterval);

  // 7. Setup Instant File Watcher (targeted single-agent updates)
  fileWatcher = new AgentFileWatcher(async (accountId) => {
    console.log(`[Watcher] Activity detected for ${accountId}, updating single agent...`);
    const report = await collectSingleUsage(accountId);
    if (report) {
      broadcastReport(report);
      updateTrayStatus(report);
    }
  });
  fileWatcher.start();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (autoRefreshTimer) clearInterval(autoRefreshTimer);
  if (fileWatcher) fileWatcher.stop();
});

app.on('window-all-closed', (e) => {
  e.preventDefault(); // Keep background service running in tray
});
