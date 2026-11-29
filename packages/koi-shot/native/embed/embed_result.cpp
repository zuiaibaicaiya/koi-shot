#include "embed/embed_result.h"

#include <cstring>

#include <QBuffer>

#include "embed/embed_log.h"

namespace koishot {
namespace embed {
namespace {

/* 把 QImage 压成紧凑的 BGRA8888。
 *
 * 为什么不用 constBits() 直接指过去：QImage 的 scanline 有 4 字节对齐填充
 * （width=801 时 bytesPerLine 是 3204 而不是 3204 以外的 3200），直接给调用方
 * 一个带 stride 的缓冲，Electron 的 createFromBitmap 会把填充当像素读，右侧出现斜纹。
 * 这里逐行裁剪，输出 stride 恒等于 width*4。 */
bool encodeBgra(const QImage &image, SessionResult *out)
{
    const QImage converted = image.convertToFormat(QImage::Format_ARGB32);
    if (converted.isNull()) {
        return false;
    }

    const int width = converted.width();
    const int height = converted.height();
    const qsizetype lineBytes = qsizetype(width) * 4;
    out->bytes.resize(static_cast<size_t>(lineBytes * height));

    uint8_t *dst = out->bytes.data();
    for (int y = 0; y < height; ++y) {
        std::memcpy(dst + qsizetype(y) * lineBytes, converted.constScanLine(y),
                    static_cast<size_t>(lineBytes));
    }

    out->pixelFormat = KOI_PIX_BGRA8888;
    out->width = width;
    out->height = height;
    out->stride = static_cast<int>(lineBytes);
    return true;
}

bool encodeWithFormat(const QImage &image, const char *format, int quality, SessionResult *out)
{
    QByteArray encoded;
    {
        QBuffer buffer(&encoded);
        if (!buffer.open(QIODevice::WriteOnly)) {
            return false;
        }
        if (!image.save(&buffer, format, quality)) {
            return false;
        }
    }
    if (encoded.isEmpty()) {
        return false;
    }

    out->bytes.assign(reinterpret_cast<const uint8_t *>(encoded.constData()),
                      reinterpret_cast<const uint8_t *>(encoded.constData()) + encoded.size());
    out->width = image.width();
    out->height = image.height();
    out->stride = 0;
    return true;
}

} // namespace

bool encodeImage(const QImage &image, int pixelFormat, int jpegQuality,
                 SessionResult *out, std::string *err)
{
    if (!out) {
        if (err) {
            *err = "内部错误：结果指针为空";
        }
        return false;
    }
    if (image.isNull() || image.width() <= 0 || image.height() <= 0) {
        if (err) {
            *err = "没有可输出的图像：选区为空或抓屏失败";
        }
        return false;
    }

    out->bytes.clear();

    switch (pixelFormat) {
    case KOI_PIX_BGRA8888:
        if (encodeBgra(image, out)) {
            return true;
        }
        if (err) {
            *err = "转换 BGRA8888 失败";
        }
        return false;

    case KOI_PIX_JPEG: {
        const int quality = (jpegQuality > 0 && jpegQuality <= 100) ? jpegQuality : 90;
        if (encodeWithFormat(image, "JPEG", quality, out)) {
            out->pixelFormat = KOI_PIX_JPEG;
            return true;
        }
        /* 落到下面的 PNG 分支：JPEG 插件缺失时不能让整次截图丢掉 */
        KOI_WARN("JPEG 编码失败，回落 PNG");
        break;
    }

    default:
        break;
    }

    if (encodeWithFormat(image, "PNG", -1, out)) {
        out->pixelFormat = KOI_PIX_PNG;
        return true;
    }
    if (err) {
        *err = "PNG 编码失败（可能是内存不足）";
    }
    return false;
}

} // namespace embed
} // namespace koishot
