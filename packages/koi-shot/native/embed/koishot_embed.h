#ifndef KOISHOT_EMBED_H
#define KOISHOT_EMBED_H

/* koiShot 截屏核心 —— 稳定的 C ABI
 * --------------------------------
 * 这是动态库（koishot_core）唯一对外的头文件，也是 Rust / napi 侧唯一的契约来源。
 * 设计约束（改这里之前必读）：
 *
 *  1. 只出现 C 类型。不出现 std::string / QImage / 引用 / 异常。
 *  2. 每个入参结构体首字段是 `struct_size`，调用方填 sizeof，库按它做向后兼容裁剪。
 *     这样以后加字段不会让旧调用方读到越界内存。
 *  3. 字符串一律 UTF-8（Windows 侧内部 fromUtf8，绝不假设系统 ACP）。
 *  4. 结果内存由库分配、由库释放（koi_result_free）。绝不让调用方 free ——
 *     Windows 上 koishot_core 是 /MD 而 Rust 常是 +crt-static，两个 CRT 不能互 free。
 *  5. 每个导出函数内部 try/catch 兜底，异常绝不穿越 ABI 边界。
 *
 * 生命周期（进程内模式）：
 *
 *     koi_runtime_create  → 只成功一次（QApplication 进程内唯一）
 *     koi_capture_begin   → 每次截屏一个 session；已有活跃 session 时返回 BUSY
 *     koi_capture_take    → 阻塞等结果，成功后拿到 heap 上的 result
 *     koi_result_free     → 释放 result
 *     koi_session_destroy → 释放 session（幂等）
 *     koi_runtime_destroy → 结束 UI 线程（幂等）
 */

#include <stddef.h>
#include <stdint.h>

#if defined(_WIN32)
#  if defined(KOISHOT_EMBED_BUILD)
#    define KOI_API __declspec(dllexport)
#  else
#    define KOI_API __declspec(dllimport)
#  endif
#  define KOI_CALL __cdecl
#else
#  define KOI_API __attribute__((visibility("default")))
#  define KOI_CALL
#endif

#ifdef __cplusplus
extern "C" {
#endif

/* ABI 版本：结构体布局或语义有破坏性变更时 +1。
   调用方在 create 之前用 koi_abi_version() 校验，不匹配就报 UNSUPPORTED，
   不要「试试看能不能跑」。 */
#define KOI_ABI_VERSION 1u

typedef enum koi_status
{
    KOI_OK = 0,
    KOI_E_CANCELLED = 1,   /* 用户 Esc / cancel()：**不是错误**，调用方按正常分支处理 */
    KOI_E_BUSY = 2,        /* 已有活跃会话，或 runtime 已存在 */
    KOI_E_TIMEOUT = 3,     /* 等结果超时，会话仍然有效，可继续 take */
    KOI_E_NO_DISPLAY = 4,  /* 无 GUI 会话 / 抓不到屏幕 */
    KOI_E_PERMISSION = 5,  /* macOS 未授予「屏幕录制」 */
    KOI_E_INIT = 6,        /* QApplication / 平台插件初始化失败 */
    KOI_E_ENCODE = 7,      /* PNG/JPEG 编码失败 */
    KOI_E_IO = 8,          /* 落盘失败（目录只读 / 磁盘满） */
    KOI_E_UNSUPPORTED = 9, /* 平台不支持（Wayland）/ ABI 不匹配 */
    KOI_E_INVALID_ARG = 10,
    KOI_E_INTERNAL = 11
} koi_status;

/* 工具栏动作。与 CaptureOverlayWidget::CaptureAction 的取值刻意对齐（见 embed_session.cpp），
   这样不用写一张易腐的映射表。 */
typedef enum koi_action
{
    KOI_ACT_NONE = 0,
    KOI_ACT_COPY = 1,
    KOI_ACT_SAVE = 2,
    KOI_ACT_STICKY = 3,
    KOI_ACT_OCR = 4,
    KOI_ACT_CANCEL = 5
} koi_action;

typedef enum koi_pixel_format
{
    KOI_PIX_PNG = 0,
    KOI_PIX_JPEG = 1,
    KOI_PIX_BGRA8888 = 2 /* 小端 ARGB32 的真实字节序；直通 nativeImage.createFromBitmap */
} koi_pixel_format;

typedef struct koi_runtime_options
{
    uint32_t struct_size;
    const char *app_name; /* 可空；写进 QCoreApplication::applicationName，影响 QSettings 路径 */
    int32_t inline_mode;  /* 已废弃，必须为 0：runtime 自建 UI 线程并自带事件循环 */
    int32_t reserved0;
} koi_runtime_options;

typedef struct koi_capture_options
{
    uint32_t struct_size;
    int32_t action;           /* koi_action；决定「框选松手即提交」的默认动作 */
    int32_t pixel_format;     /* koi_pixel_format */
    int32_t jpeg_quality;     /* 1..100，仅 JPEG；0 表示用默认 90 */
    int32_t keep_clipboard;   /* 1 = 「复制」动作仍写系统剪贴板（默认）；0 = 只回传数据 */
    int32_t restore_focus;    /* 1 = 结束后把焦点还给截屏前的窗口（Windows 实现） */
    int32_t reserved0;
    const char *save_dir;     /* UTF-8，可空。非空时 SAVE 动作会写盘并把路径放进 result */
    const char *locale;       /* BCP-47，可空；空则跟随系统 */
} koi_capture_options;

typedef struct koi_runtime koi_runtime;
typedef struct koi_session koi_session;

typedef struct koi_capture_result
{
    uint32_t struct_size;
    int32_t status;        /* koi_status；CANCELLED 也在这里，调用方视为正常分支 */
    int32_t action;        /* 用户最终点了哪个按钮 */
    int32_t pixel_format;  /* 实际返回的格式（JPEG 请求失败时会回落成 PNG） */
    int32_t width;
    int32_t height;
    int32_t stride;        /* 仅 BGRA8888 有意义：一行字节数 */
    double scale_factor;   /* 选区所在屏 DPR：1.0 / 1.25 / 2.0 … */
    int32_t rect[4];       /* 选区，物理像素全局坐标 x,y,w,h */
    const uint8_t *data;   /* 库持有；koi_result_free 之后失效 */
    size_t data_len;
    const char *file_path;   /* UTF-8，可空 */
    const char *error_message; /* UTF-8，可空 */
} koi_capture_result;

/* —— 运行时 —— */
KOI_API uint32_t KOI_CALL koi_abi_version(void);

KOI_API koi_status KOI_CALL koi_runtime_create(const koi_runtime_options *options,
                                               koi_runtime **out_runtime);

/* force=1 表示「等不到就放弃」：UI 线程卡在模态循环里时只记日志并 detach，
   由进程退出回收。force=0 最多等 3 秒。 */
KOI_API void KOI_CALL koi_runtime_destroy(koi_runtime *runtime, int32_t force);

/* —— 截屏会话 —— */
KOI_API koi_status KOI_CALL koi_capture_begin(koi_runtime *runtime,
                                              const koi_capture_options *options,
                                              koi_session **out_session);

/* 阻塞等结果。timeout_ms < 0 表示永久等待。
   返回 KOI_OK 时 *out_result 非空，调用方必须 koi_result_free；
   返回 KOI_E_TIMEOUT 时会话仍有效，可再次 take。 */
KOI_API koi_status KOI_CALL koi_capture_take(koi_session *session,
                                             koi_capture_result **out_result,
                                             int32_t timeout_ms);

/* 等价于用户按 Esc：收起浮层、按取消收尾。任意线程可调用；非活跃状态下无副作用。 */
KOI_API void KOI_CALL koi_capture_cancel(koi_session *session);

KOI_API void KOI_CALL koi_result_free(koi_capture_result *result);

KOI_API void KOI_CALL koi_session_destroy(koi_session *session);

#ifdef __cplusplus
}
#endif

#endif /* KOISHOT_EMBED_H */
