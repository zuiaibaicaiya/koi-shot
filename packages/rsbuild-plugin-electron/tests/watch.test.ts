import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rspack } from '@rsbuild/core';
import { expect, test } from '@rstest/core';
import { createMainConfig } from '../src/config';
import { normalizeOptions } from '../src/options';

const rootPath = process.cwd();
const mainEntry = path.join(
  rootPath,
  'packages/rsbuild-plugin-electron/tests/fixtures/main-entry.ts',
);

test(
  'watch 模式能拿到首次构建结果',
  async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsbuild-electron-watch-'));
    const options = normalizeOptions({ main: mainEntry, outDir }, rootPath);
    const compiler = rspack(createMainConfig(options, { isDev: true }));

    const built = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        resolve(false);
      }, 8000);

      compiler.watch({ aggregateTimeout: 80 }, (error, stats) => {
        clearTimeout(timer);
        compiler.close(() => undefined);
        resolve(!error && Boolean(stats) && !stats?.hasErrors());
      });
    });

    fs.rmSync(outDir, { recursive: true, force: true });
    expect(built).toBe(true);
  },
  20_000,
);
