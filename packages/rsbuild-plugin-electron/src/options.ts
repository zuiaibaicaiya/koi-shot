import path from 'node:path';
import type {
  ElectronEntry,
  ElectronEntryOptions,
  NormalizedElectronEntry,
  NormalizedElectronOptions,
  PluginElectronOptions,
} from './types';

export const PLUGIN_NAME = 'rsbuild:electron';
export const DEFAULT_OUT_DIR = 'dist-electron';
export const DEFAULT_RESTART_DEBOUNCE = 300;
export const LOG_PREFIX = '[electron]';

const toAbsolute = (rootPath: string, target: string) =>
  path.isAbsolute(target) ? target : path.resolve(rootPath, target);

const normalizeEntry = (
  value: ElectronEntry | undefined,
  rootPath: string,
  label: 'main' | 'preload',
): NormalizedElectronEntry | undefined => {
  if (value === undefined || value === null) {
    return undefined;
  }

  const raw: ElectronEntryOptions = typeof value === 'string' ? { entry: value } : value;

  if (typeof raw !== 'object' || typeof raw.entry !== 'string' || raw.entry.trim() === '') {
    throw new TypeError(`[rsbuild-plugin-electron] 选项 \`${label}\` 必须提供非空的入口路径`);
  }

  return {
    entry: toAbsolute(rootPath, raw.entry),
    external: [...(raw.external ?? [])],
    define: { ...(raw.define ?? {}) },
    rspackConfig: raw.rspackConfig,
  };
};

/**
 * 归一化插件选项：解析绝对路径、补齐默认值、校验非法入参。
 * 纯函数，不依赖 Rsbuild 生命周期，便于单测。
 */
export const normalizeOptions = (
  options: PluginElectronOptions | undefined,
  rootPath: string,
): NormalizedElectronOptions => {
  if (!options || typeof options !== 'object') {
    throw new TypeError('[rsbuild-plugin-electron] 缺少选项对象，至少需要提供 `main` 入口');
  }

  const main = normalizeEntry(options.main, rootPath, 'main');
  if (!main) {
    throw new TypeError('[rsbuild-plugin-electron] 缺少 `main` 入口，无法构建 Electron 主进程');
  }

  const preload = normalizeEntry(options.preload, rootPath, 'preload');

  const restartDebounce = options.restartDebounce ?? DEFAULT_RESTART_DEBOUNCE;
  if (typeof restartDebounce !== 'number' || !Number.isFinite(restartDebounce) || restartDebounce < 0) {
    throw new TypeError('[rsbuild-plugin-electron] `restartDebounce` 必须是大于等于 0 的数字');
  }

  return {
    rootPath,
    outDir: toAbsolute(rootPath, options.outDir ?? DEFAULT_OUT_DIR),
    main,
    preload,
    electronArgs: [...(options.electronArgs ?? [])],
    electronPath: options.electronPath ? toAbsolute(rootPath, options.electronPath) : undefined,
    env: { ...(options.env ?? {}) },
    autoLaunch: options.autoLaunch ?? true,
    restartOnRebuild: options.restartOnRebuild ?? true,
    restartDebounce,
    exitOnClose: options.exitOnClose ?? false,
    debug: options.debug ?? false,
  };
};
