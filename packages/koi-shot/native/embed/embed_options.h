#ifndef KOISHOT_EMBED_OPTIONS_H
#define KOISHOT_EMBED_OPTIONS_H

/* C ABI 选项结构体 → C++ 选项对象。
 * 为什么不在实现里直接读 koi_capture_options：调用方可能来自更旧的 ABI
 * （struct_size 较小），指针字段可能越界。统一在入口处按 struct_size 做一次
 * 逐字段的「存在才读」，之后内部只碰这个 POD，逻辑层不必再关心版本。 */

#include <string>

#include "embed/koishot_embed.h"

namespace koishot {
namespace embed {

struct RuntimeOptions
{
    std::string appName;
    bool inlineMode = false;
};

struct CaptureOptions
{
    int action = KOI_ACT_COPY;
    int pixelFormat = KOI_PIX_PNG;
    int jpegQuality = 90;
    bool keepClipboard = true;
    bool restoreFocus = false;
    std::string saveDir;
    std::string locale;
};

/* 解析失败（struct_size 非法 / action 取值越界）返回 false 并写 err。 */
bool parseRuntimeOptions(const koi_runtime_options *in, RuntimeOptions *out, std::string *err);
bool parseCaptureOptions(const koi_capture_options *in, CaptureOptions *out, std::string *err);

} // namespace embed
} // namespace koishot

#endif // KOISHOT_EMBED_OPTIONS_H
