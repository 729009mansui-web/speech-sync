import { join } from 'node:path';
import { app, BrowserWindow, protocol, session } from 'electron';
import { registerIpc } from './ipc';

protocol.registerSchemesAsPrivileged([{
  scheme: 'speechsync-audio',
  privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true },
}]);

let window: BrowserWindow | undefined;

function createWindow(): void {
  window = new BrowserWindow({
    width: 780,
    height: 720,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.on('closed', () => { window = undefined; });
  void window.loadFile(join(__dirname, '../renderer/index.html'));
}

void app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(contents === window?.webContents && permission === 'media' && details.isMainFrame &&
      'mediaTypes' in details && Array.isArray(details.mediaTypes) &&
      details.mediaTypes.length === 1 && details.mediaTypes[0] === 'audio');
  });
  registerIpc(() => window);
  createWindow();
  app.on('activate', () => { if (!window) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
