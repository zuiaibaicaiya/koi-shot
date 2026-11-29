#ifndef KOISHOT_EMBED_BOOTSTRAP_H
#define KOISHOT_EMBED_BOOTSTRAP_H

/* embed 宿主的 QApplication 引导。
 * ------------------------------
 * 拆成两段，因为它们的生效时机不同：
 *
 *  - applyProcessAttributes()：必须在 QApplication **构造之前**调用。缩放舍入策略
 *    一旦建好 QApplication 就定稿，之后调用只会被忽略（Qt 会告警）。
 *  - configureApplication()：构造之后。实际实现委托给 Qt 工程里的
 *    koishot::app::configureApplication()，与桌面版共用同一份组织名/应用名 ——
 *    否则 QSettings 会落到另一个目录，标注默认值在「桌面版」和「被 Node 唤起」
 *    之间悄悄分叉。
 *
 * 桌面版 main() 里 QApplication 在 KoiShotApp 之前就建好了，所以它只调后半段；
 * 改它的缩放策略会改变现有 UI 的尺寸语义，不属于这次迁移该顺手做的事。 */

class QApplication;

namespace koishot {
namespace embed {
namespace bootstrap {

void applyProcessAttributes();

void configureApplication(QApplication &app);

} // namespace bootstrap
} // namespace embed
} // namespace koishot

#endif // KOISHOT_EMBED_BOOTSTRAP_H
