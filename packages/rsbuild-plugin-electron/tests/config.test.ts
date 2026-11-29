import path from 'node:path';
import { describe, expect, test } from '@rstest/core';
import {
  createDefine,
  createElectronConfigs,
  createMainConfig,
  createPreloadConfig,
} from '../src/config';
import { normalizeOptions } from '../src/options';

const rootPath = path.resolve('/repo/koi-shot');
const baseOptions = normalizeOptions({ main: 'electron/main.ts', preload: 'electron/preload.ts' }, rootPath);

const hasDefinePlugin = (config: { plugins?: unknown[] }) =>
  (config.plugins ?? []).some((plugin) => (plugin as { constructor?: { name?: string } })?.constructor?.name === 'DefinePlugin');

const hasSwcRule = (config: { module?: { rules?: unknown[] } }) =>
  (config.module?.rules ?? []).some(
    (rule) => (rule as { loader?: string } | undefined)?.loader === 'builtin:swc-loader',
  );

describe('createMainConfig', () => {
  test('生产模式下使用 electron-main 目标并输出到 outDir/main/main.js', () => {
    const config = createMainConfig(baseOptions, { isDev: false });

    expect(config.target).toBe('electron-main');
    expect(config.mode).toBe('production');
    expect(config.entry).toEqual({ main: path.join(rootPath, 'electron/main.ts') });
    expect(config.output).toMatchObject({
      path: path.join(rootPath, 'dist-electron/main'),
      filename: 'main.js',
    });
    expect(config.optimization?.minimize).toBe(true);
    expect(config.devtool).toBe(false);
  });

  test('开发模式切换 mode、开启 source map 并关闭压缩', () => {
    const config = createMainConfig(baseOptions, { isDev: true });

    expect(config.mode).toBe('development');
    expect(config.optimization?.minimize).toBe(false);
    expect(config.devtool).toBeTruthy();
  });

  test('注入 TypeScript 转译规则与 NODE_ENV 定义', () => {
    const config = createMainConfig(baseOptions, { isDev: true });

    expect(hasSwcRule(config)).toBe(true);
    expect(hasDefinePlugin(config)).toBe(true);
    expect(createDefine(baseOptions.main, 'development')).toMatchObject({
      'process.env.NODE_ENV': JSON.stringify('development'),
    });
  });

  test('入口级 define 可以覆盖默认常量', () => {
    const options = normalizeOptions(
      { main: { entry: 'electron/main.ts', define: { __APP_VERSION__: '"1.0.0"' } } },
      rootPath,
    );

    expect(createDefine(options.main, 'production')).toMatchObject({
      'process.env.NODE_ENV': JSON.stringify('production'),
      __APP_VERSION__: '"1.0.0"',
    });
  });

  test('保留 node 运行时语义，不对 __dirname 做 polyfill', () => {
    const config = createMainConfig(baseOptions, { isDev: false });

    expect(config.node).toMatchObject({ __dirname: false, __filename: false });
    expect(config.resolve?.extensions).toContain('.ts');
  });

  test('合并入口级 external 与自定义 rspack 配置', () => {
    const options = normalizeOptions(
      {
        main: {
          entry: 'electron/main.ts',
          external: ['better-sqlite3'],
          rspackConfig: { optimization: { minimize: false }, output: { publicPath: '' } },
        },
      },
      rootPath,
    );

    const config = createMainConfig(options, { isDev: false });

    expect(config.externals).toContain('better-sqlite3');
    expect(config.optimization?.minimize).toBe(false);
    expect(config.output).toMatchObject({ publicPath: '' });
  });

  test('rspackConfig 支持函数形式并拿到 isDev', () => {
    const options = normalizeOptions(
      {
        main: {
          entry: 'electron/main.ts',
          rspackConfig: (_config, { isDev }) => ({ devtool: isDev ? 'eval' : false }),
        },
      },
      rootPath,
    );

    expect(createMainConfig(options, { isDev: true }).devtool).toBe('eval');
  });
});

describe('createPreloadConfig', () => {
  test('使用 electron-preload 目标并输出单文件 CommonJS', () => {
    const config = createPreloadConfig(baseOptions, { isDev: false });

    expect(config.target).toBe('electron-preload');
    expect(config.entry).toEqual({ preload: path.join(rootPath, 'electron/preload.ts') });
    expect(config.output).toMatchObject({
      path: path.join(rootPath, 'dist-electron/preload'),
      filename: 'preload.js',
      chunkFormat: 'commonjs',
      chunkLoading: false,
    });
  });

  test('预加载不做代码分割，避免沙箱下的动态 import', () => {
    const config = createPreloadConfig(baseOptions, { isDev: false });

    expect(config.optimization?.splitChunks).toBe(false);
    expect(config.optimization?.runtimeChunk).toBe(false);
  });
});

describe('createElectronConfigs', () => {
  test('同时产出 main 与 preload 两份配置', () => {
    const configs = createElectronConfigs(baseOptions, { isDev: false });

    expect(configs.map((item) => item.name)).toEqual(['main', 'preload']);
    expect(configs[0].config.target).toBe('electron-main');
    expect(configs[1].config.target).toBe('electron-preload');
  });

  test('未配置 preload 时只产出主进程配置', () => {
    const options = normalizeOptions({ main: 'electron/main.ts' }, rootPath);

    expect(createElectronConfigs(options, { isDev: false })).toHaveLength(1);
  });
});
