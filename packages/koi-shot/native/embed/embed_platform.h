#ifndef KOISHOT_EMBED_PLATFORM_H
#define KOISHOT_EMBED_PLATFORM_H

/* embed 层需要的少量平台能力（不是业务）：屏录权限预检、前台窗口记住/归还。
 * 放在单独一层是因为它们各自需要平台头文件（CoreGraphics / user32），
 * 混进 host 会把「构建对象图」这件纯事变得不可读。 */

namespace koishot {
namespace embed {
namespace platform {

/* macOS：是否已获得「屏幕录制」权限（未授权时抓屏只会拿到桌面壁纸）。
 * Windows / Linux：恒为 true（Windows 无此权限模型；Linux 由 Wayland 分支另行判断）。
 * 必须在 QApplication 之后、抓屏之前调用。 */
bool hasScreenCaptureAccess();

/* 用系统弹窗请求一次权限（macOS 首次调用会弹，之后被拒则静默返回 false）。
 * 非 macOS 直接返回 false。 */
bool requestScreenCaptureAccess();

/* 记住当前前台窗口，供 regainForeground() 归还焦点。
 * 返回不透明的句柄（Windows 是 HWND），非 Windows 返回 nullptr。 */
void *captureForegroundWindow();

/* 把焦点还给 captureForegroundWindow() 记住的那个窗口。
 * 句柄为空或平台不支持时是 no-op。 */
void regainForeground(void *handle);

/* 本动态库自己所在的目录。取不到时返回空串。
 * 用途：dlopen 加载时 Qt 的默认插件路径是编译期的（C:/Qt/plugins），打包后不存在。 */
const char *moduleDirectory();

/* 让 Qt 能在**宿主进程**里找到平台插件（platforms/qwindows.dll 等）。
 * 必须在 QApplication 构造之前调用；调用方已设 QT_QPA_PLATFORM_PLUGIN_PATH 时不动。
 * 不做这件事的后果：QApplication 构造失败 → 进程直接 abort（Qt 的 qFatal），
 * 从 JS 侧看就是「加载 DLL 后 Node 崩了」，没有任何可捕获的异常。 */
void prepareQtRuntime();

/* 抓屏在当前会话下是否可行：返回 KOI_OK / KOI_E_NO_DISPLAY / KOI_E_UNSUPPORTED，
 * 并把可读原因写进 reason（UTF-8）。 */
int probeCaptureSupport(char *reason, unsigned long reasonLen);

} // namespace platform
} // namespace embed
} // namespace koishot

#endif // KOISHOT_EMBED_PLATFORM_H
