import { contextBridge, ipcRenderer } from 'electron';

/**
 * 预加载脚本运行在隔离上下文中，只暴露白名单能力给渲染进程。
 */
const electronAPI = {
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  },
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url),
};

contextBridge.exposeInMainWorld('electronAPI', electronAPI);

export type ElectronAPI = typeof electronAPI;
