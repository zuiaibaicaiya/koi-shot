#ifndef KOISHOT_EMBED_RESULT_H
#define KOISHOT_EMBED_RESULT_H

/* 一次截屏会话的结果载体 + QImage 编码。
 * --------------------------------------
 * 为什么要独立一层：koi_capture_result 是 C ABI 的 POD，字节必须由 std::vector 持有；
 * 而编码必须在 UI 线程内完成（QImage 没有跨线程安全性，且编码失败时要能当场回退
 * 到 JPEG/PNG 的另一条路径）。这里把「填内容」和「摆布局」分开。 */

#include <cstdint>
#include <string>
#include <vector>

#include <QImage>
#include <QRect>

#include "embed/koishot_embed.h"

namespace koishot {
namespace embed {

struct SessionResult
{
    int status = KOI_OK;
    int action = KOI_ACT_NONE;
    int pixelFormat = KOI_PIX_PNG;
    int width = 0;
    int height = 0;
    int stride = 0;
    double scaleFactor = 1.0;
    QRect rect;
    std::vector<uint8_t> bytes;
    std::string filePath;
    std::string message;
};

/* 按 pixelFormat 编码 image 到 out->bytes，并填好 width/height/stride/pixelFormat。
 * JPEG 请求失败时**回落到 PNG** 并把 out->pixelFormat 改回 PNG —— 宁可给调用方一张
 * 更大的图，也不能让「点了保存什么也没拿到」。
 * 失败返回 false 并写 err。 */
bool encodeImage(const QImage &image, int pixelFormat, int jpegQuality,
                 SessionResult *out, std::string *err);

} // namespace embed
} // namespace koishot

#endif // KOISHOT_EMBED_RESULT_H
