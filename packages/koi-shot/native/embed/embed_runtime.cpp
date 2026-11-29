#include "embed/embed_runtime.h"

#include <chrono>
#include <exception>
#include <memory>

#include <QApplication>
#include <QCoreApplication>
#include <QMetaObject>
#include <QThread>

#include "embed/embed_bootstrap.h"
#include "embed/embed_host.h"
#include "embed/embed_log.h"
#include "embed/embed_platform.h"
#include "embed/embed_session.h"
#include "embed/koishot_embed.h"

namespace koishot {
namespace embed {
namespace {

constexpr int kStartTimeoutMs = 15000;

/* argv 要活到 QApplication 析构之后，所以不能是 threadMain 的栈变量：
   QApplication 会把 argv 存起来（Qt 6 里仍在部分路径上读它）。 */
char g_arg0[] = "koiShotHelper";
char *g_argv[] = {g_arg0, nullptr};

} // namespace

Runtime::Runtime() = default;

Runtime::~Runtime()
{
    stop(false);
}

bool Runtime::start(const RuntimeOptions &options, std::string *err)
{
    if (m_thread.joinable()) {
        if (err) {
            *err = "运行时已经启动";
        }
        return false;
    }

    m_options = options;
    m_thread = std::thread([this]() { threadMain(); });

    std::unique_lock<std::mutex> lock(m_mu);
    if (!m_cv.wait_for(lock, std::chrono::milliseconds(kStartTimeoutMs),
                       [this]() { return m_ready || m_failed; })) {
        if (err) {
            *err = "等待 Qt 初始化超时";
        }
        return false;
    }
    if (m_failed) {
        if (err) {
            *err = m_error.empty() ? "Qt 初始化失败" : m_error;
        }
        return false;
    }
    return true;
}

void Runtime::stop(bool force)
{
    {
        std::lock_guard<std::mutex> lock(m_mu);
        if (m_exited) {
            if (m_thread.joinable()) {
                /* 线程已退出但还没 join：直接回收，不必再投递 quit */
            } else {
                return;
            }
        }
    }

    if (auto *app = m_app.load()) {
        /* 队列投递而不是直接调 quit()：quit 必须在 UI 线程执行。 */
        QMetaObject::invokeMethod(app, [app]() { app->quit(); }, Qt::QueuedConnection);
    }

    const int waitMs = force ? 1000 : 3000;
    {
        std::unique_lock<std::mutex> lock(m_mu);
        if (!m_cv.wait_for(lock, std::chrono::milliseconds(waitMs), [this]() { return m_exited; })) {
            KOI_ERROR("UI 线程未在 %d ms 内退出，放弃等待（进程退出时由 OS 回收）", waitMs);
            lock.unlock();
            if (m_thread.joinable()) {
                /* 不 join：join 会永久阻塞。detach 之后这条线程仍然活着，
                   但它已经不再引用任何由我们释放的对象 —— 会话与宿主都由它自己收尾。 */
                m_thread.detach();
            }
            return;
        }
    }

    if (m_thread.joinable()) {
        m_thread.join();
    }
}

bool Runtime::isRunning() const
{
    std::lock_guard<std::mutex> lock(m_mu);
    return m_ready && !m_exited;
}

void Runtime::publishReady(bool ok, const std::string &error)
{
    {
        std::lock_guard<std::mutex> lock(m_mu);
        m_ready = ok;
        m_failed = !ok;
        m_error = error;
    }
    m_cv.notify_all();
}

void Runtime::threadMain()
{
    QThread::currentThread()->setObjectName(QStringLiteral("koishot-ui"));

    bool built = false;
    std::string error;

    try {
        bootstrap::applyProcessAttributes();
        /* 必须在 QApplication 之前：本库是被 dlopen 进 node.exe 的，Qt 的默认插件
           路径是编译期的，打包后不存在 → QApplication 构造失败 → 进程 abort。 */
        platform::prepareQtRuntime();

        int argc = 1;
        QApplication app(argc, g_argv);
        bootstrap::configureApplication(app);
        if (!m_options.appName.empty()) {
            /* 调用方指定了应用名：它决定 QSettings 的落点（~/.config/<name>）。
               不指定时沿用 koiShot，与桌面版共用同一份标注默认值。 */
            QCoreApplication::setApplicationName(QString::fromStdString(m_options.appName));
        }
        m_app.store(&app);

        auto host = std::make_unique<OverlayHost>();
        /* 常驻进程值得预热：把首帧代价挪到启动空闲期。 */
        if (!host->build(&error, /*prewarm=*/true)) {
            throw std::runtime_error(error.empty() ? "构建截屏对象失败" : error);
        }

        m_host = host.release();
        built = true;
        publishReady(true, std::string());
        KOI_INFO("inproc 运行时就绪");

        app.exec();

        /* 顺序：先撤对象图，再让 QApplication 随作用域析构。
           m_host 必须在 exec 返回之后、QApplication 之前删掉，
           否则 ~QApplication 会先跑，浮层的 ~QWidget 会碰已经销毁的 QGuiApplication。 */
        delete m_host;
        m_host = nullptr;
        m_app.store(nullptr);
    } catch (const std::exception &ex) {
        error = ex.what();
        KOI_ERROR("inproc 运行时异常：%s", ex.what());
    } catch (...) {
        error = "未知异常";
        KOI_ERROR("inproc 运行时发生未知异常");
    }

    if (!built) {
        publishReady(false, error);
    }

    {
        std::lock_guard<std::mutex> lock(m_mu);
        m_exited = true;
    }
    m_cv.notify_all();
}

bool Runtime::runOnUiThread(const std::function<void()> &fn, std::string *err)
{
    auto *app = m_app.load();
    if (!app) {
        if (err) {
            *err = "运行时未启动";
        }
        return false;
    }

    if (QThread::currentThread() == app->thread()) {
        fn();
        return true;
    }

    /* BlockingQueuedConnection 自带「等对端执行完」的语义，省掉自己写信号量。
       它没有超时 —— 有意为之，理由见头文件。 */
    if (!QMetaObject::invokeMethod(app, fn, Qt::BlockingQueuedConnection)) {
        if (err) {
            *err = "无法投递任务到 UI 线程";
        }
        return false;
    }
    return true;
}

int Runtime::beginSession(const CaptureOptions &options, Session **out, std::string *err)
{
    if (!out) {
        return KOI_E_INVALID_ARG;
    }
    *out = nullptr;

    int status = KOI_E_INIT;
    std::string message;
    const bool posted = runOnUiThread(
        [this, &options, &status, &message, out]() {
            if (!m_host) {
                status = KOI_E_INIT;
                message = "截屏浮层尚未就绪";
                return;
            }
            auto *session = new Session(*m_host, options);
            status = session->open(&message);
            if (status != KOI_OK) {
                delete session;
                return;
            }
            *out = session;
        },
        &message);

    if (!posted) {
        if (err) {
            *err = message;
        }
        return KOI_E_INIT;
    }
    if (status != KOI_OK && err) {
        *err = message.empty() ? "启动截屏失败" : message;
    }
    return status;
}

} // namespace embed
} // namespace koishot
