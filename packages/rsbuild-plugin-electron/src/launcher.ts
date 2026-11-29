import { spawn, type ChildProcess } from 'node:child_process';
import type { Logger } from '@rsbuild/core';

export interface ElectronLauncherOptions {
  /** Electron 可执行文件 */
  binary: string;
  /** 主进程产物入口 */
  entry: string;
  /** 工作目录，通常是项目根目录 */
  cwd: string;
  /** 附加启动参数 */
  args?: string[];
  logger: Logger;
  /** 非主动终止时的退出回调 */
  onExit?: (code: number | null) => void;
}

/**
 * Electron 进程生命周期管理：启动、重启（先停后起）、终止。
 */
export class ElectronLauncher {
  readonly #options: ElectronLauncherOptions;
  #child?: ChildProcess;

  constructor(options: ElectronLauncherOptions) {
    this.#options = options;
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  get running(): boolean {
    return Boolean(this.#child) && this.#child?.exitCode === null;
  }

  start(env: Record<string, string>): void {
    this.stop();

    const { binary, entry, cwd, args = [], logger } = this.#options;

    const child = spawn(binary, [entry, ...args], {
      cwd,
      env,
      stdio: 'inherit',
      windowsHide: false,
    });

    this.#child = child;

    child.on('error', (error) => {
      logger.error(`[electron] 启动失败: ${error.message}`);
      if (this.#child === child) {
        this.#child = undefined;
      }
    });

    child.on('exit', (code) => {
      const intentional = this.#intentionalStop;
      this.#intentionalStop = false;

      if (this.#child === child) {
        this.#child = undefined;
      }

      if (intentional) {
        return;
      }

      logger.info(`[electron] 进程已退出 (code: ${code ?? 'null'})`);
      this.#options.onExit?.(code);
    });

    logger.info(`[electron] 已启动 Electron (pid: ${child.pid ?? 'unknown'})`);
  }

  stop(): void {
    const child = this.#child;
    if (!child) {
      return;
    }

    this.#intentionalStop = true;
    this.#child = undefined;

    try {
      child.kill();
    } catch {
      // 进程可能已经退出，忽略
    }
  }

  #intentionalStop = false;
}
