const { app, BrowserWindow, Tray, Menu, screen, globalShortcut, ipcMain, nativeImage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { startServer, stopServer, broadcastReport, getServerPort } = require('./server');
const { collectAllUsage, collectSingleUsage, getActiveAccounts } = require('./collectors');
const { AgentFileWatcher } = require('./watcher');
const { discoverAgents, syncDiscoveredConfig } = require('./discovery');
const { readConfig, writeConfig, isPortableMode, resolveAssetPath } = require('./lib/paths');
const { hydrateGuiPath } = require('./lib/platform');
const { getAutostartLabel, getAutostartEnabled, setAutostartEnabled } = require('./lib/autostart');

// Prevent multiple instances from running
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

if (process.platform === 'win32') {
  app.setAppUserModelId('com.waritex.agentlimitsmonitor');
}
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-transparent-visuals');
}

let mainWindow = null;
let tray = null;
let currentPinMode = 'normal'; // 'normal' | 'pinned-full' | 'mini-widget'
let autoRefreshTimer = null;
let currentRefreshInterval = 3;
let fileWatcher = null;
let savedPosition = null;

function refreshTrayContextMenu() {
  if (tray && process.platform === 'linux') {
    tray.setContextMenu(buildTrayContextMenu());
  }
}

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
  refreshTrayContextMenu();
  console.log(`[AutoRefresh] Timer active: scheduled every ${minutes} minute(s)`);
}

function updateConfigIntervalAndSave(newMinutes) {
  setupAutoRefresh(newMinutes);
  try {
    const cfg = readConfig({});
    cfg.refreshInterval = newMinutes;
    writeConfig(cfg);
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
  const iconPath = resolveAssetPath(iconName);
  let img = nativeImage.createFromPath(iconPath);
  if (process.platform === 'darwin' && !img.isEmpty()) {
    img = img.resize({ width: 16, height: 16 });
  }
  return img;
}

function updateTrayStatus(report) {
  if (!tray || !report) return;
  tray.setImage(getTrayIcon(report.overallStatus));

  const lines = ['AI Agent Limits Monitor'];
  if (report.agents) {
    for (const a of report.agents) {
      const left = a.primaryWindow?.remainingPercent !== undefined
        ? a.primaryWindow.remainingPercent
        : (100 - (a.primaryWindow?.usedPercent || 0));
      lines.push(`${a.shortName || a.displayName}: ${left}% left`);
    }
  }
  let tooltip = lines.join(' | ');
  if (process.platform === 'win32' && tooltip.length > 127) {
    tooltip = tooltip.slice(0, 124) + '...';
  }
  tray.setToolTip(tooltip);
}

function positionWindowNearTray() {
  if (!mainWindow || !tray) return;

  const trayBounds = tray.getBounds();
  const hasTrayBounds = trayBounds && (trayBounds.width > 0 || trayBounds.height > 0);
  const display = hasTrayBounds
    ? screen.getDisplayNearestPoint({ x: trayBounds.x, y: trayBounds.y })
    : screen.getPrimaryDisplay();
  const wa = display.workArea;
  const [winW, winH] = mainWindow.getSize();

  let x;
  let y;

  if (!hasTrayBounds) {
    // Linux AppIndicator often reports {0,0,0,0}; dock to top-right of work area
    x = wa.x + wa.width - winW - 15;
    y = wa.y + 15;
  } else {
    x = Math.round(trayBounds.x + (trayBounds.width / 2) - (winW / 2));
    const isTopBar = trayBounds.y < (wa.y + wa.height / 2);
    if (isTopBar) {
      y = Math.round(trayBounds.y + trayBounds.height + 6);
    } else {
      y = Math.round(trayBounds.y - winH - 6);
    }
  }

  x = Math.max(wa.x + 10, Math.min(x, wa.x + wa.width - winW - 10));
  y = Math.max(wa.y + 10, Math.min(y, wa.y + wa.height - winH - 10));

  savedPosition = [x, y];
  mainWindow.setPosition(x, y, false);
}

function toggleWindow() {
  if (!mainWindow) return;

  if (mainWindow.isVisible()) {
    if (currentPinMode === 'normal') {
      mainWindow.hide();
    } else if (mainWindow.isFocused()) {
      mainWindow.hide();
    } else {
      mainWindow.focus();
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
  const autostartChecked = getAutostartEnabled(app);

  return Menu.buildFromTemplate([
    {
      label: process.platform === 'linux' ? 'Toggle Limits Dashboard' : 'Open Limits Dashboard',
      click: () => {
        if (process.platform === 'linux') {
          toggleWindow();
          return;
        }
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
        const { config } = syncDiscoveredConfig();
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
      label: getAutostartLabel(),
      type: 'checkbox',
      checked: autostartChecked,
      click: (item) => {
        setAutostartEnabled(app, item.checked);
        refreshTrayContextMenu();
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
        shell.openExternal(`http://127.0.0.1:${getServerPort()}`);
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

  if (process.platform === 'linux') {
    tray.setContextMenu(buildTrayContextMenu());
  }

  tray.on('click', () => {
    toggleWindow();
  });

  tray.on('right-click', () => {
    tray.popUpContextMenu(buildTrayContextMenu());
  });
}

function createWindow() {
  const iconFile = process.platform === 'win32' ? 'app-icon.ico' : 'app-icon.png';
  const iconPath = resolveAssetPath(iconFile);
  const fallbackPng = resolveAssetPath('app-icon.png');

  mainWindow = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    minWidth: 320,
    minHeight: 90,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: process.platform === 'linux' ? '#0f1117' : '#00000000',
    resizable: true,
    skipTaskbar: true,
    alwaysOnTop: false,
    icon: fs.existsSync(iconPath) ? iconPath : fallbackPng,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.loadURL(`http://127.0.0.1:${getServerPort()}`);

  mainWindow.on('move', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      savedPosition = mainWindow.getPosition();
    }
  });

  mainWindow.on('blur', () => {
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
  const topLevel = process.platform === 'win32' ? 'screen-saver' : 'floating';

  if (mode === 'mini-widget') {
    mainWindow.setAlwaysOnTop(true, topLevel);
    mainWindow.setSkipTaskbar(false);
    if (process.platform === 'darwin') {
      mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    mainWindow.setBounds({
      x: currentX,
      y: currentY,
      width: WIDGET_WIDTH,
      height: WIDGET_HEIGHT
    }, true);
  } else if (mode === 'pinned-full') {
    mainWindow.setAlwaysOnTop(true, topLevel);
    mainWindow.setSkipTaskbar(false);
    if (process.platform === 'darwin') {
      mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }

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
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setSkipTaskbar(true);
    if (process.platform === 'darwin') {
      mainWindow.setVisibleOnAllWorkspaces(false);
    }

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

app.on('second-instance', () => {
  if (mainWindow) {
    if (!mainWindow.isVisible()) {
      if (!savedPosition) positionWindowNearTray();
      mainWindow.show();
    }
    mainWindow.focus();
  }
});

app.on('before-quit', () => {
  app.isQuitting = true;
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

ipcMain.handle('get-app-info', () => ({
  platform: process.platform,
  version: app.getVersion(),
  isPortable: isPortableMode()
}));

ipcMain.on('set-refresh-interval', (_, minutes) => {
  setupAutoRefresh(minutes);
});

// App Lifecycle
app.whenReady().then(async () => {
  hydrateGuiPath();

  if (process.platform === 'darwin') {
    if (app.dock) app.dock.hide();
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' }
    ]));
  }

  // 1. Auto-discover agents and sync config on launch
  let startupConfig = null;
  try {
    const syncRes = syncDiscoveredConfig();
    startupConfig = syncRes ? syncRes.config : null;
  } catch (e) {
    console.warn('[Discovery] Startup sync warning:', e.message);
  }

  if (!startupConfig) {
    startupConfig = readConfig({});
  }

  const initialInterval = (startupConfig && startupConfig.refreshInterval) ? startupConfig.refreshInterval : 3;

  // 2. Start Mini API / Web Server
  await startServer((report) => {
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

  if (startupConfig && (startupConfig.pinMode === 'pinned-full' || startupConfig.pinMode === 'mini-widget')) {
    applyPinMode(startupConfig.pinMode);
    positionWindowNearTray();
    mainWindow.show();
  }

  // 4. Register Global Hotkey
  try {
    const ok = globalShortcut.register('CommandOrControl+Alt+U', () => {
      toggleWindow();
    });
    if (!ok) {
      console.warn('[Hotkey] Global shortcut CommandOrControl+Alt+U registration returned false (conflict or compositor restriction)');
    }
  } catch (e) {
    console.warn('[Hotkey] Could not register global shortcut:', e.message);
  }

  // 5. Initial Collection
  const initialReport = await collectAllUsage();
  broadcastReport(initialReport);
  updateTrayStatus(initialReport);

  // 6. Setup Recurring Refresh
  setupAutoRefresh(initialInterval);

  // 7. Setup Instant File Watcher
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
  stopServer().catch(() => {});
});

app.on('window-all-closed', (e) => {
  e.preventDefault();
});
