#ifndef KOISHOT_EMBED_SESSION_H
#define KOISHOT_EMBED_SESSION_H

/* 一次截屏会话。
 * ------------
 * 一个 Session 对应「唤起浮层 → 用户框选标注 → 点保存/复制/按 Esc」这一整轮。
 *
 * ## 为什么不给浮层加回调（也不改 KoiShot 一行代码）
 *
 * CaptureOverlayWidget 的 performAction()/finishCapture() 都是 private，且非 virtual，
 * 无法从外部覆写。要在**不改源码**的前提下拿到结果，只能观察它已有的两个副作用：
 *
 *   保存  → 把 PNG 写进 m_storageViewModel->savePath() 指向的目录
 *   复制  → 把 QImage 交给系统剪贴板
 *   收尾  → hide()（唯一必经的、可观察的状态变化）
 *
 * 于是：先把 savePath 指到一个受控临时目录，记住会话开始前目录里的文件集合与
 * 剪贴板的 cacheKey；在浮层隐藏时做一次差分 ——
 *   目录里多了 PNG            → SAVE
 *   剪贴板换了图（且没新文件）→ COPY
 *   两者都没有                → 用户取消
 *
 * 代价（必须在文档里写清，别让调用方以为是 bug）：
 *   - 拿不到选区的全局坐标：selectionInGlobal() 是 private，结果里 rect 恒为 0。
 *   - scaleFactor 只能猜：剪贴板里的图带 DPR（KoiShot 在复制路径上设了），
 *     保存下来的 PNG 不带，只能按光标所在屏的 DPR 估。
 *   - raw 格式要重新解码一遍，比「直接拿 QImage」多一次编码。
 * 换来的是一份**零侵入**的接入：KoiShot 的源码与提交历史一个字都不动。
 *
 * ## 线程模型
 *   - 除 take()/cancel() 之外的方法都只能在 QApplication 所在线程调用；
 *   - take() 在调用线程上阻塞等待（Rust 的泵线程就是这么用的）；
 *   - cancel() 任意线程可调，内部投递回 UI 线程。
 *
 * ## 终态
 * 只有 m_done = true 一个终态，只在 finalize() 里置位且只置一次，
 * 谁先到谁赢（用户点保存后浮层 hide、与外部 cancel 撞上时以先到者为准）。 */

#include <condition_variable>
#include <mutex>
#include <string>

#include <QObject>
#include <QSet>
#include <QString>
#include <QStringList>

#include "embed/embed_options.h"
#include "embed/embed_result.h"

namespace koishot {
namespace embed {

class OverlayHost;

class Session : public QObject
{
    Q_OBJECT

public:
    Session(OverlayHost &host, const CaptureOptions &options, QObject *parent = nullptr);
    ~Session() override;

    /* 在 UI 线程唤起浮层。失败时返回非 KOI_OK，且会话不会被激活。 */
    int open(std::string *err);

    /* 阻塞等结果。timeoutMs < 0 表示永久等待。
       KOI_OK 时 out 被填充；KOI_E_TIMEOUT 时会话仍有效（可再次 take）。 */
    int take(SessionResult *out, int timeoutMs);

    /* 等价于用户按 Esc。非活跃状态下无副作用。 */
    void cancel();

    bool isClosed() const;

signals:
    /* 会话进入终态（成功或取消），只在 UI 线程发出一次。 */
    void finished();

protected:
    /* 挂在浮层上：只认 Show / Hide 两个事件，其余原样放行。 */
    bool eventFilter(QObject *watched, QEvent *event) override;

private:
    void collectResult();
    void finalize(SessionResult result);
    void finalizeCancelled();
    QStringList snapshotPngFiles() const;
    double guessScaleFactor(const QImage &image) const;

    OverlayHost &m_host;
    CaptureOptions m_options;

    mutable std::mutex m_mu;
    std::condition_variable m_cv;
    bool m_done = false;
    bool m_taken = false;
    bool m_opened = false;
    SessionResult m_result;

    /* 会话开始前的现场，用于差分。只在 UI 线程读写。 */
    QString m_saveDir;
    QSet<QString> m_beforeFiles;
    qint64 m_clipboardKeyBefore = 0;
    bool m_everShown = false;

    /* 截屏前的前台窗口（restoreFocus 用）。裸句柄，不拥有任何资源。 */
    void *m_previousForeground = nullptr;
};

} // namespace embed
} // namespace koishot

#endif // KOISHOT_EMBED_SESSION_H
