# rsbuild-plugin-electron 规格说明

一个 Rsbuild 插件：在 `rsbuild dev` / `rsbuild build` 中一并完成 Electron **主进程**、**预加载脚本**的构建与运行调度，渲染进程仍由 Rsbuild 负责。

## 1. 问题与边界

Rsbuild 是单编译器、面向 Web 的构建工具，一个实例只能产出一份产物。Electron 应用需要三类互不相同的产物：

| 产物 | 运行时 | 目标 | 关键约束 |
| --- | --- | --- | --- |
| 渲染进程 | Chromium 页面 | `web` | HMR 需要绝对 assetPrefix |
| 主进程 | Node（Electron main） | `electron-main` | `electron` 与 Node 内置模块必须 external |
| 预加载 | Electron preload（沙箱） | `electron-preload` | 必须是单文件 CJS，不能有 chunk 动态加载 |

**插件负责**：主进程 / 预加载的构建调度（一次性构建 + watch）、Electron 进程生命周期、渲染进程在 Electron 场景下的必要配置修正。
**插件不负责**：安装器打包（electron-builder / forge）、代码签名、渲染进程本身的构建。

Rspack 侧依赖 `target: 'electron-main' | 'electron-preload'` 预设：它会内部套用 `ElectronTargetPlugin('main' | 'preload')`，把 `electron` 及对应进程可用的内置模块保持为 external，交由 Electron 运行时加载。这也是本插件不手写 externals 列表的原因。

## 2. 模块划分

```
packages/rsbuild-plugin-electron/
  src/
    index.ts      插件入口：注册 Rsbuild 钩子，编排构建器与启动器
    types.ts      对外选项类型 + 归一化后的内部类型
    options.ts    选项归一化与校验（纯函数）
    config.ts     生成 main / preload 的 Rspack 配置（纯函数）
    build.ts      ElectronBuildManager：rspack 编译器的一次性构建与 watch
    launcher.ts   ElectronLauncher：spawn / 重启 / 终止 Electron
    utils.ts      renderer URL 推导、子进程环境、二进制定位、防抖、深合并
  tests/          纯函数单测（options / config / utils）
```

依赖关系：`index` → `options`、`config`、`build`、`launcher`、`utils`；`build`、`launcher` 依赖 `utils` 与 `@rsbuild/core` 的 `rspack` / `Logger` 类型。纯函数层不感知 Rsbuild 生命周期，便于单测。

## 3. 对外 API

```ts
import { pluginElectron } from './packages/rsbuild-plugin-electron/src';

pluginElectron({
  main: 'electron/main.ts',
  preload: 'electron/preload.ts',
  outDir: 'dist-electron',
});
```

### 选项

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `main` | `string \| ElectronEntryOptions` | 必填 | 主进程入口，相对 `rootPath` 或绝对路径 |
| `preload` | `string \| ElectronEntryOptions` | `undefined` | 预加载入口 |
| `outDir` | `string` | `dist-electron` | 两个产物的输出根目录，相对 `rootPath` |
| `electronArgs` | `string[]` | `[]` | 附加给 Electron 的启动参数 |
| `electronPath` | `string` | 自动解析 | 自定义 Electron 可执行文件 |
| `env` | `Record<string, string \| undefined>` | `{}` | 注入 Electron 子进程的环境变量，`undefined` 表示删除 |
| `autoLaunch` | `boolean` | `true` | dev 模式下首次构建完成后是否自动启动 Electron |
| `restartOnRebuild` | `boolean` | `true` | 主进程 / 预加载重建成功后是否重启 Electron |
| `restartDebounce` | `number` | `300` | 重启防抖（ms） |
| `exitOnClose` | `boolean` | `false` | Electron 退出后是否结束 dev server |
| `debug` | `boolean` | `false` | 输出详细日志 |

`ElectronEntryOptions` 额外支持 `external`、`define`、`rspackConfig`（对象或函数），用于单条目定制。

### 产物布局与运行时约定

```
dist-electron/
  main/main.js
  preload/preload.js
```

- dev：插件以 `ELECTRON_RENDERER_URL=http://localhost:<port><base>` 注入子进程环境，主进程据此 `loadURL`。
- build：插件把渲染进程 `output.assetPrefix` 置为 `'./'`（未显式配置时），保证 `file://` 加载时相对路径可用。

## 4. 生命周期

**dev**
1. `onBeforeStartDevServer`：创建 main / preload 的 watch 编译器（不阻塞等待首次构建）。
2. `onAfterStartDevServer`：等首次构建成功 → 解析 Electron 二进制 → spawn。
3. 重建成功：`restartOnRebuild` 为真时按 `restartDebounce` 防抖重启。
4. `onCloseDevServer` / `onExit`：终止 Electron、关闭编译器。

**build**
1. `onBeforeBuild`：并行构建 main 与 preload，任一失败即抛错中断。
2. `onCloseBuild`：清理编译器。

## 5. 验收标准

- AC1 `main` 为字符串时归一化为绝对路径；`outDir` 缺省为 `<root>/dist-electron`；`main` 缺失或非法时抛出可读错误。
- AC2 主进程配置 `target === 'electron-main'`、产物落在 `<outDir>/main/main.js`、`mode` 随 dev/build 切换。
- AC3 预加载配置 `target === 'electron-preload'`、产物 `<outDir>/preload/preload.js`、`chunkFormat === 'commonjs'` 且禁用 chunk 动态加载。
- AC4 两类配置都包含 TypeScript 转译规则（`builtin:swc-loader`）与 `process.env.NODE_ENV` 定义。
- AC5 `resolveRendererUrl` 正确组合 https / hostname / port / base，`base` 为 `/` 时得到 `http://localhost:3000/`。
- AC6 `createElectronEnv` 注入 `ELECTRON_RENDERER_URL` 与 `NODE_ENV`，删除父进程的 `ELECTRON_RUN_AS_NODE`（否则 Electron 会退化为纯 Node 运行），用户 `env` 优先级最高且值为 `undefined` 的键被移除。
- AC7 构建产物可被 Electron 直接加载：`electron` 保持 external（产物中出现 `require("electron")`），不内联 electron 代码。
- AC8 dev 下关闭服务不会留下 Electron 孤儿进程。

## 6. 测试清单

单测（`npm run test`）：

- `options.test.ts`：AC1，含字符串/对象两种入口、绝对路径直通、自定义 outDir、默认值、异常入参。
- `config.test.ts`：AC2 / AC3 / AC4，含用户 `external` 与 `rspackConfig` 覆盖。
- `utils.test.ts`：AC5 / AC6，含 `base`、https、`ELECTRON_RUN_AS_NODE` 清理、`undefined` 删除、深合并。
- 集成（手动/脚本）：AC7 / AC8，用真实 rspack 构建一次并检查产物、启动 Electron 后关闭服务观察进程。

## 7. 非目标（当前版本）

- 不自动改写用户 `package.json` 的 `main` 字段。
- 不内置 electron-builder 配置。
- 不处理多窗口 / 多入口的 preload 路由。
