import { join } from 'node:path';
import { BrowserWindow, app, ipcMain, shell } from 'electron';

/**
 * 开发模式下由 rsbuild-plugin-electron 注入 dev server 地址，
 * 生产构建走本地文件加载。
 */
const rendererUrl = process.env.ELECTRON_RENDERER_URL;
const rendererFile = join(__dirname, '../../dist/renderer/index.html');

const createWindow = (): void => {
  const win = new BrowserWindow({
    width: 1080,
    height: 720,
    minWidth: 760,
    minHeight: 520,
    show: false,
    backgroundColor: '#141518',
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => {
    win.show();
  });

  // 所有外链交给系统浏览器，避免在应用内导航走丢
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  if (rendererUrl) {
    void win.loadURL(rendererUrl);
    win.webContents.openDevTools({ mode: 'detach' });
    return;
  }

  void win.loadFile(rendererFile);
};

app.whenReady().then(() => {
  ipcMain.handle('shell:openExternal', (_event, url: string) => shell.openExternal(url));

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
