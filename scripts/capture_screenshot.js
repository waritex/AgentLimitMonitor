const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 430,
    height: 590,
    show: false,
    webPreferences: {
      offscreen: true
    }
  });

  await win.loadURL('http://127.0.0.1:48199');
  await new Promise(r => setTimeout(r, 1500));

  // Capture main dashboard view
  const dashImg = await win.webContents.capturePage();
  fs.writeFileSync(path.join(__dirname, '..', 'screenshot_dash.png'), dashImg.toPNG());
  console.log('Saved screenshot_dash.png');

  // Open settings
  await win.webContents.executeJavaScript('document.getElementById("btn-settings").click();');
  await new Promise(r => setTimeout(r, 1000));

  // Capture settings modal view
  const settingsImg = await win.webContents.capturePage();
  fs.writeFileSync(path.join(__dirname, '..', 'screenshot_settings.png'), settingsImg.toPNG());
  console.log('Saved screenshot_settings.png');

  app.quit();
});
