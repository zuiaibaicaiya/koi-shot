import { join } from 'node:path';
import { app, BrowserWindow } from 'electron';

/**
 * 集成测试夹具：只用于验证打包结果里 electron 是否保持 external，不会被真正执行。
 */
export const bootstrap = (): void => {
  void app.whenReady().then(() => {
    const win = new BrowserWindow({ width: 800, height: 600 });
    win.loadFile(join(__dirname, 'index.html'));
  });
};
