#include "embed/embed_platform.h"

#include <cstdio>
#include <cstring>
#include <string>

#include <QByteArray>
#include <QFileInfo>
#include <QGuiApplication>
#include <QScreen>
#include <QString>

#include "embed/embed_log.h"
#include "embed/koishot_embed.h"

#ifdef Q_OS_WIN
#  define WIN32_LEAN_AND_MEAN
#  include <windows.h>
#endif

#ifdef Q_OS_MACOS
#  include <CoreGraphics/CoreGraphics.h>
#endif

namespace koishot {
namespace embed {
namespace platform {
namespace {

void setReason(char *reason, unsigned long len, const char *text)
{
    if (!reason || len == 0) {
        return;
    }
    std::snprintf(reason, len, "%s", text);
}

} // namespace

const char *moduleDirectory()
{
    static std::string cached;
    if (!cached.empty()) {
        return cached.c_str();
    }

#ifdef Q_OS_WIN
    /* FROM_ADDRESS 需要一个落在本模块地址区间内的地址：取本 TU 里一个函数的地址。
       UNCHANGED_REFCOUNT 保证这次查询不增加引用计数（否则 DLL 再也卸不掉）。 */
    HMODULE module = nullptr;
    if (!::GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
                                  | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                              reinterpret_cast<LPCWSTR>(&moduleDirectory), &module)) {
        return "";
    }
    wchar_t buffer[MAX_PATH * 4] = {0};
    const DWORD length =
        ::GetModuleFileNameW(module, buffer, static_cast<DWORD>(sizeof(buffer) / sizeof(buffer[0])));
    if (length == 0) {
        return "";
    }

    const QString fullPath = QString::fromWCharArray(buffer, static_cast<int>(length));
    const QString directory = QFileInfo(fullPath).absolutePath();
    cached = directory.toStdString(); /* Qt 的 toStdString 是 UTF-8 */
    return cached.c_str();
#else
    /* macOS / Linux：插件由 macdeployqt / rpath 摆在框架内或库旁边，
       Qt 会沿加载路径自己找；需要时由调用方给 QT_QPA_PLATFORM_PLUGIN_PATH。 */
    return "";
#endif
}

void prepareQtRuntime()
{
    if (!qEnvironmentVariableIsEmpty("QT_QPA_PLATFORM_PLUGIN_PATH")) {
        /* 调用方（通常是构建脚本或 CI）已经指定，尊重它的选择。 */
        return;
    }

    const std::string directory = moduleDirectory();
    if (directory.empty()) {
        KOI_WARN("取不到动态库目录；Qt 平台插件需要由 QT_QPA_PLATFORM_PLUGIN_PATH 指定");
        return;
    }

    const QByteArray base = QByteArray::fromStdString(directory);
    /* 没有这一步，dlopen 进 node.exe 的 Qt 会去编译期路径（C:/Qt/plugins）找插件，
       打包后那里不存在，QApplication 构造失败 → qFatal → **整个 Node 进程 abort**。
       这是「加载 DLL 就把进程搞崩」最常见的原因，且 JS 侧抓不到任何异常。 */
    qputenv("QT_PLUGIN_PATH", base);
    qputenv("QT_QPA_PLATFORM_PLUGIN_PATH", base + "/platforms");
    KOI_INFO("Qt 插件路径 -> %s/platforms", base.constData());
}

bool hasScreenCaptureAccess()
{
#ifdef Q_OS_MACOS
    /* CGPreflightScreenCaptureAccess 只做查询、不弹窗，10.15+ 可用。
       旧系统上符号不存在，弱链接返回 false 会让所有调用直接失败，
       所以按 macOS 版本兜一层：12 以下一律视为已授权（截屏走的是老 API）。 */
    if (__builtin_available(macOS 10.15, *)) {
        return CGPreflightScreenCaptureAccess() != 0;
    }
    return true;
#else
    return true;
#endif
}

bool requestScreenCaptureAccess()
{
#ifdef Q_OS_MACOS
    if (__builtin_available(macOS 10.15, *)) {
        return CGRequestScreenCaptureAccess() != 0;
    }
    return false;
#else
    return false;
#endif
}

void *captureForegroundWindow()
{
#ifdef Q_OS_WIN
    HWND hwnd = ::GetForegroundWindow();
    if (!hwnd) {
        return nullptr;
    }
    /* 浮层自己就是前台时不记：否则截完图会把焦点还给一个已经隐藏的窗口 */
    DWORD pid = 0;
    ::GetWindowThreadProcessId(hwnd, &pid);
    if (pid == ::GetCurrentProcessId()) {
        return nullptr;
    }
    return reinterpret_cast<void *>(hwnd);
#else
    return nullptr;
#endif
}

void regainForeground(void *handle)
{
#ifdef Q_OS_WIN
    if (!handle) {
        return;
    }
    /* SetForegroundWindow 有前台锁：被系统拒绝是常态（返回 0），不当错误处理。
       ALT 键的按下/抬起能解除「当前进程没有前台权」的限制，是官方推荐的绕法。 */
    HWND hwnd = reinterpret_cast<HWND>(handle);
    if (::IsWindow(hwnd)) {
        ::SetForegroundWindow(hwnd);
    }
#else
    (void)handle;
#endif
}

int probeCaptureSupport(char *reason, unsigned long reasonLen)
{
    if (QGuiApplication::screens().isEmpty()) {
        setReason(reason, reasonLen, "没有可用显示器（无头会话 / 远程桌面已断开）");
        return KOI_E_NO_DISPLAY;
    }

#ifdef Q_OS_LINUX
    /* Wayland 下 QScreen::grabWindow 拿不到像素，必须走 xdg-desktop-portal（PipeWire）。
       P0 未实现 portal，这里明确拒绝，而不是返回一张黑图让调用方以为截成功了。 */
    const QByteArray session = qgetenv("XDG_SESSION_TYPE").toLower();
    if (session == "wayland") {
        setReason(reason, reasonLen,
                  "Wayland 会话暂不支持（需要 xdg-desktop-portal 抓屏，尚未实现）");
        return KOI_E_UNSUPPORTED;
    }
#endif

    return KOI_OK;
}

} // namespace platform
} // namespace embed
} // namespace koishot
