/* C ABI 的实现层：只做「校验 + 转调 + 内存所有权」，不写业务。
 * ------------------------------------------------------------
 * 这里是异常与 C 的隔离墙：所有导出函数都包在 try/catch 里，
 * 任何 std::exception / Qt 抛出的异常都在此终止，绝不允许穿越到 Rust 或 JS。
 *
 * 结果内存的所有权：koi_capture_take 返回的是一个 ResultHolder，它的首成员就是
 * 对外的 koi_capture_result，所以 koi_result_free 可以直接把指针还原成 holder 再 delete。
 * 这样「谁分配谁释放」不依赖调用方的 CRT（Windows 上 core 是 /MD、Rust 常是 +crt-static）。 */

#include "embed/koishot_embed.h"

#include <atomic>
#include <cstring>
#include <mutex>
#include <new>
#include <string>

#include <QMetaObject>

#include "embed/embed_log.h"
#include "embed/embed_options.h"
#include "embed/embed_runtime.h"
#include "embed/embed_session.h"

struct koi_runtime
{
    koishot::embed::Runtime *impl = nullptr;
};

struct koi_session
{
    koishot::embed::Session *impl = nullptr;
    koi_runtime *runtime = nullptr;
};

namespace {

struct ResultHolder
{
    /* 必须首成员：koi_result_free 靠它把 koi_capture_result* 还原成 holder。 */
    koi_capture_result pub;
    koishot::embed::SessionResult data;
};

std::mutex g_runtimeMutex;
koi_runtime *g_runtime = nullptr;
std::atomic<int> g_activeSessions { 0 };
thread_local std::string g_lastError;

void setLastError(const std::string &message)
{
    g_lastError = message;
    KOI_ERROR("%s", message.c_str());
}

koi_status statusOf(int value)
{
    return static_cast<koi_status>(value);
}

} // namespace

extern "C" {

uint32_t KOI_CALL koi_abi_version(void)
{
    return KOI_ABI_VERSION;
}

KOI_API const char *KOI_CALL koi_last_error(void)
{
    return g_lastError.c_str();
}

koi_status KOI_CALL koi_runtime_create(const koi_runtime_options *options, koi_runtime **out_runtime)
{
    if (!out_runtime) {
        return KOI_E_INVALID_ARG;
    }
    *out_runtime = nullptr;

    try {
        koishot::embed::RuntimeOptions parsed;
        std::string error;
        if (!koishot::embed::parseRuntimeOptions(options, &parsed, &error)) {
            setLastError(error);
            return KOI_E_INVALID_ARG;
        }
        if (parsed.inlineMode) {
            /* 本库只提供「自建 UI 线程」的进程内模式：koi_runtime_create 会起一条线程
               跑 QApplication，并在就绪后才返回。inline（在调用线程跑事件循环）需要
               调用方自己驱动 exec()，与「创建即返回」的 API 形态冲突，已移除。 */
            setLastError("inline_mode 已废弃：请用默认的进程内模式（runtime 自带 UI 线程）");
            return KOI_E_UNSUPPORTED;
        }

        std::lock_guard<std::mutex> lock(g_runtimeMutex);
        if (g_runtime) {
            setLastError("运行时已存在：QApplication 进程内只能有一个");
            return KOI_E_BUSY;
        }

        auto *runtime = new koi_runtime();
        runtime->impl = new koishot::embed::Runtime();
        if (!runtime->impl->start(parsed, &error)) {
            delete runtime->impl;
            delete runtime;
            setLastError(error.empty() ? "Qt 运行时初始化失败" : error);
            return KOI_E_INIT;
        }

        g_runtime = runtime;
        *out_runtime = runtime;
        return KOI_OK;
    } catch (const std::exception &ex) {
        setLastError(std::string("koi_runtime_create 异常：") + ex.what());
        return KOI_E_INTERNAL;
    } catch (...) {
        setLastError("koi_runtime_create 未知异常");
        return KOI_E_INTERNAL;
    }
}

void KOI_CALL koi_runtime_destroy(koi_runtime *runtime, int32_t force)
{
    if (!runtime) {
        return;
    }
    try {
        {
            std::lock_guard<std::mutex> lock(g_runtimeMutex);
            if (g_runtime == runtime) {
                g_runtime = nullptr;
            }
        }
        if (runtime->impl) {
            runtime->impl->stop(force != 0);
            delete runtime->impl;
            runtime->impl = nullptr;
        }
    } catch (...) {
        /* 析构路径不允许抛：吞掉并继续释放外壳 */
    }
    delete runtime;
}

koi_status KOI_CALL koi_capture_begin(koi_runtime *runtime, const koi_capture_options *options,
                                      koi_session **out_session)
{
    if (!out_session) {
        return KOI_E_INVALID_ARG;
    }
    *out_session = nullptr;
    if (!runtime || !runtime->impl) {
        setLastError("运行时未创建");
        return KOI_E_INVALID_ARG;
    }

    try {
        koishot::embed::CaptureOptions parsed;
        std::string error;
        if (!koishot::embed::parseCaptureOptions(options, &parsed, &error)) {
            setLastError(error);
            return KOI_E_INVALID_ARG;
        }

        /* 不做队列：两个浮层叠在一起是纯粹的 bug，调用方应该自己串行。
           这里用计数而不是「查有没有 session」，是因为 session 的销毁时机由调用方决定，
           计数能保证「已经开始但还没来得及 take」的会话也算占用。 */
        if (g_activeSessions.load() > 0) {
            setLastError("已有活跃的截屏会话，请先 take/destroy 再开始下一次");
            return KOI_E_BUSY;
        }

        auto *session = new koi_session();
        session->runtime = runtime;
        const int status = runtime->impl->beginSession(parsed, &session->impl, &error);
        if (status != KOI_OK) {
            delete session;
            setLastError(error);
            return statusOf(status);
        }

        g_activeSessions.fetch_add(1);
        *out_session = session;
        return KOI_OK;
    } catch (const std::exception &ex) {
        setLastError(std::string("koi_capture_begin 异常：") + ex.what());
        return KOI_E_INTERNAL;
    } catch (...) {
        setLastError("koi_capture_begin 未知异常");
        return KOI_E_INTERNAL;
    }
}

koi_status KOI_CALL koi_capture_take(koi_session *session, koi_capture_result **out_result,
                                     int32_t timeout_ms)
{
    if (!session || !session->impl || !out_result) {
        return KOI_E_INVALID_ARG;
    }
    *out_result = nullptr;

    try {
        koishot::embed::SessionResult data;
        const int status = session->impl->take(&data, timeout_ms);
        if (status != KOI_OK) {
            return statusOf(status);
        }

        auto *holder = new ResultHolder();
        holder->data = std::move(data);

        koi_capture_result &pub = holder->pub;
        std::memset(&pub, 0, sizeof(pub));
        pub.struct_size = sizeof(koi_capture_result);
        pub.status = holder->data.status;
        pub.action = holder->data.action;
        pub.pixel_format = holder->data.pixelFormat;
        pub.width = holder->data.width;
        pub.height = holder->data.height;
        pub.stride = holder->data.stride;
        pub.scale_factor = holder->data.scaleFactor;
        pub.rect[0] = holder->data.rect.x();
        pub.rect[1] = holder->data.rect.y();
        pub.rect[2] = holder->data.rect.width();
        pub.rect[3] = holder->data.rect.height();
        pub.data = holder->data.bytes.empty() ? nullptr : holder->data.bytes.data();
        pub.data_len = holder->data.bytes.size();
        pub.file_path = holder->data.filePath.empty() ? nullptr : holder->data.filePath.c_str();
        pub.error_message = holder->data.message.empty() ? nullptr : holder->data.message.c_str();

        *out_result = &pub;
        return KOI_OK;
    } catch (const std::exception &ex) {
        setLastError(std::string("koi_capture_take 异常：") + ex.what());
        return KOI_E_INTERNAL;
    } catch (...) {
        setLastError("koi_capture_take 未知异常");
        return KOI_E_INTERNAL;
    }
}

void KOI_CALL koi_capture_cancel(koi_session *session)
{
    if (!session || !session->impl) {
        return;
    }
    try {
        session->impl->cancel();
    } catch (...) {
    }
}

void KOI_CALL koi_result_free(koi_capture_result *result)
{
    if (!result) {
        return;
    }
    /* pub 是 ResultHolder 的首成员，两者地址相同（标准布局保证），直接还原后析构。 */
    delete reinterpret_cast<ResultHolder *>(result);
}

void KOI_CALL koi_session_destroy(koi_session *session)
{
    if (!session) {
        return;
    }
    try {
        if (session->impl) {
            /* 未取结果就销毁会让 sink 悬在浮层上：先取消、排空，再交给 UI 线程 deleteLater。
               Session 是 QObject，跨线程 delete 是 UB，必须回到它的线程。 */
            if (!session->impl->isClosed()) {
                session->impl->cancel();
                koishot::embed::SessionResult drained;
                session->impl->take(&drained, 3000);
            }
            if (session->runtime && session->runtime->impl
                && session->runtime->impl->isRunning()) {
                koishot::embed::Session *impl = session->impl;
                QMetaObject::invokeMethod(impl, [impl]() { impl->deleteLater(); },
                                          Qt::QueuedConnection);
            }
            session->impl = nullptr;
        }
        g_activeSessions.fetch_sub(1);
        if (g_activeSessions.load() < 0) {
            g_activeSessions.store(0);
        }
    } catch (...) {
    }
    delete session;
}

} // extern "C"
