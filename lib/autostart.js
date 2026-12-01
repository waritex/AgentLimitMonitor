const fs = require('fs');
const path = require('path');
const os = require('os');

function getAutostartLabel() {
  return process.platform === 'win32' ? 'Start with Windows' : 'Start at Login';
}

function getLinuxDesktopFilePath() {
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'autostart', 'agent-limits-monitor.desktop');
}

function getAutostartEnabled(app) {
  if (process.platform === 'linux') {
    return fs.existsSync(getLinuxDesktopFilePath());
  }
  if (process.platform === 'win32') {
    const execPath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
    const args = app.isPackaged ? [] : [app.getAppPath()];
    return !!app.getLoginItemSettings({ path: execPath, args }).openAtLogin;
  }
  return !!app.getLoginItemSettings().openAtLogin;
}

function setAutostartEnabled(app, enabled) {
  const enable = !!enabled;
  if (process.platform === 'linux') {
    const desktopPath = getLinuxDesktopFilePath();
    if (enable) {
      fs.mkdirSync(path.dirname(desktopPath), { recursive: true });
      const execTarget = process.env.APPIMAGE || process.execPath;
      const quotedExec = execTarget.includes(' ') ? `"${execTarget}"` : execTarget;
      const content = [
        '[Desktop Entry]',
        'Type=Application',
        'Version=1.0',
        'Name=Agent Limits Monitor',
        'Comment=System Tray & Widget Monitor for AI Agent Quotas',
        `Exec=${quotedExec}`,
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        ''
      ].join('\n');
      fs.writeFileSync(desktopPath, content, 'utf8');
    } else if (fs.existsSync(desktopPath)) {
      fs.unlinkSync(desktopPath);
    }
    return;
  }

  if (process.platform === 'win32') {
    const execPath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
    const args = app.isPackaged ? [] : [app.getAppPath()];
    app.setLoginItemSettings({
      openAtLogin: enable,
      path: execPath,
      args
    });
    return;
  }

  if (app.isPackaged) {
    app.setLoginItemSettings({ openAtLogin: enable });
  }
}

module.exports = {
  getAutostartLabel,
  getLinuxDesktopFilePath,
  getAutostartEnabled,
  setAutostartEnabled
};
