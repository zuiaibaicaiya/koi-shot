#include "embed/embed_session.h"

#include <chrono>
#include <utility>

#include <QClipboard>
#include <QCursor>
#include <QDir>
#include <QEvent>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QMetaObject>
#include <QScreen>

#include "embed/embed_host.h"
#include "embed/embed_log.h"
#include "embed/embed_platform.h"
#include "widgets/capture_overlay_widget.h"

namespace koishot {
namespace embed {
namespace {

const char *actionName(int action)
{
    switch (action) {
    case KOI_ACT_COPY:
        return "copy";
    case KOI_ACT_SAVE:
        return "save";
    case KOI_ACT_CANCEL:
        return "cancel";
    case KOI_ACT_STICKY:
        return "sticky";
    case KOI_ACT_OCR:
        return "ocr";
    default:
        return "none";
    }
}

} // namespace

Session::Session(OverlayHost &host, const CaptureOptions &options, QObject *parent)
    : QObject(parent)
    , m_host(host)
    , m_options(options)
{
}

Session::~Session()
{
    if (auto *overlay = m_host.overlay()) {
        overlay->removeEventFilter(this);
    }
}

int Session::open(std::string *err)
{
    if (m_opened) {
        if (err) {
            *err = "会话已经启动过";
        }
        return KOI_E_BUSY;
    }
    auto *overlay = m_host.overlay();
    if (!overlay) {
        if (err) {
            *err = "截屏浮层尚未创建";
        }
        return KOI_E_INIT;
    }

    /* 权限检查放在 show 之前：macOS 上没授权时浮层照样能弹出来，只是底下全黑 ——
       用户会以为工具坏了。这里先问一次，未授权就顺手弹系统对话框（首次会弹）。 */
    if (!platform::hasScreenCaptureAccess()) {
        platform::requestScreenCaptureAccess();
        if (err) {
            *err = "macOS 未授予「屏幕录制」权限：系统设置 → 隐私与安全性 → 屏幕录制";
        }
        return KOI_E_PERMISSION;
    }

    char reason[256] = {0};
    const int supported = platform::probeCaptureSupport(reason, sizeof(reason));
    if (supported != KOI_OK) {
        if (err) {
            *err = reason[0] ? reason : "当前环境不支持截屏";
        }
        return supported;
    }

    /* 落点目录：优先用调用方给的（helper 会传进程级临时目录）。
       没给就退到系统临时目录 —— 绝不能让它空着，空值会让浮层回落到
       QDir::homePath()，把截图写进用户主目录。 */
    m_saveDir = QString::fromStdString(m_options.saveDir);
    if (m_saveDir.isEmpty()) {
        m_saveDir = QDir::tempPath() + QStringLiteral("/koi-shot");
    }
    if (!QDir().mkpath(m_saveDir)) {
        if (err) {
            *err = "无法创建结果目录：" + m_saveDir.toStdString();
        }
        return KOI_E_IO;
    }
    m_host.setSaveDirectory(m_saveDir.toStdString());

    /* 记现场：隐藏时靠这两个差分判断用户到底按了哪个按钮。 */
    m_beforeFiles.clear();
    for (const QString &name : snapshotPngFiles()) {
        m_beforeFiles.insert(name);
    }
    m_clipboardKeyBefore = QGuiApplication::clipboard()->image().cacheKey();

    if (m_options.restoreFocus) {
        m_previousForeground = platform::captureForegroundWindow();
    }

    /* 只观察 Show/Hide，不改浮层任何行为。 */
    overlay->installEventFilter(this);

    /* "save"/"copy" 是浮层自己的 mode 字符串（见 setDefaultAction），决定
       「框选松手即提交」的默认动作；单点选区时走的也是它。 */
    const QString mode = (m_options.action == KOI_ACT_SAVE) ? QStringLiteral("save")
                                                            : QStringLiteral("copy");
    KOI_INFO("开始截屏：默认动作=%s 格式=%d 落点=%s", actionName(m_options.action),
             m_options.pixelFormat, m_saveDir.toStdString().c_str());
    overlay->showAndActivate(mode);
    m_opened = true;
    return KOI_OK;
}

int Session::take(SessionResult *out, int timeoutMs)
{
    if (!out) {
        return KOI_E_INVALID_ARG;
    }

    std::unique_lock<std::mutex> lock(m_mu);
    if (!m_done) {
        if (timeoutMs < 0) {
            m_cv.wait(lock, [this]() { return m_done; });
        } else if (!m_cv.wait_for(lock, std::chrono::milliseconds(timeoutMs),
                                  [this]() { return m_done; })) {
            return KOI_E_TIMEOUT;
        }
    }
    if (m_taken) {
        return KOI_E_INVALID_ARG;
    }
    m_taken = true;
    *out = std::move(m_result);
    return KOI_OK;
}

void Session::cancel()
{
    if (isClosed()) {
        return;
    }
    /* 投递回 UI 线程：cancel() 可能来自 Rust 的任意线程，直接碰 QWidget 是 UB。
       用 this 作 context，Session 的线程亲和就是 UI 线程。

       注意**不要**在这里 removeEventFilter：close() 触发的 Hide 事件正是
       「按取消收尾」的入口，摘掉过滤器会让会话永远等不到终态。 */
    QMetaObject::invokeMethod(
        this,
        [this]() {
            if (isClosed()) {
                return;
            }
            auto *overlay = m_host.overlay();
            if (!overlay || !overlay->isVisible()) {
                finalizeCancelled();
                return;
            }
            overlay->close();
        },
        Qt::QueuedConnection);
}

bool Session::isClosed() const
{
    std::lock_guard<std::mutex> lock(m_mu);
    return m_done;
}

bool Session::eventFilter(QObject *watched, QEvent *event)
{
    if (watched == m_host.overlay() && event) {
        switch (event->type()) {
        case QEvent::Show:
            m_everShown = true;
            break;
        case QEvent::Hide:
            /* 必须先 Show 过才算「这一轮结束了」：showAndActivate() 里的
               refreshSnapshot() 在上一轮仍可见时会先 hide() 一次再抓屏，
               那次 hide 不是会话结束。 */
            if (m_everShown && !isClosed()) {
                m_everShown = false;
                collectResult();
            }
            break;
        default:
            break;
        }
    }
    /* 一律放行：本过滤器纯观察，不改变浮层的任何行为。 */
    return QObject::eventFilter(watched, event);
}

QStringList Session::snapshotPngFiles() const
{
    QStringList names;
    const QFileInfoList infos =
        QDir(m_saveDir).entryInfoList(QStringList { QStringLiteral("*.png") }, QDir::Files);
    for (const QFileInfo &info : infos) {
        names << info.fileName();
    }
    return names;
}

double Session::guessScaleFactor(const QImage &image) const
{
    /* 剪贴板路径上 KoiShot 会给图设 devicePixelRatio；保存成 PNG 后这个信息丢了。
       后者只能按光标所在屏的 DPR 估 —— 光标此刻停在用户刚点过的工具栏附近，
       与选区在同一块屏上，这是能拿到的最接近的近似。 */
    if (image.devicePixelRatio() > 1.01) {
        return image.devicePixelRatio();
    }
    if (QScreen *screen = QGuiApplication::screenAt(QCursor::pos())) {
        return screen->devicePixelRatio();
    }
    return 1.0;
}

void Session::collectResult()
{
    if (auto *overlay = m_host.overlay()) {
        overlay->removeEventFilter(this);
    }

    SessionResult result;
    std::string error;

    /* ── 1) 目录里多了 PNG ⇒ 用户点了「保存」 ───────────────────────── */
    QString newestFile;
    const QFileInfoList infos = QDir(m_saveDir).entryInfoList(
        QStringList { QStringLiteral("*.png") }, QDir::Files, QDir::Time);
    for (const QFileInfo &info : infos) {
        if (!m_beforeFiles.contains(info.fileName())) {
            newestFile = info.absoluteFilePath();
            break;
        }
    }

    if (!newestFile.isEmpty()) {
        const QImage image(newestFile);
        result.action = KOI_ACT_SAVE;
        result.filePath = newestFile.toStdString();
        result.scaleFactor = guessScaleFactor(image);
        result.width = image.width();
        result.height = image.height();

        if (m_options.pixelFormat == KOI_PIX_PNG) {
            /* 请求的就是 PNG：直接把磁盘上的字节交出去，不再解一遍再编一遍
               （重编码会改变字节，调用方拿到的 filePath 与 data 就对不上了）。 */
            QFile file(newestFile);
            if (file.open(QIODevice::ReadOnly)) {
                const QByteArray bytes = file.readAll();
                result.bytes.assign(reinterpret_cast<const uint8_t *>(bytes.constData()),
                                    reinterpret_cast<const uint8_t *>(bytes.constData())
                                        + bytes.size());
            }
            result.pixelFormat = KOI_PIX_PNG;
            result.stride = 0;
            if (result.bytes.empty()) {
                result.status = KOI_E_IO;
                result.message = "无法读取刚保存的截图：" + result.filePath;
            }
        } else if (!encodeImage(image, m_options.pixelFormat, m_options.jpegQuality, &result,
                                &error)) {
            result.status = KOI_E_ENCODE;
            result.message = error;
        }

        finalize(std::move(result));
        return;
    }

    /* ── 2) 剪贴板换了图 ⇒ 用户点了「复制」 ──────────────────────────── */
    const QImage clipboardImage = QGuiApplication::clipboard()->image();
    if (!clipboardImage.isNull() && clipboardImage.cacheKey() != m_clipboardKeyBefore) {
        result.action = KOI_ACT_COPY;
        result.scaleFactor = guessScaleFactor(clipboardImage);
        if (!encodeImage(clipboardImage, m_options.pixelFormat, m_options.jpegQuality, &result,
                         &error)) {
            result.status = KOI_E_ENCODE;
            result.message = error;
        }
        finalize(std::move(result));
        return;
    }

    /* ── 3) 两者都没变 ⇒ 用户按 Esc / 关闭 ───────────────────────────── */
    finalizeCancelled();
}

void Session::finalize(SessionResult result)
{
    if (m_previousForeground) {
        platform::regainForeground(m_previousForeground);
        m_previousForeground = nullptr;
    }

    bool transitioned = false;
    int status = KOI_OK;
    int action = KOI_ACT_NONE;
    size_t bytes = 0;
    {
        std::lock_guard<std::mutex> lock(m_mu);
        if (!m_done) {
            m_done = true;
            m_result = std::move(result);
            transitioned = true;
            status = m_result.status;
            action = m_result.action;
            bytes = m_result.bytes.size();
        }
    }
    if (!transitioned) {
        return;
    }

    KOI_INFO("会话结束：status=%d action=%s bytes=%zu", status, actionName(action), bytes);
    m_cv.notify_all();
    emit finished();
}

void Session::finalizeCancelled()
{
    SessionResult result;
    result.status = KOI_E_CANCELLED;
    result.action = KOI_ACT_CANCEL;
    finalize(std::move(result));
}

} // namespace embed
} // namespace koishot
