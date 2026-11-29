#include "embed/embed_options.h"

#include <cstddef>

namespace koishot {
namespace embed {
namespace {

/* struct_size 的合法性：至少覆盖到首字段，且不超过调用方自己编译时的大小
   （超过说明 ABI 不匹配，宁可直接拒绝）。 */
template <typename T>
bool sizeOk(uint32_t structSize)
{
    return structSize >= sizeof(uint32_t) && structSize <= sizeof(T);
}

/* 字段是否「存在于调用方传进来的那个版本」：按偏移判断，避免读到越界内存。 */
template <typename T>
bool hasField(uint32_t structSize, size_t offset, size_t fieldSize)
{
    return static_cast<size_t>(structSize) >= offset + fieldSize;
}

const char *safeStr(const char *value)
{
    return value ? value : "";
}

} // namespace

bool parseRuntimeOptions(const koi_runtime_options *in, RuntimeOptions *out, std::string *err)
{
    if (!out) {
        if (err) {
            *err = "内部错误：选项输出指针为空";
        }
        return false;
    }
    if (!in) {
        return true; /* 允许空 = 全默认 */
    }
    if (!sizeOk<koi_runtime_options>(in->struct_size)) {
        if (err) {
            *err = "koi_runtime_options.struct_size 非法（ABI 不匹配？）";
        }
        return false;
    }

    if (hasField<koi_runtime_options>(in->struct_size,
                                      offsetof(koi_runtime_options, app_name),
                                      sizeof(in->app_name))) {
        out->appName = safeStr(in->app_name);
    }
    if (hasField<koi_runtime_options>(in->struct_size,
                                      offsetof(koi_runtime_options, inline_mode),
                                      sizeof(in->inline_mode))) {
        out->inlineMode = in->inline_mode != 0;
    }
    return true;
}

bool parseCaptureOptions(const koi_capture_options *in, CaptureOptions *out, std::string *err)
{
    if (!out) {
        if (err) {
            *err = "内部错误：选项输出指针为空";
        }
        return false;
    }
    if (!in) {
        return true;
    }
    if (!sizeOk<koi_capture_options>(in->struct_size)) {
        if (err) {
            *err = "koi_capture_options.struct_size 非法（ABI 不匹配？）";
        }
        return false;
    }

    if (hasField<koi_capture_options>(in->struct_size, offsetof(koi_capture_options, action),
                                      sizeof(in->action))) {
        out->action = in->action;
    }
    if (hasField<koi_capture_options>(in->struct_size, offsetof(koi_capture_options, pixel_format),
                                      sizeof(in->pixel_format))) {
        out->pixelFormat = in->pixel_format;
    }
    if (hasField<koi_capture_options>(in->struct_size, offsetof(koi_capture_options, jpeg_quality),
                                      sizeof(in->jpeg_quality))) {
        out->jpegQuality = in->jpeg_quality > 0 ? in->jpeg_quality : 90;
    }
    if (hasField<koi_capture_options>(in->struct_size, offsetof(koi_capture_options, keep_clipboard),
                                      sizeof(in->keep_clipboard))) {
        out->keepClipboard = in->keep_clipboard != 0;
    }
    if (hasField<koi_capture_options>(in->struct_size, offsetof(koi_capture_options, restore_focus),
                                      sizeof(in->restore_focus))) {
        out->restoreFocus = in->restore_focus != 0;
    }
    if (hasField<koi_capture_options>(in->struct_size, offsetof(koi_capture_options, save_dir),
                                      sizeof(in->save_dir))) {
        out->saveDir = safeStr(in->save_dir);
    }
    if (hasField<koi_capture_options>(in->struct_size, offsetof(koi_capture_options, locale),
                                      sizeof(in->locale))) {
        out->locale = safeStr(in->locale);
    }

    /* action 越界即拒绝：落到「哪个按钮都不是」会让浮层以 copy 收场却回传 SAVE，
       调用方拿到的 action 与文件名对不上，比直接报错更难查。 */
    if (out->action < KOI_ACT_COPY || out->action > KOI_ACT_OCR) {
        if (err) {
            *err = "koi_capture_options.action 取值非法";
        }
        return false;
    }
    if (out->pixelFormat < KOI_PIX_PNG || out->pixelFormat > KOI_PIX_BGRA8888) {
        out->pixelFormat = KOI_PIX_PNG;
    }
    return true;
}

} // namespace embed
} // namespace koishot
