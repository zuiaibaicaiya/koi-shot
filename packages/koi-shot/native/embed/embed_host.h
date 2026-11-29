#ifndef KOISHOT_EMBED_HOST_H
#define KOISHOT_EMBED_HOST_H

/* embed 侧的「对象图」：把截屏所需的最小一组对象装起来。
 * ------------------------------------------------------
 * **本层不修改 KoiShot 的源码**，只用它的公开 API 组装 —— 因此这里刻意不用
 * KoiShotWidgetRuntime（它会连带构造托盘图标、设置对话框、结果窗、长截图控制器；
 * helper 只截一张图就退出，拉起托盘图标在任务栏闪一下既突兀又无意义）。
 *
 * 也不用 KoiShotServices：它构造即拉起 ONNX / 网络 / 全局热键 / 更新检查。
 * 这里只建 CaptureOverlayWidget 真正需要的那几个依赖，其余形参传 nullptr ——
 * 浮层内部对每个可选 ViewModel 都做了空判定。
 *
 * StorageViewModel 是必须传的：浮层「保存」时的落点来自
 * m_storageViewModel->savePath()，为空才会回落到用户主目录。embed 需要把结果
 * 收进一个受控目录，所以这里持有它并把 savePath 指向调用方给的临时目录。
 *
 * 线程要求：build()/teardown() 必须在创建 QApplication 的那个线程上调用。 */

#include <memory>
#include <string>

class AppSettings;
class CaptureOverlayWidget;
class DesktopSnapshot;
class ScreenshotViewModel;
class StorageViewModel;
class StickyImageStore;

namespace koishot {
namespace embed {

class OverlayHost
{
public:
    OverlayHost();
    /* 析构顺序敏感（overlay → storage → viewModel → store → snapshot），实现放在 .cpp */
    ~OverlayHost();

    OverlayHost(const OverlayHost &) = delete;
    OverlayHost &operator=(const OverlayHost &) = delete;

    /* 建对象图。prewarm=true 时先离屏走一遍首帧（常驻进程值得，一次性 helper 不值得）。 */
    bool build(std::string *err, bool prewarm);

    /* 归还全部对象。幂等，可在 exec() 返回后安全调用。 */
    void teardown();

    CaptureOverlayWidget *overlay() const { return m_overlay.get(); }
    ScreenshotViewModel *viewModel() const { return m_viewModel.get(); }

    /* 把「保存」的落点指到 dir（同时关掉「保存后打开目录」）。
       必须非空：为空会让浮层回落到 QDir::homePath()，把文件写进用户主目录。 */
    void setSaveDirectory(const std::string &dir);

private:
    std::unique_ptr<AppSettings> m_settings;
    std::unique_ptr<DesktopSnapshot> m_snapshot;
    std::unique_ptr<StickyImageStore> m_store;
    std::unique_ptr<ScreenshotViewModel> m_viewModel;
    std::unique_ptr<StorageViewModel> m_storage;
    std::unique_ptr<CaptureOverlayWidget> m_overlay;
};

} // namespace embed
} // namespace koishot

#endif // KOISHOT_EMBED_HOST_H
