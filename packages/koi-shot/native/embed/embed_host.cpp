#include "embed/embed_host.h"

#include <QUrl>

#include "embed/embed_log.h"
#include "model/app_settings.h"
#include "model/desktop_snapshot.h"
#include "sticky_image_store.h"
#include "viewmodel/screenshot_view_model.h"
#include "viewmodel/storage_view_model.h"
#include "widgets/capture_overlay_widget.h"

namespace koishot {
namespace embed {

OverlayHost::OverlayHost() = default;

OverlayHost::~OverlayHost()
{
    teardown();
}

bool OverlayHost::build(std::string *err, bool prewarm)
{
    if (m_overlay) {
        return true;
    }

    /* AppSettings 会被 StorageViewModel 写（setSavePath）。helper 进程的
       applicationName 与桌面版不同，所以这些写入落在独立的 QSettings 节点里，
       不会改到用户的桌面版配置（见 embed_bootstrap.cpp）。 */
    m_settings = std::make_unique<AppSettings>();
    m_snapshot = std::make_unique<DesktopSnapshot>();
    m_store = std::make_unique<StickyImageStore>();
    m_viewModel = std::make_unique<ScreenshotViewModel>(*m_snapshot, *m_store);
    m_storage = std::make_unique<StorageViewModel>(*m_settings);

    /* 后 8 个形参分别是 贴图 / 存储 / OCR / 表格 / GIF / 窗口桥 / 录屏 / 连拍。
       P0 只做「复制 + 保存」，除存储外全部留空：浮层对每个都做了空判定，
       对应的工具栏按钮点了会走 performAction 的 break 分支然后收尾。 */
    m_overlay = std::make_unique<CaptureOverlayWidget>(m_viewModel.get(),
                                                      nullptr, // StickyViewModel
                                                      m_storage.get(),
                                                      nullptr, // OcrViewModel
                                                      nullptr, // TableViewModel
                                                      nullptr, // GifRecordViewModel
                                                      nullptr, // WidgetWindowBridge
                                                      nullptr, // ScreenRecordViewModel
                                                      nullptr, // RapidShotViewModel
                                                      nullptr);

    if (!m_overlay) {
        if (err) {
            *err = "创建截屏浮层失败";
        }
        return false;
    }

    if (prewarm) {
        /* 常驻进程（inproc）值得：把原生窗口创建 / QSS polish / 字体栅格化搬到空闲期，
           用户按热键时才只付「抓屏 + 贴快照」的代价。 */
        m_overlay->prewarm();
    }

    KOI_INFO("对象图已建成（prewarm=%d）", prewarm ? 1 : 0);
    return true;
}

void OverlayHost::setSaveDirectory(const std::string &dir)
{
    if (!m_storage || dir.empty()) {
        return;
    }
    m_storage->setSavePath(QUrl::fromLocalFile(QString::fromStdString(dir)));
    /* 保存后自动打开资源管理器：桌面版默认关，embed 更要关 ——
       被 Node 唤起时弹出文件夹会抢焦点，且调用方看不到那个窗口。 */
    m_storage->setOpenSaveFolderAfterSave(false);
}

void OverlayHost::teardown()
{
    /* 顺序不能换：viewModel 引用 snapshot，storage 引用 settings。 */
    m_overlay.reset();
    m_storage.reset();
    m_viewModel.reset();
    m_store.reset();
    m_snapshot.reset();
    m_settings.reset();
}

} // namespace embed
} // namespace koishot
