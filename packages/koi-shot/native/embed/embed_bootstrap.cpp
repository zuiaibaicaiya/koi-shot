#include "embed/embed_bootstrap.h"

#include <cstdint>

#include <QApplication>
#include <QGuiApplication>
#include <QIcon>

#include "embed/embed_log.h"
#include "version.h"
#include "widgets/koishot_macos_overlay.h"

#ifdef Q_OS_WIN
#  define WIN32_LEAN_AND_MEAN
#  include <windows.h>
#endif

namespace koishot {
namespace embed {
namespace bootstrap {

void applyProcessAttributes()
{
#ifdef Q_OS_WIN
    /* 必须在 QApplication 之前：宿主是 Node 时进程没有 DPI manifest，默认 DPI-unaware，
       系统会把坐标虚拟化 —— 浮层铺不满虚拟桌面、选区整体偏移、4K@200% 上只截到半屏。
       Electron 可能已经设成 PerMonitorV2，此时这次调用返回 FALSE，忽略即可。
       动态取符号而不是直接调用：避免不同 SDK/WINVER 下头文件可见性差异。 */
    using SetDpiContextFn = BOOL(WINAPI *)(void *);
    static const auto setContext = reinterpret_cast<SetDpiContextFn>(
        ::GetProcAddress(::GetModuleHandleW(L"user32.dll"), "SetProcessDpiAwarenessContext"));
    if (setContext) {
        constexpr std::intptr_t kPerMonitorAwareV2 = -4;
        setContext(reinterpret_cast<void *>(kPerMonitorAwareV2));
    }
#endif

    /* 缩放舍入策略必须在 QApplication 构造前定：默认的 Round 会在 125%/150% 这类
       分数缩放下把窗口尺寸圆整到整数，浮层铺不满虚拟桌面，边缘留一条没被遮罩的缝。
       PassThrough 保留小数，配合 selectionInGlobal() 的「物理/逻辑」换算才严格互逆。 */
    QGuiApplication::setHighDpiScaleFactorRoundingPolicy(
        Qt::HighDpiScaleFactorRoundingPolicy::PassThrough);
}

void configureApplication(QApplication &app)
{
    /* 这几行是 KoiShotApp::configureApplication() 的镜像（那里是 private 方法，
       外部调不到）。**刻意不共用**：共用需要改 KoiShot 源码，而本包的前提是零侵入。
       若将来上游改了这里的口径，需要同步 —— 只有这 5 行，diff 一眼能看出来。 */
    QCoreApplication::setOrganizationName(QStringLiteral("koiShot"));
    QCoreApplication::setOrganizationDomain(QStringLiteral("koishot.local"));
    /* 应用名与桌面版**不同**是有意的：QSettings 的节点由 org/app 共同决定，
       embed 会把「保存目录」写进配置（见 OverlayHost::setSaveDirectory），
       用同一个应用名会把用户桌面版的截图落点改掉。隔离之后代价是读不到用户在
       桌面版里配置的标注默认值，回落内置默认值 —— 这个取舍写进了 README。 */
    QCoreApplication::setApplicationName(QStringLiteral("koiShotHelper"));
    QCoreApplication::setApplicationVersion(QStringLiteral(KOISHOT_VERSION));
    app.setWindowIcon(QIcon(QStringLiteral(":/resource/img/app_icon.ico")));
    app.setQuitOnLastWindowClosed(false);

#ifdef Q_OS_MACOS
    /* 纯托盘应用：注册为 Agent，图标不出现在 Dock 与菜单栏切换里。
       helper 只在截屏期间出现一个浮层，更不该在 Dock 上留图标。 */
    koishotSetAgentActivationPolicy();
#endif
}

} // namespace bootstrap
} // namespace embed
} // namespace koishot
