const { app, BrowserWindow, shell, session } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');

const APP_ENTRY = pathToFileURL(path.join(__dirname, 'index.html')).href;
const EXTERNAL_HOSTS = new Set([
  'www.google.com',
  'wa.me'
]);

function isAppUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const entry = new URL(APP_ENTRY);
    return url.protocol === 'file:' && url.pathname === entry.pathname;
  } catch (e) {
    return false;
  }
}

function openExternalIfAllowed(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === 'https:' && EXTERNAL_HOSTS.has(url.hostname)) {
      shell.openExternal(url.href);
    }
  } catch (e) { /* ignore malformed URLs */ }
}

function createWindow() {
  const mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      preload: path.join(__dirname, 'preload.js')
    },
    autoHideMenuBar: true
  });

  // The renderer may only ever show the bundled app. External links
  // (maps / WhatsApp) open in the system browser, never inside Electron.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalIfAllowed(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) {
      event.preventDefault();
      openExternalIfAllowed(url);
    }
  });
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault());

  mainWindow.loadFile('index.html');
}

app.whenReady().then(() => {
  // Deny device permissions by default; only notifications, geolocation
  // and microphone (voice search) are part of the app's features.
  const allowedPermissions = new Set(['notifications', 'geolocation', 'media']);
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(allowedPermissions.has(permission) && isAppUrl(webContents.getURL()));
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
    return allowedPermissions.has(permission) && !!webContents && isAppUrl(webContents.getURL());
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
