import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export interface RendererUrlOptions {
  port: number;
  https?: boolean;
  hostname?: string;
  /** Rsbuild 的 `server.base`，通常为 `/` */
  base?: string;
}

/**
 * 推导 dev server 的渲染进程地址，作为 `ELECTRON_RENDERER_URL` 注入主进程。
 */
export const resolveRendererUrl = ({
  port,
  https,
  hostname = 'localhost',
  base = '/',
}: RendererUrlOptions): string => {
  const protocol = https ? 'https' : 'http';
  const trimmed = `/${base}`.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
  const pathname = trimmed ? `/${trimmed}/` : '/';

  return `${protocol}://${hostname}:${port}${pathname}`;
};

export interface CreateElectronEnvOptions {
  /** 父进程环境变量，测试时可注入 */
  baseEnv?: NodeJS.ProcessEnv;
  /** 用户自定义环境变量，值为 `undefined` 表示删除 */
  env?: Record<string, string | undefined>;
  /** dev server 地址，仅开发模式传入 */
  rendererUrl?: string;
  mode?: string;
}

/**
 * 组装 Electron 子进程环境变量。
 *
 * 必须剔除 `ELECTRON_RUN_AS_NODE`：一旦父进程带有该变量，Electron 会退化为纯 Node 运行，
 * 窗口不会出现（CI / 部分工具链会预设此变量）。
 */
export const createElectronEnv = ({
  baseEnv = process.env,
  env = {},
  rendererUrl,
  mode,
}: CreateElectronEnvOptions = {}): Record<string, string> => {
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string') {
      result[key] = value;
    }
  }

  delete result.ELECTRON_RUN_AS_NODE;

  if (mode) {
    result.NODE_ENV = mode;
  }

  if (rendererUrl) {
    result.ELECTRON_RENDERER_URL = rendererUrl;
  }

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete result[key];
    } else {
      result[key] = value;
    }
  }

  return result;
};

/**
 * 定位 Electron 可执行文件：优先使用显式路径，其次从项目依赖中解析。
 */
export const resolveElectronBinary = (rootPath: string, customPath?: string): string => {
  if (customPath) {
    return path.isAbsolute(customPath) ? customPath : path.resolve(rootPath, customPath);
  }

  try {
    const requireFromRoot = createRequire(path.join(rootPath, 'package.json'));
    const resolved: unknown = requireFromRoot('electron');

    if (typeof resolved === 'string' && resolved.length > 0) {
      return resolved;
    }
  } catch {
    // 继续走统一的报错逻辑
  }

  throw new Error(
    '[rsbuild-plugin-electron] 未找到 Electron 可执行文件，请先执行 `npm i -D electron`，或通过 `electronPath` 指定路径',
  );
};

/**
 * 在产物目录写入 `package.json`，把作用域锁定为 CommonJS。
 *
 * 项目根 `package.json` 一旦带 `"type": "module"`，Node/Electron 会把 `.js` 产物当 ESM 解析，
 * 产物里的 `require` 会直接报错。产物目录里的这份声明可以覆盖根包的模块类型。
 */
export const writeCommonJsPackageJson = (outDir: string, mainFile: string): void => {
  const file = path.join(outDir, 'package.json');
  const content = `${JSON.stringify({ type: 'commonjs', main: mainFile }, null, 2)}\n`;

  if (fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === content) {
    return;
  }

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 深度合并对象，数组按「基座在前、覆盖在后」拼接，适合合并 Rspack 配置里的 rules / plugins。
 */
export const deepMerge = <T, O extends object = Partial<T>>(base: T, override?: O): T => {
  if (override === undefined) {
    return base;
  }

  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override as unknown as T;
  }

  const result: Record<string, unknown> = { ...base };

  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) {
      continue;
    }

    const current = result[key];

    if (Array.isArray(current) && Array.isArray(value)) {
      result[key] = [...current, ...value];
    } else if (isPlainObject(current) && isPlainObject(value)) {
      result[key] = deepMerge(current, value);
    } else {
      result[key] = value;
    }
  }

  return result as T;
};

export interface DebouncedFn<Args extends unknown[]> {
  (...args: Args): void;
  cancel: () => void;
}

export const debounce = <Args extends unknown[]>(
  fn: (...args: Args) => void,
  wait: number,
): DebouncedFn<Args> => {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const debounced = (...args: Args) => {
    if (timer) {
      clearTimeout(timer);
    }

    timer = setTimeout(() => {
      timer = undefined;
      fn(...args);
    }, wait);
  };

  debounced.cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  return debounced;
};
