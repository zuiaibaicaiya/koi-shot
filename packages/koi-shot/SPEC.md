# koi-shot 原生扩展 SPEC（as-built）

> 把 `C:\web\KoiShot` 的截屏界面接进 Node.js：唤起覆盖层 → 用户框选标注 →
> 工具栏保存/复制 → 图片数据回到 Promise。
>
> **Qt 侧只产出一个动态库；Node 侧用 napi-rs 直接加载它，进程内调用，不起子进程。**

状态：**P0 已实现，Windows x64 端到端验证通过**。

---

## 0. 架构

```
Node 进程（单进程，无子进程）
├── JS 线程        capture() → Promise
│        │
├── libuv 线程池    AsyncTask::compute
│        │         ├─ koi_capture_begin ───┐
│        │         └─ koi_capture_take  ───┤（阻塞等用户）
│        │                                 │
└── Qt UI 线程（DLL 内部自建）◄─────────────┘
          QApplication + CaptureOverlayWidget
          └─ 用户框选/标注 → 保存或复制 → hide()
                                          ↓
                               koi_capture_result（DLL 分配）
                                          ↓
                             Rust 拷成 Buffer → resolve(Promise)
```

产物只有一个动态库：

| 产物 | 形态 | 位置 | 谁用 |
|---|---|---|---|
| `koishot_core` | SHARED，导出 9 个 C 函数 | `bin/koishot_core.dll` | napi（libloading）/ 任意 C 宿主 |
| `koi_shot.node` | napi-rs | 包根 | JS |

不再有 `koiShotHelper.exe`。

---

## 1. 两个硬约束

### 1.1 不改 KoiShot 源码

`performAction()` / `finishCapture()` 是 private 且非 virtual，外部无法覆写；
`CaptureOverlayWidget` 也没有「截完了」的信号。所以「拿到结果」只能**观察它已有的副作用**：

| 动作 | 副作用 |
|---|---|
| 保存 | 把 PNG 写进 `m_storageViewModel->savePath()` 指向的目录 |
| 复制 | 把 QImage 交给系统剪贴板（并设了 devicePixelRatio） |
| 收尾 | `hide()` —— 唯一必经、可观察的状态变化 |

`Session::open()` 记两个现场，在 `Hide` 事件里差分：

```
目录里多了 *.png          → SAVE
剪贴板图 cacheKey 变了     → COPY
两者都没有                → 取消（KOI_E_CANCELLED）
```

- `savePath` 由 `StorageViewModel::setSavePath()`（公开 Q_INVOKABLE）接管，指向调用方
  给的目录。**不能留空** —— 空值会让浮层回落到 `QDir::homePath()`，写进用户主目录。
- `Hide` 必须先见过 `Show` 才算数：`showAndActivate()` 里的 `refreshSnapshot()`
  在上一轮仍可见时会先 `hide()` 一次再抓屏，那次不是会话结束。

### 1.2 已知代价

| 代价 | 原因 | 影响 |
|---|---|---|
| 拿不到选区全局坐标 | `selectionInGlobal()` 是 private | `rect` 恒为 0 |
| `scaleFactor` 是估算 | PNG 不携带 DPR，只有剪贴板路径带 | 保存路径下按光标所在屏估 |
| 落盘固定 PNG | 浮层里就是 `image.save(path,"PNG")` | `format: jpeg/raw` 只影响回传 |
| 与桌面版配置隔离 | `applicationName` 用 `koiShotHelper` | 读不到用户在桌面版配的标注默认值 |

### 1.3 构建：`CMAKE_PROJECT_INCLUDE` + `DEFER`

```bash
cmake -S <KoiShot> -B <build> -DCMAKE_PROJECT_INCLUDE=<pkg>/native/KoiShotEmbed.cmake
```

- `CMAKE_PROJECT_INCLUDE` 在**每个 `project()` 之后**被 include，此时作用域正是
  KoiShot 顶层，`${CMAKE_SOURCE_DIR}`、`thirdpart/` 路径、`cmake/*.cmake` 的守卫全保持原语义。
- 那一刻 `koishot_app` 还没定义 → 用 `cmake_language(DEFER CALL ...)` 推迟到该目录
  处理结束再建目标，这时所有目标就绪，直接 `target_link_libraries(... koishot_app)`。
- **必须防一手**：`CMAKE_PROJECT_INCLUDE` 对 `add_subdirectory` 进来的第三方工程同样
  生效（KoiShot 拉 `thirdpart/zxing-cpp`，它有自己的 `project()`）。模块首行用
  `CMAKE_CURRENT_SOURCE_DIR STREQUAL CMAKE_SOURCE_DIR` 判断并 `return()`，
  否则 DEFER 会注册到子目录作用域，永远等不到 `koishot_app`。

---

## 2. 模块清单

新增（全在 npm 包内；KoiShot 里没有任何新文件）：

```
packages/koi-shot/native/
├── KoiShotEmbed.cmake        构建模块（注入式，§1.3）
├── build-windows.cmd         Windows 构建入口（vswhere → vcvars → cmake → ninja）
└── embed/
    ├── koishot_embed.h       公开 C ABI（唯一对外头）
    ├── koishot_embed.cpp     导出实现：校验 / 转调 / 所有权 / 异常拦截
    ├── embed_bootstrap.*     QApplication 构造前后的配置（含 DPI 感知）
    ├── embed_options.*       C 结构体 → C++ 选项（按 struct_size 逐字段读）
    ├── embed_platform.*      插件路径、屏录权限、前台窗口、Wayland 探测
    ├── embed_host.*          对象图（AppSettings/Storage/ScreenshotVM/浮层）
    ├── embed_session.*       观察式会话：差分、取消、超时
    ├── embed_result.*        QImage → PNG/JPEG/BGRA 编码
    └── embed_runtime.*       自建 UI 线程 + QApplication 宿主
```

改动（KoiShot 内：零）。所有接入点都是公开 API：

| 用途 | API |
|---|---|
| 建对象图 | `AppSettings()` / `DesktopSnapshot` / `StickyImageStore` / `ScreenshotViewModel(...)` / `StorageViewModel(AppSettings&)` / `CaptureOverlayWidget(9 形参)` |
| 接管保存落点 | `StorageViewModel::setSavePath(QUrl)` |
| 唤起浮层 | `CaptureOverlayWidget::showAndActivate(mode)` |
| 观察收尾 | `QObject::installEventFilter` + `QEvent::Hide` |
| 取消 | `QWidget::close()` |
| 读结果 | `QFile`（保存）/ `QClipboard::image()`（复制） |

---

## 3. 动态库的 C ABI

`koishot_embed.h`，`extern "C"`，`__cdecl`，9 个导出（`dumpbin /exports` 实测）：

```
koi_abi_version() -> u32
koi_runtime_create(const koi_runtime_options*, koi_runtime**)
koi_runtime_destroy(koi_runtime*, i32 force)
koi_capture_begin(koi_runtime*, const koi_capture_options*, koi_session**)
koi_capture_take(koi_session*, koi_capture_result**, i32 timeout_ms)
koi_capture_cancel(koi_session*)
koi_result_free(koi_capture_result*)
koi_session_destroy(koi_session*)
koi_last_error() -> const char*        // 线程本地
```

四条不变量：

1. 只出现 C 类型；无 `std::string` / `QImage` / 引用 / 异常。
2. 入参结构体首字段 `struct_size`，实现按偏移逐字段「存在才读」，老调用方不会越界。
3. 字符串一律 UTF-8。
4. **结果内存由库分配、库释放**。`koi_capture_result` 是 `ResultHolder` 的首成员，
   `koi_result_free` 把指针还原成 holder 再 delete —— 调用方 CRT 是哪个都无所谓
   （Windows 上 core 是 `/MD`，Rust 常是 `+crt-static`）。

`koi_capture_take` 而不是 `poll`：让库返回整块结果，所有权一目了然。

会话状态机：`begin → Active → (保存/复制/Esc) → Hide → 终态`。
`m_done` 只置一次，谁先到谁赢。`begin` 在已有活跃会话时返回 `KOI_E_BUSY`，
**不做队列** —— 两个浮层叠一起是纯粹的 bug，串行是调用方的责任。

---

## 4. 线程模型（本方案的关键）

`koi_runtime_create` 起一条线程，在那条线程里依次做：

```
applyProcessAttributes()   // DPI 感知 + 缩放舍入策略，必须在 QApplication 之前
prepareQtRuntime()         // 设 QT_PLUGIN_PATH（见 §5.1）
QApplication app(...)      // 生命周期 = 这条线程
OverlayHost.build()        // 建对象图 + 首帧预热
publishReady()             // create 返回
app.exec()                 // 阻塞到 koi_runtime_destroy
delete host; ~QApplication // 必须回到同一线程
```

调用方（Rust，跑在 libuv 线程池）与 UI 线程的唯一交互是：

- `koi_capture_begin` → `QMetaObject::invokeMethod(app, fn, Qt::BlockingQueuedConnection)`
- `koi_capture_cancel` → `invokeMethod(session, fn, Qt::QueuedConnection)`
- `koi_runtime_destroy` → `invokeMethod(app, quit, QueuedConnection)` + 条件变量等 3s

**BlockingQueuedConnection 没有超时，是有意的**：Qt 的 UI 线程一旦不响应，进程已经没有
可恢复的状态；与其返回一个假的成功让调用方继续往下走，不如停在那里。

已知风险（P1 处理）：

- Qt 文档把 QWidget 限定在「QApplication 所在线程」。Windows 上在自建线程里建
  `QApplication` **实测可用**，但不是官方承诺，所以需要三平台各跑一遍冒烟。
- Electron 主线程若已被 Chromium 设成 PerMonitorV2，我们的 `SetProcessDpiAwarenessContext`
  会失败（忽略即可），但坐标口径以先设者为准 —— 这是我们坚持在 `prepareQtRuntime`
  之前就抢设 DPI 感知的原因。

---

## 5. 进程内的两个致命细节

### 5.1 Qt 平台插件路径

被 `dlopen` 进 node.exe 的 Qt 会去**编译期路径**（`C:/Qt/plugins`）找 `qwindows.dll`。
打包后那里不存在 → `QApplication` 构造失败 → Qt 的 `qFatal` → **整个 Node 进程 abort**，
JS 侧抓不到任何异常。所以 `prepareQtRuntime()` 在 `QApplication` 之前：

```cpp
qputenv("QT_PLUGIN_PATH", <DLL 所在目录>);
qputenv("QT_QPA_PLATFORM_PLUGIN_PATH", <DLL 所在目录> + "/platforms");
```

目录用 `GetModuleHandleExW(FROM_ADDRESS, &moduleDirectory, ...)` 反查自身模块得到。
调用方已设 `QT_QPA_PLATFORM_PLUGIN_PATH` 时不覆盖。

### 5.2 依赖搜索路径（踩过）

`libloading` 在 Windows 上用 `LOAD_WITH_ALTERED_SEARCH_PATH` 并给路径加 `\\?\` 前缀，
这个组合下**同目录的 Qt6Core.dll 常常解析不到**，报错只有一句
`LoadLibraryExW failed`（libloading 不暴露 GetLastError）。

修法：加载前后 `SetDllDirectoryW(<DLL 目录>)` 把它压进搜索路径，加载完复位。
失败时再用裸 `LoadLibraryExW` 拿 `GetLastError` 拼出可诊断的信息
（126 = 缺依赖模块 / 1114 = DllMain 失败 / 193 = 架构不符）。

---

## 6. napi-rs 绑定

### 6.1 导出

```ts
capture(options?: CaptureOptions): Promise<CaptureResult>
abort(): boolean
isSupported(): { supported: boolean; reason?: string }
shutdown(): void
configureLibrary(path: string): void
```

类型全部由 `#[napi(object)]` 生成到 `index.d.ts`。

### 6.2 为什么 napi 侧不链 Qt

`Cargo.toml` 加 `libloading`，**不**在编译期链接 koishot_core 的 import lib：
CI 不需要 Qt 就能编出 `.node`；换库/换路径不用重编；加载失败还能降级成
`isSupported() === false` 而不是一启动就崩。

代价是 `#[repr(C)]` 结构体要手工镜像（`RawRuntimeOptions` / `RawCaptureOptions` /
`RawCaptureResult`），并由 `koi_abi_version()` 兜底校验 —— 布局不符直接
`KOI_UNSUPPORTED`，绝不「试试看能不能跑」。

### 6.3 线程与取消

- `capture()` 返回 `AsyncTask`，跑在 libuv 线程池；不引 `tokio_rt`。
- `take()` 在池线程上阻塞等用户。一次截屏占一条池线程 —— 有意为之，
  截屏是「等用户」不是「算数据」。
- 带 `timeoutMs` 时按 deadline **分片**调用 `take`（不能先 `take(-1)`，
  那一次调用就无限阻塞，deadline 永远检查不到）。
- `abort()` 只取函数指针与句柄就放锁，绝不持锁调用 —— 否则它会等到截屏结束，
  正好丢掉存在的意义。
- `Buffer::from(vec)` 拷完立刻 `result_free`，不持有 DLL 内存。

### 6.4 库定位

1. `configureLibrary(path)`
2. 环境变量 `KOISHOT_CORE`
3. 与本 `.node` 同目录 / 同目录下 `bin/` / 上一级 `bin/`

「本 .node 的目录」在 Windows 上用 `GetModuleHandleExW(FROM_ADDRESS)` 反查自身模块。
**不能用 `current_exe()`** —— 那返回宿主（node / electron）的路径。

---

## 7. 图片数据

| `format` | 内容 | 4K 一张 |
|---|---|---|
| `png`（默认） | PNG 字节流，与磁盘文件**逐字节相同** | 2~8 MB |
| `jpeg` | 解码后重编码，quality 可调 | 200~800 KB |
| `raw` | BGRA8888 紧密排列 + `stride` | w×h×4（≈33 MB） |

- 一律 `Buffer`，**不用 base64**（多 33% 体积 + 一次全量字符串拷贝）。
- `raw` 逐行裁剪：`QImage` 的 scanline 有 4 字节对齐填充，直接给 `bits()` 会让
  `createFromBitmap` 把填充当像素读，右侧出现斜纹。输出 `stride == width*4`。
- PNG 走「读文件字节」而不是「解码再编码」：重编码会改变字节，
  调用方拿到的 `filePath` 与 `data` 就对不上。

---

## 8. 错误码

napi 侧抛 `Error`，message 以 `KOI_XXX:` 开头。

| 码 | 触发 | 处置 |
|---|---|---|
| `KOI_CANCELLED` | 用户 Esc / `abort()` | **正常分支**：resolve `{cancelled:true}`，不 reject |
| `KOI_TIMEOUT` | 超过 `timeoutMs`，会话已取消 | 提示后重试 |
| `KOI_BUSY` | 已有活跃会话 | 串行化 |
| `KOI_NO_DISPLAY` | 无显示器 / RDP 断开 | 降级 |
| `KOI_PERMISSION` | macOS 未授予屏幕录制 | 引导去设置 |
| `KOI_INIT` | QApplication / 平台插件 / 找不到库 | 检查构建与部署 |
| `KOI_ENCODE` / `KOI_IO` | 编码失败 / 落盘失败 | 重试 / 换目录 |
| `KOI_UNSUPPORTED` | Wayland / ABI 版本不符 | 明确告知 |
| `KOI_INTERNAL` | 兜底 | 上报 |

三条规则：

1. **异常绝不穿越 ABI**：每个导出函数 `try/catch(...)`。
2. **取消不是错误**：`status==1` → resolve，不 reject。
3. **超时与崩溃要分开**：协议上都是「没有结果」，按耗时区分。

---

## 9. 资源释放

| 资源 | 分配 | 释放 | 时机 |
|---|---|---|---|
| `koi_runtime` | core | core | `shutdown()` / 进程退出 |
| `koi_session` | core | core（`deleteLater` 回 UI 线程） | take 后 |
| 结果字节 | core | core（`result_free`） | Buffer 拷贝后立刻 |
| 整屏快照 | `DesktopSnapshot` | 浮层 `finishCapture/closeEvent` | 会话终态 |
| `Library`（Rust） | libloading | **永不 drop** | 见下 |

- **DLL 永不卸载**：卸载一个跑过 `QApplication` 的库会在 `DllMain` 里跑 Qt 的全局析构，
  而那时 loader lock 已被持有 —— 死锁。Node 本来也不会卸载 addon，`Library` 一直
  留在 `State` 里即可。
- `koi_session_destroy` 若会话未取结果，先 `cancel()` 再 `take(3000)` 排空，
  否则 sink 悬在浮层上；`Session` 是 QObject，跨线程 delete 是 UB，
  统一 `deleteLater` 回它自己的线程。
- `setQuitOnLastWindowClosed(false)`：否则浮层一 hide 进程就没了。

---

## 10. 构建与部署

```bash
npm run build:native   # KoiShot 的 CMake → koishot_core.dll → windeployqt → bin/
npm run build          # napi build → koi_shot.<triple>.node
```

`bin/`：

```
koishot_core.dll
Qt6{Core,Gui,Widgets,Network,Concurrent,Svg,Multimedia}.dll
platforms/qwindows.dll     ← 缺它宿主进程直接 abort
styles/ imageformats/ multimedia/ ...
ZXing.dll  koishot_qhotkey.dll  onnxruntime.dll  onnxruntime_providers_shared.dll
```

- 所有 DLL 必须挤在同一个目录：`SetDllDirectoryW(bin)` + `LOAD_WITH_ALTERED_SEARCH_PATH`
  都按「被加载 DLL 所在目录」解析依赖。
- `build-native.mjs` 结束后自检 `platforms/` 是否存在，缺了直接报错退出 ——
  比等运行时 abort 好查得多。
- 第三方 DLL 是必须的：KoiShot 的对象库把 OCR(onnx)/二维码(ZXing)/热键(qhotkey)
  都编了进去，导入表里必然有引用，缺一个就是 `0xC0000135` 且没有任何输出。
  瘦身见 §12。
- Windows 需先经 `vcvars64.bat` 才有 `INCLUDE`/`LIB`；`build-windows.cmd` 用 `vswhere` 定位 VS。

### 10.1 多平台分发（npm 多包）

主包不含二进制，靠 `optionalDependencies` 挂 5 个平台子包，npm 按 `os`/`cpu`/`libc`
只装匹配的那一个：

```
@koi-shot/native
└─ optionalDependencies
   ├─ @koi-shot/native-win32-x64-msvc
   ├─ @koi-shot/native-darwin-x64
   ├─ @koi-shot/native-darwin-arm64
   ├─ @koi-shot/native-linux-x64-gnu
   └─ @koi-shot/native-linux-arm64-gnu
```

**必须用 `optionalDependencies` 而不是 `peerDependencies`**：peer 需要用户手动安装，
且 npm 不会按平台挑选；optional 才能让 npm 只装匹配当前机器的一个，装不上时也不让
整个 install 失败（`index.js` 会给出「找不到原生绑定」的提示）。

作用域包另有一个必须项：`publishConfig.access: "public"`。带作用域的包默认按 restricted
处理，漏了它 `npm publish` 会要付费组织或直接 402。发布前 `@koi-shot` 这个 scope
必须已存在且归发布账号所有。

`.node` 文件名由 `napi.binaryName` 决定（`koi-shot.<suffix>.node`），**不要**拿包名去拼 ——
包名带作用域后会拼出 `@koi-shot/native.win32-x64-msvc.node` 这种非法路径。
`check-staged.mjs` / `assemble-artifacts.mjs` 都读 `napi.binaryName`。

子包里 `.node` 与 `bin/` 同级 —— 这正是 `locate_core()` 的查找顺序（同目录 → `bin/`），
所以不用改任何加载逻辑：

```
@koi-shot/native-win32-x64-msvc/
├── package.json            os:["win32"] cpu:["x64"] files:["*.node","bin"]
├── koi-shot.win32-x64-msvc.node
└── bin/                    koishot_core.dll + Qt6*.dll + platforms/ + onnxruntime.dll
```

每个平台在自己的机器上：`build:native --stage` → `npm/<suffix>/bin`，
`build --target <triple>` + `artifacts` → `npm/<suffix>/*.node`。
CI 里由 `native-<suffix>` 产物汇总，`assemble-artifacts.mjs` 拼装，
`check-staged.mjs` 体检（`.node` + `bin/<core>` + `bin/platforms/<plugin>` 三样齐全）。

这条体检是硬门槛：`npm publish` 本身不检查 `bin/`，少一个的后果是用户 `require`
时才炸，且报错毫无指向性。

---

### 10.2 cargo 跨平台编译

按 [napi.rs/docs/cross-build](https://napi.rs/docs/cross-build)：**`.cargo/config.toml`
不需要手写 linker/rustflags**，CLI 按标记自动处理（musl 自动加
`-C target-feature=-crt-static`；glibc 通过 `@napi-rs/cross-toolchain` 设 CC/AR/sysroot）。

| 主机 → 目标 | 标记 |
|---|---|
| Windows → 任意 MSVC | 无（需装对应架构 C++ 工具集） |
| macOS → darwin x64/arm64 | 无 |
| Linux → Linux glibc | `--use-napi-cross`（glibc 2.17） |
| 非 Windows → Windows MSVC | `-x`（cargo-xwin + clang） |
| 任意 → musl / FreeBSD | `-x`（cargo-zigbuild + zig） |
| 任意 → macOS（非 macOS 主机） | ✗ |

本项目只依赖 `libloading`，属于纯 Rust，没有 C 依赖的交叉编译坑。
`npm run cross:check` 在 Windows x64 主机上对 5 个目标全部通过。

补充两条实测结论：

- **Windows → Linux** 走 `-x`（cargo-zigbuild），需先装 zig（当前最新稳定版 0.17.1）。
  脚本支持 `ZIG_HOME` 指向解压目录，不必改全局 PATH。cargo-zigbuild 对新版 zig
  通常滞后，报 `unsupported zig version` 时退到 0.14.1。
- **Windows → macOS 不可能**，不是配 zig 能解决的（缺 Apple SDK 与 ld64）。
  macOS 产物只能来自 macOS 主机：CI 的 `macos-latest` runner 或一台真实的 Mac。

**但 check ≠ link**：在 Windows 上链接 `aarch64-pc-windows-msvc` 需要 ARM64 的 C++
工具集，缺了只报 `link.exe returned an unexpected error`。`cross-build.mjs` 会补这条提示。

**交叉编译省不掉构建机**：`.node` 能交叉编，`bin/` 不能 —— 每个平台包的
`koishot_core` 与 Qt 运行期必须在该平台用本地 Qt 构建。5 个平台包仍各需一台目标 OS。

---

## 11. 验证状态（Windows 11 x64，Qt 6 / MSVC 19.50）

| 项 | 结果 |
|---|---|
| `koishot_core.dll` 导出 | 恰好 9 个符号，无 Qt 符号泄漏 |
| Node 加载库 | `isSupported() → {supported:true}` |
| 进程内 QApplication | 日志 `inproc 运行时就绪`（自建线程） |
| 覆盖层 | 真实弹出并铺满桌面 |
| 连续 3 次会话 | 各 ~1.2s，均正确取消，无崩溃 |
| **端到端保存** | `{action:'save', filePath:'…koiShot_20261129_164044.png', bytes:124470, w:964, h:515, dpr:1.75}`，PNG 签名校验通过 |
| ava | 2 passed |
| KoiShot `git status` | 全程干净 |

未覆盖：复制动作的真实回传（需要点工具栏按钮）、macOS / Linux、`raw` 格式。

---

## 12. 待办

P1：

- [ ] macOS / Linux 构建与冒烟（库由 `macdeployqt` + 公证分发）
- [ ] `onEvent` 实时事件流（选区变化 / 标注数）
- [ ] 选区全局坐标（需 KoiShot 暴露只读 getter，或改回 sink 注入）

P2：

- [ ] 瘦身：把 OCR/表格/翻译/贴图/录屏对应的 TU 从 `koishot_app` 摘掉，
      去掉 onnxruntime（~11MB）与 ZXing 依赖
- [ ] 并发截屏（每会话一条独立线程）
