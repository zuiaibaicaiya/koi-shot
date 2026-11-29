#ifndef KOISHOT_EMBED_LOG_H
#define KOISHOT_EMBED_LOG_H

/* embed 层的最小日志：一律走 stderr。
 * ------------------------------------------------------------
 * 为什么不复用 qInfo/qWarning：helper 是 console 进程，stdout 被 JSONL 协议占用，
 * 诊断只能走 stderr；而 qInfo 在 release 构建里默认被过滤（QT_NO_DEBUG_OUTPUT 时更彻底），
 * 排查「用户那边弹不出浮层」这类问题时恰恰最需要它。
 * 头文件内联：这份逻辑无状态、体量小，放进 .cpp 只会给两个目标各加一次编译。 */

#include <cstdarg>
#include <cstdio>
#include <cstring>

namespace koishot {
namespace embed {
namespace log {

inline void line(const char *level, const char *fmt, ...)
{
    char buffer[1024];
    va_list ap;
    va_start(ap, fmt);
    std::vsnprintf(buffer, sizeof(buffer), fmt, ap);
    va_end(ap);
    std::fprintf(stderr, "[koishot:%s] %s\n", level, buffer);
    std::fflush(stderr);
}

} // namespace log
} // namespace embed
} // namespace koishot

#define KOI_DEBUG(...) ::koishot::embed::log::line("debug", __VA_ARGS__)
#define KOI_INFO(...) ::koishot::embed::log::line("info", __VA_ARGS__)
#define KOI_WARN(...) ::koishot::embed::log::line("warn", __VA_ARGS__)
#define KOI_ERROR(...) ::koishot::embed::log::line("error", __VA_ARGS__)

#endif // KOISHOT_EMBED_LOG_H
