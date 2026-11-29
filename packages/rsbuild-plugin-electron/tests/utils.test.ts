import path from 'node:path';
import { describe, expect, test } from '@rstest/core';
import {
  createElectronEnv,
  debounce,
  deepMerge,
  resolveElectronBinary,
  resolveRendererUrl,
} from '../src/utils';

describe('resolveRendererUrl', () => {
  test('默认端口拼出根路径 URL', () => {
    expect(resolveRendererUrl({ port: 3000 })).toBe('http://localhost:3000/');
  });

  test('尊重自定义 hostname 与 https', () => {
    expect(resolveRendererUrl({ port: 5173, hostname: '127.0.0.1', https: true })).toBe(
      'https://127.0.0.1:5173/',
    );
  });

  test('拼接 server.base，并规范化多余斜杠', () => {
    expect(resolveRendererUrl({ port: 3000, base: 'app' })).toBe('http://localhost:3000/app/');
    expect(resolveRendererUrl({ port: 3000, base: '/app/' })).toBe('http://localhost:3000/app/');
    expect(resolveRendererUrl({ port: 3000, base: '/' })).toBe('http://localhost:3000/');
  });
});

describe('createElectronEnv', () => {
  const baseEnv = { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1', SHARED: 'base' };

  test('注入渲染进程 URL 与 NODE_ENV', () => {
    const env = createElectronEnv({
      rendererUrl: 'http://localhost:3000/',
      mode: 'development',
      baseEnv,
    });

    expect(env.ELECTRON_RENDERER_URL).toBe('http://localhost:3000/');
    expect(env.NODE_ENV).toBe('development');
    expect(env.PATH).toBe('/usr/bin');
  });

  test('删除父进程的 ELECTRON_RUN_AS_NODE，避免 Electron 退化为纯 Node', () => {
    const env = createElectronEnv({ rendererUrl: 'http://localhost:3000/', baseEnv });

    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect('ELECTRON_RUN_AS_NODE' in env).toBe(false);
  });

  test('用户环境变量优先级最高，undefined 表示删除', () => {
    const env = createElectronEnv({
      baseEnv,
      env: { SHARED: 'user', EXTRA: '1', ELECTRON_RENDERER_URL: undefined },
    });

    expect(env.SHARED).toBe('user');
    expect(env.EXTRA).toBe('1');
    expect(env.ELECTRON_RENDERER_URL).toBeUndefined();
  });

  test('生产模式下不写 ELECTRON_RENDERER_URL', () => {
    const env = createElectronEnv({ mode: 'production', baseEnv: { PATH: '/usr/bin' } });

    expect(env.ELECTRON_RENDERER_URL).toBeUndefined();
    expect(env.NODE_ENV).toBe('production');
  });
});

describe('resolveElectronBinary', () => {
  test('显式路径优先，且相对路径按 rootPath 解析', () => {
    expect(resolveElectronBinary(process.cwd(), './electron/bin/electron')).toBe(
      path.resolve(process.cwd(), 'electron/bin/electron'),
    );
  });

  test('未指定时可从依赖中解析出可执行文件', () => {
    const binary = resolveElectronBinary(process.cwd());

    expect(path.isAbsolute(binary)).toBe(true);
    expect(binary).toMatch(/electron/);
  });
});

describe('deepMerge', () => {
  test('递归合并对象并拼接数组', () => {
    const merged = deepMerge(
      { a: 1, nested: { x: 1, y: 2 }, list: ['a'], keep: true },
      { b: 2, nested: { y: 3 }, list: ['b'] },
    );

    expect(merged).toEqual({ a: 1, b: 2, nested: { x: 1, y: 3 }, list: ['a', 'b'], keep: true });
  });

  test('不修改入参', () => {
    const base = { nested: { x: 1 } };
    deepMerge(base, { nested: { x: 2 } });

    expect(base.nested.x).toBe(1);
  });
});

describe('debounce', () => {
  test('等待期内只执行最后一次', async () => {
    let calls = 0;
    const fn = debounce(() => {
      calls += 1;
    }, 20);

    fn();
    fn();
    fn();
    expect(calls).toBe(0);

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls).toBe(1);
  });

  test('cancel 可以取消待执行的调用', async () => {
    let calls = 0;
    const fn = debounce(() => {
      calls += 1;
    }, 20);

    fn();
    fn.cancel();

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls).toBe(0);
  });
});
