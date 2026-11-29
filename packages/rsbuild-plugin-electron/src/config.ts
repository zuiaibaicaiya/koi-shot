import path from 'node:path';
import { rspack, type Rspack, type RspackRule } from '@rsbuild/core';
import type {
  ElectronProcessName,
  NormalizedElectronEntry,
  NormalizedElectronOptions,
} from './types';
import { deepMerge } from './utils';

export const MAIN_OUTPUT_DIR = 'main';
export const PRELOAD_OUTPUT_DIR = 'preload';
export const MAIN_FILENAME = 'main.js';
export const PRELOAD_FILENAME = 'preload.js';

export interface ElectronConfigContext {
  isDev: boolean;
}

export interface ElectronBuildTask {
  name: ElectronProcessName;
  config: Rspack.Configuration;
}

const TS_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json'];

/** 编译期常量：NODE_ENV 固定为当前构建模式，入口级 define 覆盖优先级更高 */
export const createDefine = (
  entry: NormalizedElectronEntry,
  mode: string,
): Record<string, string> => ({
  'process.env.NODE_ENV': JSON.stringify(mode),
  ...entry.define,
});

const createSwcRule = (): RspackRule => ({
  test: /\.[cm]?tsx?$/,
  exclude: /node_modules/,
  loader: 'builtin:swc-loader',
  options: {
    jsc: {
      parser: {
        syntax: 'typescript',
        tsx: true,
        decorators: true,
      },
      target: 'es2022',
    },
    // 保持 ESM 交给 Rspack 处理，最终由 target 预设产出 CommonJS
    module: { type: 'es6' },
  },
  type: 'javascript/auto',
});

interface BaseConfigParams {
  name: ElectronProcessName;
  target: 'electron-main' | 'electron-preload';
  entry: NormalizedElectronEntry;
  rootPath: string;
  outDir: string;
  filename: string;
  isDev: boolean;
  splitChunks: boolean;
}

const createBaseConfig = ({
  name,
  target,
  entry,
  rootPath,
  outDir,
  filename,
  isDev,
  splitChunks,
}: BaseConfigParams): Rspack.Configuration => {
  const mode = isDev ? 'development' : 'production';

  return {
    name,
    // target 预设会内部套用 ElectronTargetPlugin，把 electron 与对应进程可用的
    // Node 内置模块保持为 external，交由 Electron 运行时加载。
    target,
    mode,
    context: rootPath,
    entry: { [name]: entry.entry },
    devtool: isDev ? 'source-map' : false,
    output: {
      path: path.join(outDir, name),
      filename,
      chunkFormat: 'commonjs',
      // watch 模式下反复清空目录既浪费又容易踩到并发写入，只在一次性构建时清理
      clean: !isDev,
      iife: false,
    },
    externals: [...entry.external],
    resolve: {
      extensions: TS_EXTENSIONS,
      mainFields: ['module', 'main'],
    },
    module: {
      rules: [createSwcRule()],
    },
    node: {
      __dirname: false,
      __filename: false,
      global: false,
    },
    optimization: {
      minimize: !isDev,
      ...(splitChunks ? {} : { splitChunks: false, runtimeChunk: false }),
    },
    plugins: [new rspack.DefinePlugin(createDefine(entry, mode))],
    stats: 'errors-warnings',
    infrastructureLogging: { level: 'warn' },
  };
};

const applyUserConfig = (
  config: Rspack.Configuration,
  entry: NormalizedElectronEntry,
  context: ElectronConfigContext,
): Rspack.Configuration => {
  const { rspackConfig } = entry;
  if (!rspackConfig) {
    return config;
  }

  const override = typeof rspackConfig === 'function' ? rspackConfig(config, context) : rspackConfig;

  return override ? deepMerge(config, override) : config;
};

/** 主进程配置：Node/Electron main 运行时，产物 `<outDir>/main/main.js` */
export const createMainConfig = (
  options: NormalizedElectronOptions,
  context: ElectronConfigContext,
): Rspack.Configuration => {
  const config = createBaseConfig({
    name: 'main',
    target: 'electron-main',
    entry: options.main,
    rootPath: options.rootPath,
    outDir: options.outDir,
    filename: MAIN_FILENAME,
    isDev: context.isDev,
    splitChunks: true,
  });

  return applyUserConfig(config, options.main, context);
};

/** 预加载配置：单文件 CommonJS，产物 `<outDir>/preload/preload.js` */
export const createPreloadConfig = (
  options: NormalizedElectronOptions,
  context: ElectronConfigContext,
): Rspack.Configuration => {
  if (!options.preload) {
    throw new TypeError('[rsbuild-plugin-electron] 未提供 `preload` 入口，无法生成预加载配置');
  }

  const config = createBaseConfig({
    name: 'preload',
    target: 'electron-preload',
    entry: options.preload,
    rootPath: options.rootPath,
    outDir: options.outDir,
    filename: PRELOAD_FILENAME,
    isDev: context.isDev,
    // preload 里不能出现动态 chunk 加载，否则沙箱环境会直接失败
    splitChunks: false,
  });

  if (config.output && !Array.isArray(config.output)) {
    config.output.chunkLoading = false;
  }

  return applyUserConfig(config, options.preload, context);
};

export const createElectronConfigs = (
  options: NormalizedElectronOptions,
  context: ElectronConfigContext,
): ElectronBuildTask[] => {
  const tasks: ElectronBuildTask[] = [{ name: 'main', config: createMainConfig(options, context) }];

  if (options.preload) {
    tasks.push({ name: 'preload', config: createPreloadConfig(options, context) });
  }

  return tasks;
};

/** 主进程产物绝对路径，作为 Electron 的启动入口 */
export const getMainEntryFile = (outDir: string): string =>
  path.join(outDir, MAIN_OUTPUT_DIR, MAIN_FILENAME);

/** 预加载产物绝对路径 */
export const getPreloadEntryFile = (outDir: string): string =>
  path.join(outDir, PRELOAD_OUTPUT_DIR, PRELOAD_FILENAME);
