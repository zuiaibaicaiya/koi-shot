import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rspack, type Rspack } from '@rsbuild/core';
import { afterAll, describe, expect, test } from '@rstest/core';
import { MAIN_FILENAME, createMainConfig, createPreloadConfig } from '../src/config';
import { normalizeOptions } from '../src/options';

const rootPath = process.cwd();
const fixtureDir = path.join(rootPath, 'packages/rsbuild-plugin-electron/tests/fixtures');
const mainEntry = path.join(fixtureDir, 'main-entry.ts');
const preloadEntry = path.join(fixtureDir, 'main-entry.ts');

const tempDirs: string[] = [];

const createTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsbuild-electron-'));
  tempDirs.push(dir);
  return dir;
};

const runCompiler = (config: Rspack.Configuration): Promise<Rspack.Stats> =>
  new Promise<Rspack.Stats>((resolve, reject) => {
    const compiler = rspack(config);

    compiler.run((error, stats) => {
      compiler.close(() => {
        if (error) {
          reject(error);
          return;
        }
        if (!stats) {
          reject(new Error('编译没有返回 stats'));
          return;
        }
        if (stats.hasErrors()) {
          reject(new Error(stats.toString({ colors: false, preset: 'errors-warnings' })));
          return;
        }
        resolve(stats);
      });
    });
  });

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('electron 产物（集成）', () => {
  test(
    '主进程产物把 electron 与 node 内置模块保留为 external',
    async () => {
      const outDir = createTempDir();
      const options = normalizeOptions({ main: mainEntry, preload: preloadEntry, outDir }, rootPath);

      await runCompiler(createMainConfig(options, { isDev: false }));

      const file = path.join(outDir, 'main', MAIN_FILENAME);
      expect(fs.existsSync(file)).toBe(true);

      const code = fs.readFileSync(file, 'utf-8');
      expect(code).toMatch(/require\(["']electron["']\)/);
      expect(code).toMatch(/require\(["']node:path["']\)/);
      // electron 若被内联，产物会膨胀到数百 KB
      expect(code.length).toBeLessThan(50_000);
    },
    30_000,
  );

  test(
    '预加载产物是单文件 CommonJS',
    async () => {
      const outDir = createTempDir();
      const options = normalizeOptions({ main: mainEntry, preload: preloadEntry, outDir }, rootPath);

      await runCompiler(createPreloadConfig(options, { isDev: false }));

      const preloadDir = path.join(outDir, 'preload');
      const files = fs.readdirSync(preloadDir);

      expect(files).toEqual(['preload.js']);

      const code = fs.readFileSync(path.join(preloadDir, 'preload.js'), 'utf-8');
      expect(code).not.toMatch(/importScripts|__webpack_require__\.e\(/);
    },
    30_000,
  );
});
