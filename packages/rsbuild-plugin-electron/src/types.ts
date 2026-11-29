import type { Rspack } from '@rsbuild/core';

/**
 * 单个 Electron 构建条目的定制方式。
 * - 对象：与插件生成的配置做深合并
 * - 函数：拿到插件生成的配置与当前模式，返回最终配置
 */
export type ElectronRspackConfig =
  | Rspack.Configuration
  | ((config: Rspack.Configuration, context: { isDev: boolean }) => Rspack.Configuration);

export interface ElectronEntryOptions {
  /** 入口文件路径，相对项目根目录或绝对路径 */
  entry: string;
  /** 额外需要保持 external 的依赖，例如原生模块 */
  external?: string[];
  /** 追加的编译期常量定义 */
  define?: Record<string, string>;
  /** 追加/覆盖 Rspack 配置 */
  rspackConfig?: ElectronRspackConfig;
}

export type ElectronEntry = string | ElectronEntryOptions;

export interface PluginElectronOptions {
  /** 主进程入口，必填 */
  main: ElectronEntry;
  /** 预加载脚本入口，可选 */
  preload?: ElectronEntry;
  /** 产物根目录，相对项目根目录，默认 `dist-electron` */
  outDir?: string;
  /** 附加给 Electron 的启动参数 */
  electronArgs?: string[];
  /** 自定义 Electron 可执行文件路径，默认从项目依赖中解析 */
  electronPath?: string;
  /** 注入 Electron 子进程的环境变量，值为 `undefined` 表示删除该变量 */
  env?: Record<string, string | undefined>;
  /** dev 模式下首次构建完成后是否自动启动 Electron，默认 `true` */
  autoLaunch?: boolean;
  /** 主进程 / 预加载重建成功后是否重启 Electron，默认 `true` */
  restartOnRebuild?: boolean;
  /** 重启防抖时间（ms），默认 `300` */
  restartDebounce?: number;
  /** Electron 退出后是否结束 dev server，默认 `false` */
  exitOnClose?: boolean;
  /** 输出详细日志，默认 `false` */
  debug?: boolean;
}

export interface NormalizedElectronEntry {
  entry: string;
  external: string[];
  define: Record<string, string>;
  rspackConfig?: ElectronRspackConfig;
}

export interface NormalizedElectronOptions {
  rootPath: string;
  outDir: string;
  main: NormalizedElectronEntry;
  preload?: NormalizedElectronEntry;
  electronArgs: string[];
  electronPath?: string;
  env: Record<string, string | undefined>;
  autoLaunch: boolean;
  restartOnRebuild: boolean;
  restartDebounce: number;
  exitOnClose: boolean;
  debug: boolean;
}

export type ElectronProcessName = 'main' | 'preload';
