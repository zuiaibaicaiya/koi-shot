import path from 'node:path';
import type { RsbuildPlugin } from '@rsbuild/core';
import { ElectronBuildManager } from './build';
import { createElectronConfigs, getMainEntryFile } from './config';
import { ElectronLauncher } from './launcher';
import { LOG_PREFIX, PLUGIN_NAME, normalizeOptions } from './options';
import type { ElectronProcessName, PluginElectronOptions } from './types';
import {
  createElectronEnv,
  debounce,
  resolveElectronBinary,
  resolveRendererUrl,
  writeCommonJsPackageJson,
} from './utils';

export type {
  ElectronEntry,
  ElectronEntryOptions,
  ElectronProcessName,
  ElectronRspackConfig,
  NormalizedElectronEntry,
  NormalizedElectronOptions,
  PluginElectronOptions,
} from './types';
export { MAIN_FILENAME, PRELOAD_FILENAME, getMainEntryFile, getPreloadEntryFile } from './config';
export { LOG_PREFIX, PLUGIN_NAME } from './options';
export { createElectronEnv, resolveElectronBinary, resolveRendererUrl } from './utils';

/**
 * 让 Rsbuild 同时负责 Electron 主进程 / 预加载脚本的构建与运行调度。
 *
 * - `rsbuild dev`：watch 构建 main / preload，dev server 就绪后启动 Electron，
 *   主进程变更后自动重启；
 * - `rsbuild build`：在渲染进程构建前完成 main / preload 的产物输出。
 */
export const pluginElectron = (options: PluginElectronOptions): RsbuildPlugin => ({
  name: PLUGIN_NAME,
  // preview 只预览渲染进程静态产物，不需要 Electron 参与
  apply: (_config, { action }) => action !== 'preview',
  setup(api) {
    const rootPath = api.context.rootPath;
    const normalized = normalizeOptions(options, rootPath);
    const logger = api.logger;
    const isDev = api.context.action === 'dev';
    const mode = isDev ? 'development' : 'production';

    const verbose = (message: string) => {
      if (normalized.debug) {
        logger.debug(`${LOG_PREFIX} ${message}`);
      }
    };

    let manager: ElectronBuildManager | undefined;
    let launcher: ElectronLauncher | undefined;
    let currentEnv: Record<string, string> | undefined;

    const restart = debounce(() => {
      if (!launcher?.running || !currentEnv) {
        return;
      }
      logger.info(`${LOG_PREFIX} 重启 Electron 以加载最新主进程代码`);
      launcher.start(currentEnv);
    }, normalized.restartDebounce);

    const handleRebuild = (name: ElectronProcessName) => {
      if (!normalized.restartOnRebuild) {
        return;
      }
      verbose(`${name} 进程产物已更新`);
      restart();
    };

    const getManager = () => {
      if (!manager) {
        // 产物目录锁定为 CommonJS，避免根包 "type": "module" 让 Electron 按 ESM 解析
        writeCommonJsPackageJson(
          normalized.outDir,
          path
            .relative(normalized.outDir, getMainEntryFile(normalized.outDir))
            // package.json 的 main 字段统一用 POSIX 分隔符
            .split(path.sep)
            .join('/'),
        );
        manager = new ElectronBuildManager({
          tasks: createElectronConfigs(normalized, { isDev }),
          logger,
          onRebuild: handleRebuild,
        });
      }
      return manager;
    };

    const getLauncher = () =>
      (launcher ??= new ElectronLauncher({
        binary: resolveElectronBinary(rootPath, normalized.electronPath),
        entry: getMainEntryFile(normalized.outDir),
        cwd: rootPath,
        args: normalized.electronArgs,
        logger,
        onExit: () => {
          if (!normalized.exitOnClose) {
            return;
          }
          logger.info(`${LOG_PREFIX} Electron 已退出，关闭开发服务器`);
          process.exit(0);
        },
      }));

    // 构建产物由 file:// 加载，绝对路径资源会 404；用户没显式配置时改成相对前缀
    const hasUserAssetPrefix = Boolean(api.getRsbuildConfig('original')?.output?.assetPrefix);

    api.modifyEnvironmentConfig((config) => {
      if (isDev || hasUserAssetPrefix) {
        verbose('保留用户配置的 output.assetPrefix');
        return;
      }

      const output = config.output ?? {};
      output.assetPrefix = './';
      config.output = output;

      return config;
    });

    /* ---------------- dev ---------------- */

    api.onBeforeStartDevServer(async () => {
      verbose('启动主进程 / 预加载 watch 构建');
      getManager().startWatch();

      return async () => {
        await manager?.close();
      };
    });

    api.onAfterStartDevServer(async ({ port }) => {
      if (!normalized.autoLaunch) {
        logger.info(`${LOG_PREFIX} autoLaunch 已关闭，可通过 electron ${getMainEntryFile(normalized.outDir)} 手动启动`);
        return;
      }

      await getManager().waitForFirstBuild();

      const config = api.getNormalizedConfig();
      const rendererUrl = resolveRendererUrl({
        port,
        https: Boolean(config.server.https),
        base: config.server.base,
      });

      verbose(`渲染进程地址: ${rendererUrl}`);
      currentEnv = createElectronEnv({
        env: normalized.env,
        rendererUrl,
        mode,
      });

      getLauncher().start(currentEnv);
    });

    api.onCloseDevServer(async () => {
      restart.cancel();
      launcher?.stop();
      await manager?.close();
    });

    api.onExit(() => {
      restart.cancel();
      launcher?.stop();
    });

    /* ---------------- build ---------------- */

    api.onBeforeBuild(async ({ isWatch }) => {
      if (isDev) {
        return;
      }

      const buildManager = getManager();

      if (isWatch) {
        buildManager.startWatch();
        return;
      }

      logger.info(`${LOG_PREFIX} 构建主进程与预加载脚本`);
      await buildManager.buildOnce();
    });

    api.onCloseBuild(async () => {
      await manager?.close();
    });
  },
});

export default pluginElectron;
