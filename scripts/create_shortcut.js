const os = require('os');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

function createDesktopShortcut() {
  const exePath = path.resolve(__dirname, '..', 'dist', 'AgentLimitsMonitor-win32-x64', 'AgentLimitsMonitor.exe');
  const desktop = path.join(os.homedir(), 'Desktop');
  const shortcutPath = path.join(desktop, 'Agent Limits Monitor.lnk');
  const iconPath = path.resolve(__dirname, '..', 'assets', 'app-icon.ico');

  if (!fs.existsSync(exePath)) {
    console.error('Packaged exe not found at:', exePath);
    console.log('Run "npm run package-win" first.');
    return false;
  }

  const vbsContent = [
    'Set oWS = WScript.CreateObject("WScript.Shell")',
    'sLinkFile = "' + shortcutPath + '"',
    'Set oLink = oWS.CreateShortcut(sLinkFile)',
    'oLink.TargetPath = "' + exePath + '"',
    'oLink.WorkingDirectory = "' + path.dirname(exePath) + '"',
    'oLink.Description = "AI Agent Quota and Limits Desktop Monitor"',
    'oLink.IconLocation = "' + iconPath + '"',
    'oLink.Save'
  ].join('\r\n');

  const tempVbs = path.join(__dirname, 'temp_make_shortcut.vbs');
  fs.writeFileSync(tempVbs, vbsContent, 'utf8');

  try {
    execSync('cscript //nologo "' + tempVbs + '"', { windowsHide: true });
    console.log('[Shortcut] Successfully created desktop shortcut at:', shortcutPath);
    return true;
  } catch (err) {
    console.error('[Shortcut] Failed to create shortcut:', err.message);
    return false;
  } finally {
    if (fs.existsSync(tempVbs)) fs.unlinkSync(tempVbs);
  }
}

if (require.main === module) {
  createDesktopShortcut();
}

module.exports = { createDesktopShortcut };
