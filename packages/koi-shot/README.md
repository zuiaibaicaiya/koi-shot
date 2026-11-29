# koi-shot（原生模块）

把 [KoiShot](../../../KoiShot) 的截屏界面接进 Node.js：唤起覆盖层、框选标注、
工具栏保存/复制，图片数据以 `Buffer` 回到 Promise。

**Qt 侧只产出一个动态库；本模块用 `libloading` 直接加载它，进程内调用，不起子进程。**
**也不修改 KoiShot 一行源码** —— 构建靠 CMake 的 `CMAKE_PROJECT_INCLUDE` 注入，
运行时只观察浮层已有的副作用（保存写文件 / 复制进剪贴板 / 收尾时 hide）。
理由与代价见 [SPEC.md](./SPEC.md)。

## 用法

```js
const koi = require('@koi-shot/native')

const result = await koi.capture({ action: 'save', format: 'png' })

if (result.cancelled) return          // 用户按了 Esc，不是错误

require('node:fs').writeFileSync('shot.png', result.image.data)
console.log(result.action, result.filePath, result.scaleFactor)
```

完整签名见 `index.d.ts`（由 `#[napi]` 自动生成）。

```ts
capture(options?: {
  action?: 'save' | 'copy'         // 框选松手即提交的动作，默认 save
  format?: 'png' | 'jpeg' | 'raw'  // 回传格式，默认 png（落盘恒为 PNG）
  jpegQuality?: number             // 1..100
  saveDir?: string                 // 「保存」的落点，默认系统临时目录
  timeoutMs?: number               // 超时后取消会话并抛 KOI_TIMEOUT
  restoreFocus?: boolean           // 结束后把焦点还给截屏前的窗口（Windows）
  keepClipboard?: boolean          // 「复制」是否仍写剪贴板，默认 true
}): Promise<{
  action: 'save' | 'copy' | 'cancel'
  image: { data: Buffer; format: string; width: number; height: number; stride: number; scaleFactor: number } | null
  filePath: string | null
  scaleFactor: number
  durationMs: number
  cancelled: boolean
}>

abort(): boolean          // 取消正在进行的截屏（等价于 Esc）
isSupported(): { supported: boolean; reason?: string }
shutdown(): void          // 结束进程内的 Qt 运行时（通常不必调用）
configureLibrary(path: string): void  // 库不在默认位置时才需要
```

首次 `capture()` 会懒建 Qt 运行时（`QApplication` 在 DLL 自建的线程里），约 1~2s；
之后常驻复用，每次只付「抓屏 + 贴快照」的代价。

### Electron

必须在**主进程**加载（渲染进程的 sandbox 无法加载原生库）：

```ts
// main.ts
import { capture } from '@koi-shot/native'
ipcMain.handle('koi:capture', async () => {
  const r = await capture({ action: 'copy' })
  return r.image ? { ...r, image: { ...r.image, data: r.image.data.toString('base64') } } : r
})
```

## 构建

```bash
npm run build:native   # Qt 侧：koishot_core.dll → windeployqt → bin/
npm run build          # Rust 侧：koi_shot.<triple>.node
npm test
```

`build:native` 默认到 `../../../../KoiShot` 找源码（即 `C:/web/KoiShot` 与
`C:/web/koi-shot` 并排检出）。可用 `KOISHOT_SOURCE` / `KOISHOT_BUILD` /
`QT_PREFIX` 覆盖。

产物布局：

```
bin/
  koishot_core.dll        截屏核心（C ABI，9 个导出）
  Qt6*.dll                windeployqt 部署
  platforms/qwindows.dll  缺了它宿主进程会直接 abort
  styles/ imageformats/ multimedia/ ...
  ZXing.dll, koishot_qhotkey.dll, onnxruntime.dll
node_modules/…/koi-shot.win32-x64-msvc.node
```

所有 DLL 必须同在 `bin/`：加载时会把「被加载 DLL 所在目录」压进依赖搜索路径
（`SetDllDirectoryW`），散到别处就得改宿主 `PATH`。

## 发布（多平台）

主包 `@koi-shot/native` 本身**不含二进制**，它通过 `optionalDependencies` 挂 5 个平台子包，
npm 只安装与本机 `os`/`cpu`/`libc` 匹配的那一个：

```
@koi-shot/native                主包：index.js / index.d.ts（无二进制）
└─ optionalDependencies
   ├─ @koi-shot/native-win32-x64-msvc      koi-shot.<suffix>.node + bin/（koishot_core + Qt 运行期）
   ├─ @koi-shot/native-darwin-x64
   ├─ @koi-shot/native-darwin-arm64
   ├─ @koi-shot/native-linux-x64-gnu
   └─ @koi-shot/native-linux-arm64-gnu
```

> 这里必须是 `optionalDependencies` 而不是 `peerDependencies`：peer 要求用户自己
> 安装、且 npm 不会按平台挑；optional 才能让 npm 只装匹配当前机器的那一个，
> 装不上时也不会让整个 install 失败（`index.js` 会给出「找不到原生绑定」的提示）。
>
> 作用域包还有一个必须项：`publishConfig.access: "public"`。带作用域的包默认按
> restricted 处理，漏了这一行 `npm publish` 会要求付费组织，或者直接 402。
> 首次发布前 `@koi-shot` 这个 scope 要已经在 npm 上存在并归你的账号所有。

子包布局（`.node` 与 `bin/` 同级，`locate_core()` 找的就是「与本 .node 同目录的 bin/」）：

```
@koi-shot/native-win32-x64-msvc/
├── package.json
├── koi-shot.win32-x64-msvc.node
└── bin/  koishot_core.dll + Qt6*.dll + platforms/ + onnxruntime.dll …
```

发布流程（每个平台在**自己的**机器/runner 上跑）：

```bash
npm run build:native -- --stage     # koishot_core + Qt 运行期 → npm/<suffix>/bin
npm run build -- --target <triple>  # .node
npm run artifacts                   # 把 .node 收进 npm/<suffix>/
```

全部平台齐了之后：

```bash
npm run sync:versions   # 版本对齐（npm version 之后跑，保证子包版本一致）
npm run check:staged    # 体检：5 个平台包的 .node + bin/ + 平台插件是否都在
npm publish             # prepublishOnly 会先跑 check:staged，再 napi prepublish
```

`check:staged` 是刻意的硬门槛：`npm publish` 本身不会检查 `bin/` 在不在，
少一个的后果是用户 `require` 时才炸，且报错毫无指向性。

CI（仓库根 `.github/workflows/native.yml`）里原生库的构建按仓库变量开关：

- `vars.KOISHOT_REPO`（如 `your-org/KoiShot`）+ `secrets.KOISHOT_TOKEN`
- 配了才会 checkout KoiShot、装 Qt、跑 `build:native --stage` 并上传 `native-<suffix>` 产物；
- 没配时只构建 Rust 绑定，`check:staged` 会在发布前把缺 `bin/` 的平台挡下来。

## 跨平台编译（cargo）

Rust 侧是**纯 Rust**（只依赖 `libloading`），没有 C 依赖的交叉编译坑。
规则按 [napi.rs/docs/cross-build](https://napi.rs/docs/cross-build)，脚本会按主机自动挑标记：

```bash
npm run cross:check      # 5 个目标逐个 cargo check（不链接，不需要交叉链接器）
npm run cross:build      # 只编本机目标
npm run cross:build:all  # 编本机可行的全部目标
node scripts/cross-build.mjs --target x86_64-unknown-linux-gnu
```

**`.cargo/config.toml` 不要手写 linker/rustflags** —— CLI 会按标记自动设置
（musl 自动加 `-C target-feature=-crt-static`；glibc 通过 `@napi-rs/cross-toolchain`
下载 gcc 并设 CC/AR/sysroot）。

### 各种组合的实际可行性

| 主机 → 目标 | 标记 | 本机（Windows x64）实测 |
|---|---|---|
| Windows → Windows MSVC | 无 | ✅ 已产出 `.node` |
| macOS → darwin x64/arm64 | 无 | — 需 macOS 主机 |
| Linux → Linux glibc | `--use-napi-cross` | — 需 Linux 主机（glibc 下限 2.17） |
| Linux → 其它 | `-x` + zig | — |
| **Windows → Linux** | `-x` + zig | ⚠️ 可行，但需先装 zig |
| **Windows → macOS** | ✗ | ❌ 官方明确不支持，无变通 |
| macOS/Linux → Windows MSVC | `-x` + clang | — cargo-xwin |

`npm run cross:check` 在本机对 **5 个目标全部通过**（check 不链接）。
但 **check ≠ link**：链接还需要各目标的链接器 / 工具集。

### Windows 上编 Linux

三步：

1. 装 zig —— 最新稳定版 **0.17.1**：
   `https://ziglang.org/download/zig-windows-x86_64-0.17.1.zip`（约 96MB）
2. 不用改全局 PATH，把解压目录告诉脚本即可：设环境变量 `ZIG_HOME` 指向
   `zig-x86_64-windows-0.17.1` 那个目录（里面直接是 `zig.exe`）。
3. `npm run cross:build -- --target x86_64-unknown-linux-gnu`
   脚本会带 `--cross-compile`，napi 首次运行会自动安装 cargo-zigbuild。

> cargo-zigbuild 对新版 zig 通常滞后。若报 `unsupported zig version`，
> 退到 `0.14.1`（napi 文档写的兼容区间是 0.12–0.14）。

产出后验 glibc 下限：

```bash
objdump -T koi-shot.linux-x64-gnu.node | grep -o 'GLIBC_[0-9.]*' | sort -Vu | tail -1
```

`--use-napi-cross` 构建应 ≤ `2.17`；走 zig 的 `-x` 则是 zig 默认值（0.12–0.14 为 `2.28`）。

### macOS：没有捷径

**从 Windows 无法产出 Mach-O。** 官方矩阵明确不支持，也不是换个 zig 版本能解决的
（缺 Apple SDK 与 ld64）。可用路径只有两条：

1. CI 的 `macos-latest` runner —— `.github/workflows/CI.yml` 的 build 矩阵已含
   `darwin-x64` / `darwin-arm64`；
2. 一台真实的 Mac：`rustup target add` 另一架构即可，**不需要任何交叉标记**。

### 交叉编译省不掉构建机

`.node` 能交叉编，但平台包里的 `bin/`（`koishot_core` + Qt6 运行期 + 平台插件）
**必须在该平台用本地 Qt 构建**。所以 5 个平台包各自仍需要一台目标 OS 的构建机
（或对应的 CI runner）—— 交叉编译只省掉「跑 Rust 编译」这一步。

## 在 GitHub Actions 上编译

这是拿到 **macOS / Linux 产物**最省事的路：三个平台各用原生 runner，不需要交叉编译。

### 1. KoiShot 源码从哪来

Qt 源码在另一个仓库（Gitee）。GitHub 的 runner 在境外，实测对 Gitee 的
`git clone` 与 `repository/archive` 都拿不到内容（后者匿名访问直接 403），
所以仓库里带了一份**源码快照**：

```
packages/koi-shot/native/vendor/koishot-src.tar.gz   ~3.2MB（约 520 个文件）
packages/koi-shot/native/vendor/koishot-src.txt      记录 commit
```

CI 按优先级取源码：

1. 仓库变量 `KOISHOT_REPO`（可指向 GitHub 镜像，境外最可靠）
2. Gitee 上游（clone 成功就用）
3. 仓库内快照 ← 目前实际走的是这条

更新上游后重打快照：

```bash
cd packages/koi-shot
npm run vendor:koishot        # 默认读 ../../../KoiShot
```

快照是只读副本，不改 KoiShot 任何代码；`git archive` 只导出已提交内容，
工作区有未提交改动时脚本会告警。

### 2. Qt 版本与模块

装 **6.10.1**，用 `aqtinstall` 直接装（不是 `jurplel/install-qt-action`）。两个原因：

1. **Windows 上的 6.11+ 装不了**：从 6.11 起 Qt 的 Windows 仓库改成
   `qt6_6121/qt6_6121_msvc2022_64/` 这种按 arch 分子目录的布局，而 aqtinstall
   3.3.0（最新）只认 `qt6_6121/qt6_6121/` 的旧布局，`install-qt` 直接报
   `Failed to locate XML data for Qt version '6.12.1'`（`--base` 指过去也没用）。
   6.10.1 是 Windows 上 aqt 能装的最高版本，三平台都有。
2. **action 在 Windows 上会拿错 Python**：`install-qt-action` 解析到 runner 自带的
   Python 3.15，aqtinstall 3.3 不支持它而 exit 1；`setup-python` 也改不动它的解析。

`modules` 只写 `qtmultimedia`。**`qtsvg` 与 `qttools`（`LinguistTools` 在这里）
属于 base 包**：三个平台的 base 包 `DownloadableArchives` 都含 `qtsvg-*.7z` /
`qttools-*.7z`。把它们写进 modules 会让 aqt 去找不存在的
`qt.qt6.<ver>.addons.qtsvg` 而报错。

安装后落盘目录名与 arch 不同（`gcc_64` / `macos` / `msvc2022_64`），脚本按平台
映射后再用 `Qt6Config.cmake` 反推兜底，不硬编码。

### 3. CI 会做什么

| 任务 | 内容 |
|---|---|
| `check` | oxlint + cargo fmt + clippy + `cross:check`（5 个目标 cargo check） |
| `build`（5 个 runner） | `napi build` → 上传 `bindings-*`；再取 KoiShot → 装 Qt → `build:native --stage` → 上传 `native-*` |
| `smoke`（3 个） | 按发布布局摆好 `.node` + `bin/`，`isSupported()` 真 dlopen 一次 |
| `publish` | 打 tag 时：`assemble` → `check:staged` → 逐包 `npm publish` |

runner 选择有讲究：`macos-latest` 已是 macOS 26 **arm64**，所以 darwin-x64 落在
`macos-15-intel`；Linux 用 `ubuntu-22.04` 而非 `-latest`（后者已 24.04/26.04，
编出的 `.so` 会依赖更高的 glibc）。

### 4. 发布

```bash
npm version 1.0.1     # 同步主包与 5 个平台子包的版本
git push --follow-tags
```

**必须用 `npm publish` 逐包发，不能用 `napi prepublish`**：后者按 `files`
逐项做 `isFile()` 断言、且不展开 glob，遇到 `"bin"`（目录）直接判
`missing bin` —— 带 Qt 运行期的平台包发不出去。顺序是先 5 个子包、再主包，
因为主包的 `optionalDependencies` 指向它们。

需要 `secrets.NPM_TOKEN`，且 `@koi-shot` 这个 scope 必须已存在并归发布账号所有。

## 结构

```
packages/koi-shot/
  src/lib.rs            napi 导出 + libloading 加载 + #[repr(C)] ABI 镜像
  native/
    KoiShotEmbed.cmake  注入式构建模块（不改 KoiShot 的 CMakeLists）
    build-windows.cmd   vswhere → vcvars → cmake → ninja
    embed/              对象图、会话、编码、C ABI、平台适配
    vendor/             KoiShot 源码快照（CI 用，3.2MB tar.gz）
  npm/<suffix>/         5 个平台子包的 package.json（二进制由构建产出，不入库）
  scripts/build-native.mjs       构建 + 收产物 + 部署 Qt 运行期 + 自检
  scripts/vendor-koishot.mjs     重打 KoiShot 源码快照
  scripts/assemble-artifacts.mjs 把各平台 bin/ 与 .node 拼进 npm/<suffix>/
  scripts/check-staged.mjs       发布前体检
  scripts/sync-platform-versions.mjs
  scripts/patch-napi-cli.mjs     postinstall 的 CLI 兜底补丁（见文末）
  index.js / index.d.ts / *.node 构建产物，不要手改
```

## 新增导出

在 `src/lib.rs` 里加 `#[napi]` 函数即可，宏同时生成 JS 导出与类型声明：

```rust
#[napi]
pub fn multiply(left: i32, right: i32) -> i32 {
  left * right
}
```

## 本机环境注意

`@napi-rs/cli` 在构建收尾阶段会 spawn `reg.exe` 读取机器标识，用于跨进程文件锁。
本机安全策略把 `reg.exe` 列入程序黑名单，进程创建直接返回 `EPERM`，而 CLI 只处理了
回调里的错误、没处理同步抛错，于是以 `Internal Error: spawn EPERM` 中断
（此时 Rust 编译其实已经成功，`.node` 也已写出）。

处理方式：

1. **推荐**：在「安全中心 → 命令安全 → 程序黑名单」移除 `reg.exe`，一次解决；
2. 当前兜底：`scripts/patch-napi-cli.mjs` 在 `postinstall` 里给
   `executeProcessIncarnationCommand` 的 `execFile` 包一层 `try/catch`。
   读不到机器标识时 CLI 跳过文件锁并打一条 warning，构建正常完成。

> 补丁只改 `node_modules`，不进入发布内容；CLI 升级导致函数签名变化时脚本会打印
> 「未匹配到目标函数」并跳过，不会把文件改坏。

## CI / 发布

`.github/workflows/CI.yml` 由模板生成，按 `napi.targets` 在三平台预编译，
通过 npm 的按平台子包分发二进制。发布前需要配置 `NPM_TOKEN`。
