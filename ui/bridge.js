(function () {
  if (window.electronAPI || !window.__TAURI__) return;

  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;

  const isMac = navigator.platform && navigator.platform.toLowerCase().includes('mac');
  const isLinux = navigator.platform && navigator.platform.toLowerCase().includes('linux');

  window.electronAPI = {
    platform: isMac ? 'darwin' : (isLinux ? 'linux' : 'win32'),
    minimize: () => invoke('window_minimize'),
    setPinMode: (mode) => invoke('set_pin_mode', { mode }),
    refreshNow: () => invoke('refresh_now'),
    discoverAgents: () => invoke('discover_agents_cmd'),
    syncDiscovery: () => invoke('sync_discovery_cmd'),
    getAppInfo: () => invoke('get_app_info'),
    setRefreshInterval: (minutes) => invoke('set_refresh_interval', { minutes }),
    onConfigUpdated: (callback) => {
      listen('config-updated', (event) => {
        if (typeof callback === 'function') callback(event.payload);
      });
    }
  };

  document.addEventListener('DOMContentLoaded', () => {
    const titlebar = document.querySelector('.titlebar');
    if (titlebar) {
      titlebar.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('button, a, input, select, textarea, .titlebar-actions')) return;
        invoke('start_dragging').catch(() => {});
      });
    }

    document.addEventListener('click', (e) => {
      const link = e.target.closest('a[target="_blank"]');
      if (link && link.href && /^https?:\/\//i.test(link.href)) {
        e.preventDefault();
        invoke('open_external', { url: link.href }).catch(() => {});
      }
    });
  });
})();
