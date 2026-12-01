const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  minimize: () => ipcRenderer.send('window-minimize'),
  setPinMode: (mode) => ipcRenderer.send('set-pin-mode', mode),
  refreshNow: () => ipcRenderer.send('refresh-now'),
  discoverAgents: () => ipcRenderer.invoke('discover-agents'),
  syncDiscovery: () => ipcRenderer.invoke('sync-discovery'),
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  setRefreshInterval: (minutes) => ipcRenderer.send('set-refresh-interval', minutes),
  onConfigUpdated: (callback) => ipcRenderer.on('config-updated', (_, cfg) => callback(cfg))
});
