import fs from 'node:fs';
import { rspack, type Logger, type Rspack } from '@rsbuild/core';
import { PLUGIN_NAME } from './options';
import type { ElectronProcessName } from './types';

export interface ElectronBuildManagerOptions {
  tasks: Array<{ name: ElectronProcessName; config: Rspack.Configuration }>;
  logger: Logger;
  /** 首次构建之后的重建回调 */
  onRebuild?: (name: ElectronProcessName) => void;
}

interface FirstBuildState {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  settled: boolean;
}

const formatStats = (stats: Rspack.Stats): string =>
  stats.toString({ colors: false, preset: 'errors-warnings' });

/**
 * 管理主进程 / 预加载两套 Rspack 编译器：
 * - `buildOnce()`：一次性构建，供 `rsbuild build` 使用
 * - `startWatch()`：watch 构建，供 `rsbuild dev` 使用
 */
export class ElectronBuildManager {
  readonly #tasks: ElectronBuildManagerOptions['tasks'];
  readonly #logger: Logger;
  readonly #onRebuild?: (name: ElectronProcessName) => void;
  readonly #compilers = new Set<Rspack.Compiler>();
  readonly #watching = new Map<ElectronProcessName, Rspack.Watching>();
  readonly #firstBuild = new Map<ElectronProcessName, FirstBuildState>();
  #closed = false;

  constructor({ tasks, logger, onRebuild }: ElectronBuildManagerOptions) {
    this.#tasks = tasks;
    this.#logger = logger;
    this.#onRebuild = onRebuild;

    for (const task of tasks) {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // 避免无人等待首次构建结果时出现 unhandled rejection
      promise.catch(() => undefined);
      this.#firstBuild.set(task.name, { promise, resolve, reject, settled: false });
    }
  }

  async buildOnce(): Promise<void> {
    await Promise.all(this.#tasks.map((task) => this.#compile(task)));

    for (const state of this.#firstBuild.values()) {
      if (!state.settled) {
        state.settled = true;
        state.resolve();
      }
    }
  }

  startWatch(): void {
    this.#logger.info(`[electron] 开始监听 ${this.#tasks.map((task) => task.name).join(' / ')} 变更`);
    for (const task of this.#tasks) {
      void this.#compile(task)
        .then(() => fs.appendFileSync('C:/web/koi-shot/probe.log', `${task.name}:run-ok\n`))
        .catch((error: Error) =>
          fs.appendFileSync('C:/web/koi-shot/probe.log', `${task.name}:run-fail:${error.message}\n`),
        );
      this.#watch(task);
    }
  }

  /**
   * 等待所有编译器首次构建完成。超时只告警不阻塞，避免慢机器上无法启动窗口。
   */
  async waitForFirstBuild(timeoutMs = 15_000): Promise<void> {
    const settles = [...this.#firstBuild.values()].map((state) =>
      state.promise.catch((error: unknown) => {
        this.#logger.error(
          `[electron] 主进程 / 预加载首次构建失败: ${error instanceof Error ? error.message : String(error)}`,
        );
      }),
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.#logger.warn('[electron] 等待首次构建超时，先尝试启动 Electron');
        resolve();
      }, timeoutMs);
    });

    await Promise.race([Promise.all(settles), timeout]);

    if (timer) {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;

    // 先停监听，再关编译器
    const watching = [...this.#watching.values()];
    this.#watching.clear();
    await Promise.all(
      watching.map(
        (handle) =>
          new Promise<void>((resolve) => {
            handle.close(() => resolve());
          }),
      ),
    );

    const compilers = [...this.#compilers];
    this.#compilers.clear();

    await Promise.all(
      compilers.map(
        (compiler) =>
          new Promise<void>((resolve) => {
            compiler.close(() => resolve());
          }),
      ),
    );
  }

  #compile(task: ElectronBuildManagerOptions['tasks'][number]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const compiler = rspack(task.config);
      this.#compilers.add(compiler);

      compiler.run((error, stats) => {
        this.#compilers.delete(compiler);
        compiler.close(() => undefined);

        if (error) {
          reject(error);
          return;
        }

        if (!stats) {
          reject(new Error(`[rsbuild-plugin-electron] ${task.name} 构建没有返回 stats`));
          return;
        }

        if (stats.hasErrors()) {
          reject(new Error(formatStats(stats)));
          return;
        }

        this.#logger.info(`[electron] ${task.name} 进程构建完成`);
        resolve();
      });
    });
  }

  #watch(task: ElectronBuildManagerOptions['tasks'][number]): void {
    const compiler = rspack(task.config);
    this.#compilers.add(compiler);
    const probe = (stage: string) => {
      fs.appendFileSync('C:/web/koi-shot/probe.log', `${task.name}:${stage}\n`);
    };
    probe('created');

    const state = this.#firstBuild.get(task.name);

    compiler.hooks.watchRun.tap(PLUGIN_NAME, () => probe('watchRun'));
    compiler.hooks.compilation.tap(PLUGIN_NAME, () => probe('compilation'));
    compiler.hooks.emit.tap(PLUGIN_NAME, () => probe('emit'));
    compiler.hooks.done.tap(PLUGIN_NAME, (stats) => {
      probe(`done:${stats.hasErrors()}`);
      this.#handleBuildResult(task.name, state, stats);
    });

    const watching = compiler.watch({ aggregateTimeout: 80 }, (error) => {
      if (error) {
        this.#logger.error(`[electron] ${task.name} watch 构建失败: ${error.message}`);
        this.#settleFirstBuild(state, error);
      }
    });

    // 必须持有 Watching 句柄，否则监听可能被回收
    this.#watching.set(task.name, watching);
  }

  #handleBuildResult(
    name: ElectronProcessName,
    state: FirstBuildState | undefined,
    stats: Rspack.Stats,
  ): void {
    if (stats.hasErrors()) {
      this.#logger.error(formatStats(stats));
      this.#settleFirstBuild(state, new Error(`${name} 进程构建失败`));
      return;
    }

    if (state && !state.settled) {
      state.settled = true;
      state.resolve();
      this.#logger.info(`[electron] ${name} 进程构建完成`);
      return;
    }

    this.#logger.info(`[electron] ${name} 进程已重新构建`);
    this.#onRebuild?.(name);
  }

  #settleFirstBuild(state: FirstBuildState | undefined, error: Error): void {
    if (state && !state.settled) {
      state.settled = true;
      state.reject(error);
    }
  }
}
