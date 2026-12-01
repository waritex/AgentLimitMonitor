const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  minimize: () => ipcRenderer.send('window-minimize'),
  close: () => ipcRenderer.send('window-close'),
  setPinMode: (mode) => ipcRenderer.send('set-pin-mode', mode),
  refreshNow: () => ipcRenderer.send('refresh-now'),
  discoverAgents: () => ipcRenderer.invoke('discover-agents'),
  syncDiscovery: () => ipcRenderer.invoke('sync-discovery'),
  setRefreshInterval: (minutes) => ipcRenderer.send('set-refresh-interval', minutes),
  onConfigUpdated: (callback) => ipcRenderer.on('config-updated', (_, cfg) => callback(cfg))
});
