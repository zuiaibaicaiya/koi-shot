#ifndef KOISHOT_EMBED_RUNTIME_H
#define KOISHOT_EMBED_RUNTIME_H

/* 进程内模式（inproc）的 UI 线程宿主。
 * -----------------------------------
 * QApplication 与它创建的所有 QWidget 必须在同一个线程里生、同一个线程里死。
 * 宿主是 Node/Electron，JS 线程不能拿来做这件事（Electron 的主线程是 Chromium 的），
 * 所以这里自建一条线程跑 Qt 事件循环。
 *
 * 平台限制（务必如实告知调用方）：
 *   - Windows / Linux：可行。Qt 文档把 QWidget 限定在「主线程」，指的是「QApplication
 *     所在线程」这一语义；在自建线程里建 QApplication 属于非官方承诺的用法，因此
 *     inproc 只作为可选加速路径，默认走独立 helper 进程（见 SPEC §2.1）。
 *   - macOS：**不可行**。NSApplication 的 run loop 必须在进程主线程，而主线程是
 *     Chromium 的。inproc 在 macOS 上永远返回 KOI_E_UNSUPPORTED。
 *
 * 与 JS 线程的唯一交互是 beginSession / stop，两者都通过 Qt 的阻塞/队列投递完成，
 * m_host 只在 UI 线程内被触碰。 */

#include <atomic>
#include <condition_variable>
#include <functional>
#include <mutex>
#include <string>
#include <thread>

#include "embed/embed_options.h"

class QCoreApplication;

namespace koishot {
namespace embed {

class OverlayHost;
class Session;

class Runtime
{
public:
    Runtime();
    ~Runtime();

    Runtime(const Runtime &) = delete;
    Runtime &operator=(const Runtime &) = delete;

    /* 起 UI 线程并建好对象图，阻塞到就绪（上限 15s）。 */
    bool start(const RuntimeOptions &options, std::string *err);

    /* 结束 UI 线程。幂等。force=true 时把等待上限缩到 1s，超时就 detach。 */
    void stop(bool force);

    bool isRunning() const;

    /* 在 UI 线程创建并唤起一个会话。返回 koi_status；成功时 *out 由调用方接管。 */
    int beginSession(const CaptureOptions &options, Session **out, std::string *err);

    /* 在 UI 线程执行一个任务（阻塞）。UI 线程若已卡死，这里也会卡住 ——
       这是刻意选择的：Qt 的 UI 线程一旦不响应，进程已经没有可恢复的状态，
       与其返回一个「假的成功」让调用方继续往下走，不如让它停在这里。 */
    bool runOnUiThread(const std::function<void()> &fn, std::string *err);

private:
    void threadMain();
    void publishReady(bool ok, const std::string &error);

    std::thread m_thread;
    RuntimeOptions m_options;
    mutable std::mutex m_mu;
    std::condition_variable m_cv;
    bool m_ready = false;
    bool m_failed = false;
    bool m_exited = false;
    std::string m_error;

    /* 只在 UI 线程读写；跨线程访问一律经 runOnUiThread。 */
    OverlayHost *m_host = nullptr;

    std::atomic<QCoreApplication *> m_app { nullptr };
};

} // namespace embed
} // namespace koishot

#endif // KOISHOT_EMBED_RUNTIME_H
