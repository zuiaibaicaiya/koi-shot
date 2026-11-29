#![deny(clippy::all)]

//! koi-shot 的 napi-rs 绑定：**直接加载 koishot_core 动态库**，进程内调用。
//!
//! # 这一层做什么
//!
//! 用 `libloading` 把 `koishot_core.dll`（mac/linux 下是 `.dylib` / `.so`）载进来，
//! 按 `koishot_embed.h` 的 C ABI 调用，把 `koi_capture_result` 拷成 JS 的 `Buffer`。
//! 不起子进程、不读 JSONL、不需要 helper。
//!
//! # 线程模型
//!
//! ```text
//!   JS 线程            libuv 线程池            DLL 内部 UI 线程
//!     │                    │                        │
//!     ├─ capture() ───────►│                        │
//!     │  (返回 Promise)     ├─ koi_capture_begin ───►│  QApplication + 浮层
//!     │                    ├─ koi_capture_take ────►│  (阻塞等用户框选)
//!     │                    │◄── koi_capture_result ─┤
//!     │◄── resolve(Buffer) ┘                        │
//! ```
//!
//! `QApplication` 由 DLL 自己那条线程持有 —— 本层不碰 JS 线程，也绝不在 JS 线程里
//! 跑 Qt 事件循环（那会把 Node 卡死）。
//!
//! # 为什么不用 AbortSignal
//!
//! napi-rs 对它的支持随版本变动，而这里只需要「取消当前会话」一个动作，
//! 暴露 `abort()` 由调用方在 TS 侧接信号更稳，也少一层 ABI 猜测。

use std::ffi::{c_char, c_void, CStr, CString};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use napi::bindgen_prelude::*;
use napi_derive::napi;

// ── C ABI 镜像 ──────────────────────────────────────────────────────────
//
// 与 embed/koishot_embed.h 逐字段对应。改任何一边都必须同步改另一边，
// 否则字段错位读到的就是垃圾（`struct_size` 能挡住一部分，但挡不住类型改错）。

#[repr(C)]
struct RawRuntimeOptions {
    struct_size: u32,
    app_name: *const c_char,
    inline_mode: i32,
    reserved0: i32,
}

#[repr(C)]
struct RawCaptureOptions {
    struct_size: u32,
    action: i32,
    pixel_format: i32,
    jpeg_quality: i32,
    keep_clipboard: i32,
    restore_focus: i32,
    reserved0: i32,
    save_dir: *const c_char,
    locale: *const c_char,
}

#[repr(C)]
struct RawCaptureResult {
    struct_size: u32,
    status: i32,
    action: i32,
    pixel_format: i32,
    width: i32,
    height: i32,
    stride: i32,
    scale_factor: f64,
    rect: [i32; 4],
    data: *const u8,
    data_len: usize,
    file_path: *const c_char,
    error_message: *const c_char,
}

const KOI_OK: i32 = 0;
const KOI_E_CANCELLED: i32 = 1;
const KOI_E_TIMEOUT: i32 = 3;

const KOI_ACT_COPY: i32 = 1;
const KOI_ACT_SAVE: i32 = 2;

const KOI_PIX_PNG: i32 = 0;
const KOI_PIX_JPEG: i32 = 1;
const KOI_PIX_BGRA8888: i32 = 2;

const KOI_ABI_VERSION: u32 = 1;

type FnAbiVersion = unsafe extern "C" fn() -> u32;
type FnLastError = unsafe extern "C" fn() -> *const c_char;
type FnRuntimeCreate = unsafe extern "C" fn(*const RawRuntimeOptions, *mut *mut c_void) -> i32;
type FnRuntimeDestroy = unsafe extern "C" fn(*mut c_void, i32);
type FnCaptureBegin =
    unsafe extern "C" fn(*mut c_void, *const RawCaptureOptions, *mut *mut c_void) -> i32;
type FnCaptureTake = unsafe extern "C" fn(*mut c_void, *mut *mut RawCaptureResult, i32) -> i32;
type FnCaptureCancel = unsafe extern "C" fn(*mut c_void);
type FnResultFree = unsafe extern "C" fn(*mut RawCaptureResult);
type FnSessionDestroy = unsafe extern "C" fn(*mut c_void);

struct Core {
    /// 必须活到进程结束：卸载一个跑过 QApplication 的 DLL，会在 DllMain 里跑 Qt 的
    /// 全局析构，而那时 loader lock 已被持有 —— 死锁。所以这里只保留引用，从不 drop。
    _library: libloading::Library,
    abi_version: FnAbiVersion,
    last_error: FnLastError,
    runtime_create: FnRuntimeCreate,
    runtime_destroy: FnRuntimeDestroy,
    capture_begin: FnCaptureBegin,
    capture_take: FnCaptureTake,
    capture_cancel: FnCaptureCancel,
    result_free: FnResultFree,
    session_destroy: FnSessionDestroy,
}

struct State {
    core: Option<Core>,
    explicit_path: Option<PathBuf>,
    runtime: *mut c_void,
    session: *mut c_void,
}

// 裸指针只在这里跨线程传递：runtime / session 都是 DLL 内部的不透明句柄，
// 对它们的所有操作都经过 C ABI（内部自带线程投递），本层不做解引用。
unsafe impl Send for State {}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(State {
            core: None,
            explicit_path: None,
            runtime: std::ptr::null_mut(),
            session: std::ptr::null_mut(),
        })
    })
}

// ── JS 可见类型 ─────────────────────────────────────────────────────────

/// 回传的图片。`data` 是 Node 持有的 Buffer，与 DLL 无关，可长期保存。
#[napi(object)]
pub struct CaptureImage {
    pub data: Buffer,
    /// `png`（默认）/ `jpeg` / `raw`
    pub format: String,
    pub width: u32,
    pub height: u32,
    /// 仅 `raw`（BGRA8888 紧密排列）有意义：一行字节数。
    pub stride: u32,
    pub scale_factor: f64,
}

/// 一次截图的结果。
#[napi(object)]
pub struct CaptureResult {
    /// `save` / `copy` / `cancel`
    pub action: String,
    /// 图片数据。取消时为 `null`。
    pub image: Option<CaptureImage>,
    /// 「保存」动作落盘后的绝对路径（仅当调用方给了 `saveDir`）。
    pub file_path: Option<String>,
    /// 选区所在屏的 DPR。保存路径下是估算值（见 embed_session.cpp）。
    pub scale_factor: f64,
    /// 从唤起浮层到用户结束的总耗时。
    pub duration_ms: u32,
    /// 用户按了 Esc / 被 `abort()`。为 true 时 `image` 必为 null。
    pub cancelled: bool,
}

/// 截屏选项。全部可省，省略即用默认值。
#[napi(object)]
pub struct CaptureOptions {
    /// 框选松手即提交 / 单击选区时执行的默认动作：`save`（默认）/ `copy`。
    pub action: Option<String>,
    /// `png`（默认）/ `jpeg` / `raw`。`raw` 仅对回传数据生效，落盘一律 PNG。
    pub format: Option<String>,
    /// 1..100，仅 jpeg。
    pub jpeg_quality: Option<u32>,
    /// 「保存」的落点。省略时用系统临时目录下的 koi-shot 子目录。
    pub save_dir: Option<String>,
    /// 等结果的上限（毫秒）。超时取消会话并抛 `KOI_TIMEOUT`。
    pub timeout_ms: Option<u32>,
    /// 结束后把焦点还给截屏前的窗口（Windows 实现）。
    pub restore_focus: Option<bool>,
    /// 「复制」是否仍写系统剪贴板（默认 true）。设 false 只回传、不动剪贴板。
    pub keep_clipboard: Option<bool>,
}

#[napi(object)]
pub struct SupportInfo {
    pub supported: bool,
    pub reason: Option<String>,
}

// ── 导出 ────────────────────────────────────────────────────────────────

/// 显式指定动态库位置。
///
/// 通常不必调用：会先看环境变量 `KOISHOT_CORE`，再按「与本 .node 同目录 /
/// 同目录下的 bin / 上一级的 bin」依次找 `koishot_core.dll`。
/// 只有把库挪到别处（Electron 打包后放到 asar 之外）时才需要它。
#[napi]
pub fn configure_library(path: String) -> Result<()> {
    let candidate = PathBuf::from(&path);
    if !candidate.is_file() {
        return Err(Error::new(
            Status::InvalidArg,
            format!("KOI_INIT: 不是文件 {path}"),
        ));
    }
    state().lock().unwrap().explicit_path = Some(candidate);
    Ok(())
}

/// 当前平台/部署是否可用。`reason` 为空表示可用。
#[napi]
pub fn is_supported() -> SupportInfo {
    if cfg!(target_os = "linux") && std::env::var("XDG_SESSION_TYPE").as_deref() == Ok("wayland") {
        return SupportInfo {
            supported: false,
            reason: Some("Wayland 会话暂不支持（需要 xdg-desktop-portal 抓屏）".into()),
        };
    }
    match load_core_once() {
        Ok(_) => SupportInfo {
            supported: true,
            reason: None,
        },
        Err(err) => SupportInfo {
            supported: false,
            reason: Some(err.reason.clone()),
        },
    }
}

/// 取消正在进行的截屏（等价于用户按 Esc）。
///
/// 返回值是「是否确实取消了什么」。同一时刻只允许一个会话，所以不需要 id。
#[napi]
pub fn abort() -> bool {
    /* 只取函数指针与句柄，**不要**在这里持锁调用：另一个线程正阻塞在 take() 上，
       持锁会让 abort 一直等到截屏结束，正好丢掉它存在的意义。 */
    let (cancel, session) = {
        let guard = state().lock().unwrap();
        match guard.core.as_ref() {
            Some(core) if !guard.session.is_null() => (core.capture_cancel, guard.session),
            _ => return false,
        }
    };
    unsafe { cancel(session) };
    true
}

/// 结束进程内的 Qt 运行时（幂等）。
///
/// 一般不需要调用：运行时会在首次 `capture()` 时懒建，之后常驻（省掉每次 1~2s 的
/// QApplication 初始化）。只有宿主准备退出、想尽快释放 Qt 资源时才用。
#[napi]
pub fn shutdown() {
    let mut guard = state().lock().unwrap();
    let Some(core) = guard.core.as_ref() else {
        return;
    };
    if !guard.runtime.is_null() {
        unsafe { (core.runtime_destroy)(guard.runtime, 0) };
        guard.runtime = std::ptr::null_mut();
    }
}

#[napi(ts_return_type = "Promise<CaptureResult>")]
pub fn capture(options: Option<CaptureOptions>) -> AsyncTask<CaptureTask> {
    AsyncTask::new(CaptureTask {
        options: options.unwrap_or_default(),
    })
}

impl Default for CaptureOptions {
    fn default() -> Self {
        Self {
            action: None,
            format: None,
            jpeg_quality: None,
            save_dir: None,
            timeout_ms: None,
            restore_focus: None,
            keep_clipboard: None,
        }
    }
}

pub struct CaptureTask {
    options: CaptureOptions,
}

impl Task for CaptureTask {
    type Output = CaptureResult;
    type JsValue = CaptureResult;

    fn compute(&mut self) -> Result<Self::Output> {
        run_capture(&self.options)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

// ── 主流程 ──────────────────────────────────────────────────────────────

fn run_capture(options: &CaptureOptions) -> Result<CaptureResult> {
    let started = Instant::now();
    ensure_runtime()?;

    let save_dir = match &options.save_dir {
        Some(dir) => PathBuf::from(dir),
        None => std::env::temp_dir().join("koi-shot"),
    };
    std::fs::create_dir_all(&save_dir).map_err(|err| {
        Error::new(
            Status::GenericFailure,
            format!("KOI_IO: 无法创建结果目录 {}：{err}", save_dir.display()),
        )
    })?;

    let save_dir_c = CString::new(save_dir.to_string_lossy().as_bytes()).map_err(|_| {
        Error::new(
            Status::GenericFailure,
            "KOI_INVALID_ARG: save_dir 含 NUL 字符".to_string(),
        )
    })?;

    let raw = RawCaptureOptions {
        struct_size: std::mem::size_of::<RawCaptureOptions>() as u32,
        action: match options.action.as_deref() {
            Some("copy") => KOI_ACT_COPY,
            _ => KOI_ACT_SAVE,
        },
        pixel_format: match options.format.as_deref() {
            Some("jpeg") => KOI_PIX_JPEG,
            Some("raw") => KOI_PIX_BGRA8888,
            _ => KOI_PIX_PNG,
        },
        jpeg_quality: options.jpeg_quality.unwrap_or(90) as i32,
        keep_clipboard: if options.keep_clipboard.unwrap_or(true) { 1 } else { 0 },
        restore_focus: if options.restore_focus.unwrap_or(false) { 1 } else { 0 },
        reserved0: 0,
        save_dir: save_dir_c.as_ptr(),
        locale: std::ptr::null(),
    };

    // 会话句柄要跨 begin / take 两段，所以分三次拿锁，绝不在阻塞期间持锁。
    let (begin, take, cancel, result_free, session_destroy, last_error, runtime) = {
        let guard = state().lock().unwrap();
        let core = guard
            .core
            .as_ref()
            .ok_or_else(|| Error::new(Status::GenericFailure, "KOI_INIT: 动态库未加载"))?;
        (
            core.capture_begin,
            core.capture_take,
            core.capture_cancel,
            core.result_free,
            core.session_destroy,
            core.last_error,
            guard.runtime,
        )
    };

    let mut session: *mut c_void = std::ptr::null_mut();
    let begin_status = unsafe { begin(runtime, &raw, &mut session) };
    if begin_status != KOI_OK || session.is_null() {
        return Err(Error::new(
            Status::GenericFailure,
            format!(
                "{}: {}",
                status_code(begin_status),
                last_error_text(last_error)
            ),
        ));
    }
    state().lock().unwrap().session = session;

    let deadline = options
        .timeout_ms
        .map(|limit| started + Duration::from_millis(u64::from(limit)));

    let mut raw_result: *mut RawCaptureResult = std::ptr::null_mut();

    /* 带超时的等待：按 deadline 分片调用 take。
       不能「先 take(-1) 再说」—— 那一次调用就会无限阻塞，deadline 永远不会被检查。 */
    let status = match deadline {
        None => unsafe { take(session, &mut raw_result, -1) },
        Some(deadline) => {
            let mut current = KOI_E_TIMEOUT;
            loop {
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                let remaining = (deadline - now).as_millis().min(i32::MAX as u128) as i32;
                current = unsafe { take(session, &mut raw_result, remaining.max(1)) };
                if current != KOI_E_TIMEOUT {
                    break;
                }
            }
            current
        }
    };

    if status == KOI_E_TIMEOUT {
        state().lock().unwrap().session = std::ptr::null_mut();
        unsafe { cancel(session) };
        /* 取消后给 3 秒排空：浮层要 hide、整屏快照要释放，不能一走了之。 */
        let mut drained: *mut RawCaptureResult = std::ptr::null_mut();
        let drain_status = unsafe { take(session, &mut drained, 3000) };
        if drain_status == KOI_OK && !drained.is_null() {
            unsafe { result_free(drained) };
        }
        unsafe { session_destroy(session) };
        return Err(Error::new(
            Status::GenericFailure,
            format!(
                "KOI_TIMEOUT: 超过 {}ms 仍未结束，会话已取消",
                options.timeout_ms.unwrap_or(0)
            ),
        ));
    }

    state().lock().unwrap().session = std::ptr::null_mut();

    if status != KOI_OK || raw_result.is_null() {
        unsafe { session_destroy(session) };
        return Err(Error::new(
            Status::GenericFailure,
            format!("{}: {}", status_code(status), last_error_text(last_error)),
        ));
    }

    // 结果里的指针指向 DLL 分配的那块内存，必须在 result_free 之前拷走。
    let parsed = unsafe { read_result(&*raw_result, &raw) };
    unsafe {
        result_free(raw_result);
        session_destroy(session);
    }

    let mut result = parsed?;
    result.duration_ms = u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
    Ok(result)
}

unsafe fn read_result(raw: &RawCaptureResult, _options: &RawCaptureOptions) -> Result<CaptureResult> {
    let status = raw.status;
    if status == KOI_E_CANCELLED {
        return Ok(CaptureResult {
            action: "cancel".into(),
            image: None,
            file_path: None,
            scale_factor: 1.0,
            duration_ms: 0,
            cancelled: true,
        });
    }
    if status != KOI_OK {
        return Err(Error::new(
            Status::GenericFailure,
            format!(
                "{}: {}",
                status_code(status),
                cstr(raw.error_message).unwrap_or_else(|| "未知错误".into())
            ),
        ));
    }

    let bytes: Vec<u8> = if raw.data.is_null() || raw.data_len == 0 {
        Vec::new()
    } else {
        std::slice::from_raw_parts(raw.data, raw.data_len).to_vec()
    };

    let action = match raw.action {
        KOI_ACT_SAVE => "save",
        KOI_ACT_COPY => "copy",
        _ => "cancel",
    }
    .to_string();

    let format = match raw.pixel_format {
        KOI_PIX_JPEG => "jpeg",
        KOI_PIX_BGRA8888 => "raw",
        _ => "png",
    }
    .to_string();

    let image = if bytes.is_empty() {
        None
    } else {
        Some(CaptureImage {
            data: Buffer::from(bytes),
            format,
            width: raw.width.max(0) as u32,
            height: raw.height.max(0) as u32,
            stride: raw.stride.max(0) as u32,
            scale_factor: raw.scale_factor,
        })
    };

    Ok(CaptureResult {
        action,
        image,
        file_path: cstr(raw.file_path),
        scale_factor: raw.scale_factor,
        duration_ms: 0,
        cancelled: false,
    })
}

fn ensure_runtime() -> Result<()> {
    let mut guard = state().lock().unwrap();

    if guard.core.is_none() {
        let loaded = load_core(guard.explicit_path.clone())?;
        guard.core = Some(loaded);
    }
    let core = guard.core.as_ref().unwrap();

    if guard.runtime.is_null() {
        let mut runtime: *mut c_void = std::ptr::null_mut();
        /* app_name 留空 = 用库里固定的 koiShotHelper（与桌面版隔离的 QSettings 节点）。
           填了会改 QSettings 路径，通常不需要。 */
        let options = RawRuntimeOptions {
            struct_size: std::mem::size_of::<RawRuntimeOptions>() as u32,
            app_name: std::ptr::null(),
            inline_mode: 0,
            reserved0: 0,
        };
        let status = unsafe { (core.runtime_create)(&options, &mut runtime) };
        if status != KOI_OK || runtime.is_null() {
            return Err(Error::new(
                Status::GenericFailure,
                format!(
                    "{}: {}",
                    status_code(status),
                    last_error_text(core.last_error)
                ),
            ));
        }
        guard.runtime = runtime;
    }
    Ok(())
}

fn load_core_once() -> Result<()> {
    let mut guard = state().lock().unwrap();
    if guard.core.is_none() {
        let loaded = load_core(guard.explicit_path.clone())?;
        guard.core = Some(loaded);
    }
    Ok(())
}

fn last_error_text(last_error: FnLastError) -> String {
    unsafe { cstr(last_error()) }.unwrap_or_else(|| "未知错误".into())
}

unsafe fn cstr(ptr: *const c_char) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    let value = CStr::from_ptr(ptr).to_string_lossy().into_owned();
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

fn status_code(status: i32) -> &'static str {
    match status {
        1 => "KOI_CANCELLED",
        2 => "KOI_BUSY",
        3 => "KOI_TIMEOUT",
        4 => "KOI_NO_DISPLAY",
        5 => "KOI_PERMISSION",
        6 => "KOI_INIT",
        7 => "KOI_ENCODE",
        8 => "KOI_IO",
        9 => "KOI_UNSUPPORTED",
        10 => "KOI_INVALID_ARG",
        _ => "KOI_INTERNAL",
    }
}

// ── 加载 ────────────────────────────────────────────────────────────────

fn load_core(explicit: Option<PathBuf>) -> Result<Core> {
    let path = match explicit {
        Some(path) => path,
        None => locate_core()?,
    };

    unsafe {
        let library = load_library(&path).map_err(|message| {
            Error::new(Status::GenericFailure, format!("KOI_INIT: {message}"))
        })?;

        macro_rules! sym {
            ($name:literal, $ty:ty) => {
                *library.get::<$ty>($name.as_bytes()).map_err(|err| {
                    Error::new(
                        Status::GenericFailure,
                        format!("KOI_INIT: {} 缺少符号 {}：{err}", path.display(), $name),
                    )
                })?
            };
        }

        let core = Core {
            abi_version: sym!("koi_abi_version", FnAbiVersion),
            last_error: sym!("koi_last_error", FnLastError),
            runtime_create: sym!("koi_runtime_create", FnRuntimeCreate),
            runtime_destroy: sym!("koi_runtime_destroy", FnRuntimeDestroy),
            capture_begin: sym!("koi_capture_begin", FnCaptureBegin),
            capture_take: sym!("koi_capture_take", FnCaptureTake),
            capture_cancel: sym!("koi_capture_cancel", FnCaptureCancel),
            result_free: sym!("koi_result_free", FnResultFree),
            session_destroy: sym!("koi_session_destroy", FnSessionDestroy),
            _library: library,
        };

        /* ABI 版本必须完全一致：结构体布局变了却「试试看能不能跑」，
           结果是读到越界指针然后崩在某个随机位置。 */
        let version = (core.abi_version)();
        if version != KOI_ABI_VERSION {
            return Err(Error::new(
                Status::GenericFailure,
                format!(
                    "KOI_UNSUPPORTED: 动态库 ABI 版本 {version}，本模块期望 {KOI_ABI_VERSION}\
                     （请重新执行 npm run build:native）"
                ),
            ));
        }

        Ok(core)
    }
}

fn core_library_name() -> &'static str {
    if cfg!(windows) {
        "koishot_core.dll"
    } else if cfg!(target_os = "macos") {
        "libkoishot_core.dylib"
    } else {
        "libkoishot_core.so"
    }
}

/// 加载动态库，失败时给出**可诊断**的原因。
///
/// Windows 上两件事必须一起做：
///  1. `SetDllDirectoryW` 把库所在目录压进依赖搜索路径。libloading 用
///     `LOAD_WITH_ALTERED_SEARCH_PATH` 并给路径加了 `\\?\` 前缀，依赖解析在这种
///     组合下并不总能命中同目录的 Qt6Core.dll；
///  2. libloading 的 error 只有一个笼统的 "LoadLibraryExW failed"。真正常见的是
///     126（缺依赖模块）/ 1114（DllMain 失败）/ 193（架构不符），必须拿到
///     GetLastError 才能定位，否则只能瞎猜。
#[cfg(windows)]
unsafe fn load_library(path: &std::path::Path) -> std::result::Result<libloading::Library, String> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetDllDirectoryW(path: *const u16) -> i32;
        fn LoadLibraryExW(name: *const u16, file: *mut c_void, flags: u32) -> *mut c_void;
        fn GetLastError() -> u32;
    }

    let wide_dir: Option<Vec<u16>> = path
        .parent()
        .map(|dir| dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect());

    if let Some(dir) = &wide_dir {
        SetDllDirectoryW(dir.as_ptr());
    }

    let result = libloading::Library::new(path);

    let outcome = match result {
        Ok(library) => {
            if wide_dir.is_some() {
                SetDllDirectoryW(std::ptr::null());
            }
            return Ok(library);
        }
        Err(err) => {
            let wide: Vec<u16> = path
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let handle = LoadLibraryExW(wide.as_ptr(), std::ptr::null_mut(), 0);
            if handle.is_null() {
                let code = GetLastError();
                let hint = match code {
                    126 => "（找不到依赖模块：bin/ 里缺 Qt6*.dll / onnxruntime.dll / ZXing.dll？）",
                    193 => "（架构不符：x64 Node 要用 x64 的库）",
                    1114 => "（DllMain 失败：常见于静态初始化里的 Qt 资源或全局对象）",
                    _ => "",
                };
                format!("无法加载 {}：{err}，Windows 错误码 {code}{hint}", path.display())
            } else {
                format!(
                    "无法加载 {}：{err}（直接 LoadLibraryExW 却成功了，说明是 libloading 的加载标志问题）",
                    path.display()
                )
            }
        }
    };

    if wide_dir.is_some() {
        SetDllDirectoryW(std::ptr::null());
    }
    Err(outcome)
}

#[cfg(not(windows))]
unsafe fn load_library(path: &std::path::Path) -> std::result::Result<libloading::Library, String> {
    libloading::Library::new(path).map_err(|err| format!("无法加载 {}：{err}", path.display()))
}

fn locate_core() -> Result<PathBuf> {
    if let Some(path) = std::env::var_os("KOISHOT_CORE") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Ok(path);
        }
    }

    let name = core_library_name();
    let mut tried: Vec<String> = Vec::new();

    if let Some(dir) = module_dir() {
        for candidate in [
            dir.join(name),
            dir.join("bin").join(name),
            dir.join("..").join("bin").join(name),
        ] {
            if candidate.is_file() {
                return Ok(candidate);
            }
            tried.push(candidate.display().to_string());
        }
    }

    Err(Error::new(
        Status::GenericFailure,
        format!(
            "KOI_INIT: 找不到 {name}。请先执行 npm run build:native，\
             或用 configureLibrary(path) / 环境变量 KOISHOT_CORE 指定。已尝试：{}",
            if tried.is_empty() {
                "（无法确定 .node 所在目录）".to_string()
            } else {
                tried.join(", ")
            }
        ),
    ))
}

/// 本 .node 所在的目录。
///
/// 不用 `current_exe()`：那返回宿主进程（node / electron）的路径，不是插件的。
/// Windows 上用 GetModuleHandleExW(FROM_ADDRESS) 反查自身模块；其它平台返回 None，
/// 让调用方走显式路径 —— 猜一个错的路径比报错更难查。
#[cfg(windows)]
fn module_dir() -> Option<PathBuf> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleExW(flags: u32, addr: *const u16, module: *mut isize) -> i32;
        fn GetModuleFileNameW(module: isize, buffer: *mut u16, size: u32) -> u32;
    }

    const FROM_ADDRESS: u32 = 0x0000_0004;
    const UNCHANGED_REFCOUNT: u32 = 0x0000_0002;

    let mut handle: isize = 0;
    let address = module_dir as *const () as *const u16;
    unsafe {
        if GetModuleHandleExW(FROM_ADDRESS | UNCHANGED_REFCOUNT, address, &mut handle) == 0 {
            return None;
        }
        let mut buffer = vec![0u16; 32768];
        let length = GetModuleFileNameW(handle, buffer.as_mut_ptr(), buffer.len() as u32);
        if length == 0 {
            return None;
        }
        let path = String::from_utf16_lossy(&buffer[..length as usize]);
        PathBuf::from(path).parent().map(|dir| dir.to_path_buf())
    }
}

#[cfg(not(windows))]
fn module_dir() -> Option<PathBuf> {
    None
}
