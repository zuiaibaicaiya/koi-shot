import path from 'node:path';
import { describe, expect, test } from '@rstest/core';
import { DEFAULT_OUT_DIR, DEFAULT_RESTART_DEBOUNCE, normalizeOptions } from '../src/options';

const rootPath = path.resolve('/repo/koi-shot');

describe('normalizeOptions', () => {
  test('字符串入口被归一化为绝对路径并补齐默认值', () => {
    const options = normalizeOptions({ main: 'electron/main.ts' }, rootPath);

    expect(options.main.entry).toBe(path.join(rootPath, 'electron/main.ts'));
    expect(options.main.external).toEqual([]);
    expect(options.main.define).toEqual({});
    expect(options.preload).toBeUndefined();
    expect(options.outDir).toBe(path.join(rootPath, DEFAULT_OUT_DIR));
    expect(options.electronArgs).toEqual([]);
    expect(options.autoLaunch).toBe(true);
    expect(options.restartOnRebuild).toBe(true);
    expect(options.restartDebounce).toBe(DEFAULT_RESTART_DEBOUNCE);
    expect(options.exitOnClose).toBe(false);
    expect(options.debug).toBe(false);
  });

  test('绝对路径入口原样保留', () => {
    const absolute = path.resolve('/abs/main.ts');
    const options = normalizeOptions({ main: absolute }, rootPath);

    expect(options.main.entry).toBe(absolute);
  });

  test('对象入口保留 external / define，preload 同理', () => {
    const options = normalizeOptions(
      {
        main: { entry: 'electron/main.ts', external: ['native-addon'], define: { __DEV__: 'false' } },
        preload: 'electron/preload.ts',
      },
      rootPath,
    );

    expect(options.main.external).toEqual(['native-addon']);
    expect(options.main.define).toEqual({ __DEV__: 'false' });
    expect(options.preload?.entry).toBe(path.join(rootPath, 'electron/preload.ts'));
  });

  test('自定义 outDir 解析为绝对路径', () => {
    const options = normalizeOptions({ main: 'main.ts', outDir: 'build/app' }, rootPath);

    expect(options.outDir).toBe(path.join(rootPath, 'build/app'));
  });

  test('保留用户传入的进程参数与环境变量', () => {
    const options = normalizeOptions(
      {
        main: 'main.ts',
        electronArgs: ['--no-sandbox'],
        electronPath: 'node_modules/.bin/electron',
        env: { APP_ENV: 'dev' },
        autoLaunch: false,
        restartOnRebuild: false,
        restartDebounce: 800,
        exitOnClose: true,
        debug: true,
      },
      rootPath,
    );

    expect(options.electronArgs).toEqual(['--no-sandbox']);
    expect(options.electronPath).toBe(path.join(rootPath, 'node_modules/.bin/electron'));
    expect(options.env).toEqual({ APP_ENV: 'dev' });
    expect(options.autoLaunch).toBe(false);
    expect(options.restartOnRebuild).toBe(false);
    expect(options.restartDebounce).toBe(800);
    expect(options.exitOnClose).toBe(true);
    expect(options.debug).toBe(true);
  });

  test('缺少 main 入口时抛出可读错误', () => {
    expect(() => normalizeOptions({ main: '' }, rootPath)).toThrow(/main/);
  });

  test('非法 entry 类型抛出错误', () => {
    expect(() =>
      normalizeOptions({ main: { entry: 1 } } as unknown as Parameters<typeof normalizeOptions>[0], rootPath),
    ).toThrow(/main/);
  });

  test('restartDebounce 为负数时抛出错误', () => {
    expect(() => normalizeOptions({ main: 'main.ts', restartDebounce: -1 }, rootPath)).toThrow(/restartDebounce/);
  });
});
