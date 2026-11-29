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
  '两个 watch 编译器可以同时回调',
  async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsbuild-electron-multi-'));

    const make = (name: string) => {
      const options = normalizeOptions(
        { main: mainEntry, preload: mainEntry, outDir: path.join(outDir, name) },
        rootPath,
      );
      return rspack(createMainConfig(options, { isDev: true }));
    };

    const first = make('a');
    const second = make('b');

    const seen: string[] = [];

    const wait = (compiler: ReturnType<typeof make>, label: string) =>
      new Promise<void>((resolve) => {
        compiler.watch({}, (error, stats) => {
          seen.push(`${label}:${Boolean(error)}:${Boolean(stats)}`);
          resolve();
        });
      });

    const timer = new Promise<void>((resolve) => {
      setTimeout(resolve, 6000);
    });

    await Promise.race([Promise.all([wait(first, 'first'), wait(second, 'second')]), timer]);

    first.close(() => undefined);
    second.close(() => undefined);
    fs.rmSync(outDir, { recursive: true, force: true });

    expect(seen.length).toBe(2);
  },
  20_000,
);
