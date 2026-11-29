#!/usr/bin/env node
/**
 * 构建 Qt 侧的截屏动态库，并铺成运行期需要的目录布局。
 *
 * 两种落点：
 *   默认           → <pkg>/bin/                      本地开发用（root .node 旁边）
 *   --stage        → <pkg>/npm/<suffix>/bin/         发布用（装进平台子包）
 *
 * 发布形态是多包：主包 `koi-shot` 通过 optionalDependencies 挂 6 个平台子包，
 * npm 只安装与本机匹配的那一个。每个子包里放 `.node` + `bin/`（Qt 运行期），
 * 因为运行时 `locate_core()` 找的是「与本 .node 同目录的 bin/」。
 *
 * 步骤：
 *   1. 调 KoiShot 的 CMake（用 native/KoiShotEmbed.cmake 注入），产出 koishot_core.dll。
 *      **不修改 KoiShot 的源码**，也不产生任何可执行文件。
 *   2. 把库 + Qt 运行期 + 第三方运行期铺进目标目录。
 *   3. 自检平台插件是否到位（缺了宿主进程会直接 abort，且 JS 侧看不到异常）。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const nativeDir = join(pkgRoot, 'native')

const stage = process.argv.includes('--stage')
const isWindows = process.platform === 'win32'
const isMac = process.platform === 'darwin'

/** KoiShot 检出位置：默认与 npm 包并排（C:/web/KoiShot ↔ C:/web/koi-shot/packages/koi-shot） */
const koiShotSource = resolve(process.env.KOISHOT_SOURCE ?? join(pkgRoot, '..', '..', '..', 'KoiShot'))
const koiShotBuild = resolve(process.env.KOISHOT_BUILD ?? join(koiShotSource, 'build-embed'))
const qtPrefix = process.env.QT_PREFIX ?? (isWindows ? 'C:/Qt' : '/usr/local/Qt')

/**
 * 全局快捷键（QHotkey）默认关掉。
 *
 * 两个原因：
 *   1. QHotkey 在 thirdpart/ 下，而 thirdpart/ 不入库 —— CI 里没有它时 KoiShot 的
 *      CMake 是**硬错误**（cmake/KoiShotQHotkey.cmake:56），configure 直接中断；
 *      zxing 相比之下只是占位警告。
 *   2. 嵌进 Node 之后，热键本来就该由宿主进程注册（Electron 用 globalShortcut），
 *      core 里再抢一次会重复触发。
 *
 * 需要时用 KOISHOT_QHOTKEY=ON 打开（本机 thirdpart 齐全时才有意义）。
 */
const qhotkey = process.env.KOISHOT_QHOTKEY ?? 'OFF'

/** npm 平台子包后缀，与 package.json 的 optionalDependencies / napi.targets 对应 */
function platformSuffix() {
  const arch = process.arch // x64 | arm64
  if (isWindows) return `win32-${arch}-msvc`
  if (isMac) return `darwin-${arch}`
  return `linux-${arch}-gnu`
}

const suffix = platformSuffix()
const outDir = stage ? join(pkgRoot, 'npm', suffix, 'bin') : join(pkgRoot, 'bin')

if (!existsSync(join(koiShotSource, 'CMakeLists.txt'))) {
  console.error(`[koi-shot] 找不到 KoiShot 源码：${koiShotSource}`)
  console.error('[koi-shot] 设置 KOISHOT_SOURCE 指向 KoiShot 检出目录')
  process.exit(1)
}

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: 'inherit', ...options })
}

// ── 1. Qt 侧构建 ───────────────────────────────────────────────────────
if (isWindows) {
  // 交给 cmd 脚本：MSVC 的 INCLUDE/LIB 必须先经 vcvars 准备好，
  // 在 Node 里手工拼这些环境变量既不可移植也没必要。
  run('cmd.exe', ['/c', join(nativeDir, 'build-windows.cmd')], {
    env: {
      ...process.env,
      KOISHOT_SOURCE: koiShotSource,
      KOISHOT_BUILD: koiShotBuild,
      QT_PREFIX: qtPrefix,
      KOISHOT_QHOTKEY: qhotkey,
    },
  })
} else {
  /* KoiShot 有 ~400 个 TU，被十余个目标重复编译。CI 的 runner 只有 2~4 核，
     默认的 Unix Makefiles 串行跑能把这一步拖到半小时以上，所以有 ninja 就用 ninja。
     macOS runner 自带 ninja；Linux 需 apt install ninja-build（workflow 里已装）。 */
  const hasNinja = spawnSync('ninja', ['--version'], { stdio: 'ignore' }).status === 0
  run('cmake', [
    '-S', koiShotSource,
    '-B', koiShotBuild,
    '-DCMAKE_BUILD_TYPE=Release',
    `-DCMAKE_PREFIX_PATH=${qtPrefix}`,
    `-DCMAKE_PROJECT_INCLUDE=${join(nativeDir, 'KoiShotEmbed.cmake')}`,
    `-DKOISHOT_QHOTKEY=${qhotkey}`,
    ...(hasNinja ? ['-G', 'Ninja'] : []),
  ])
  run('cmake', ['--build', koiShotBuild, '--target', 'koishot_core', '--parallel'])
}

// ── 2. 收集产物 + 运行期依赖 ───────────────────────────────────────────
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const coreName = isWindows
  ? 'koishot_core.dll'
  : isMac
    ? 'libkoishot_core.dylib'
    : 'libkoishot_core.so'

const coreCandidates = [join(koiShotBuild, coreName), join(koiShotBuild, 'Release', coreName)]
const corePath = coreCandidates.find(existsSync)
if (!corePath) {
  console.error(`[koi-shot] 构建完成但找不到 ${coreName}（找过：\n  ${coreCandidates.join('\n  ')})`)
  process.exit(1)
}
copyFileSync(corePath, join(outDir, coreName))

// 第三方运行期：KoiShot 的对象库把 OCR(onnxruntime) / 二维码(ZXing) / 全局热键(qhotkey)
// 都编了进去，即便只做「复制/保存」，导入表里也会引用它们。缺一个就是
// 0xC0000135（STATUS_DLL_NOT_FOUND），而且**没有任何输出** —— 最难查的一种失败。
// P0 先照搬；瘦身（把这三者从对象库里摘掉）见 SPEC §12。
const thirdParty = isWindows
  ? ['ZXing.dll', 'koishot_qhotkey.dll', 'onnxruntime.dll', 'onnxruntime_providers_shared.dll']
  : ['libonnxruntime.so', 'libonnxruntime.dylib', 'libZXing.so', 'libZXing.dylib']
for (const name of thirdParty) {
  for (const source of [
    join(dirname(corePath), name),
    join(koiShotSource, 'thirdpart', 'onnxruntime', 'lib', name),
  ]) {
    if (existsSync(source)) {
      copyFileSync(source, join(outDir, name))
      break
    }
  }
}

// 部署 Qt 运行期 —— 三个平台各有各的做法，不能一把 windeployqt 通吃：
//   Windows  windeployqt 读导入表，把 Qt6*.dll + platforms/ 拷进 --dir
//   macOS    windeployqt 只管 Windows 插件，macOS 要用 macdeployqt（对 dylib 也有效）
//   Linux    没有官方部署工具，只能手工拷 libQt6*.so* 与 plugins/ 子目录
// 平台插件缺了会怎样：QApplication 构造失败 → Qt 的 qFatal → **整个 Node 进程 abort**，
// 而且 JS 侧抓不到任何异常，所以最后统一自检一次。
deployQt(outDir, corePath, coreName)

function deployQt(target, corePath, coreName) {
  if (isWindows) {
    const tool = join(qtPrefix, 'bin', 'windeployqt.exe')
    if (!existsSync(tool)) {
      console.warn(`[koi-shot] 未找到 windeployqt（${tool}）`)
      return
    }
    run(tool, ['--no-translations', '--no-compiler-runtime', '--dir', target, join(target, coreName)])
    return
  }

  if (isMac) {
    /* 不用 macdeployqt：它只接受 **.app bundle**，传裸 dylib 会直接
       "Error: Could not find app bundle"（CI 实测踩到）。
       改成手工铺，靠 framework 自身的相对 rpath 工作：
         - Qt 的 *.framework 二进制 install_name 是 @rpath/QtCore.framework/…，
           其 LC_RPATH 是 @loader_path/../../..（从 Versions/A 回到 framework 根的
           上一级）。全部平级拷到 bin/ 后，这条相对路径正好指向 bin/，
           所以 framework 之间能互相解析。
         - koishot_core 的 LC_RPATH 是 @loader_path（见 KoiShotEmbed.cmake），
           同样落在 bin/，因此 @rpath/QtCore.framework/… 也能解析。
         - 插件放在 bin/<group>/，它自己的 rpath 指向 Qt 安装根，搬过来后指不到
           bin/，补一条 @loader_path/..。 */
    const qtLib = join(qtPrefix, 'lib')
    if (!existsSync(qtLib)) {
      console.warn(`[koi-shot] 找不到 Qt 库目录：${qtLib}`)
      return
    }
    let frameworks = 0
    let dylibs = 0
    for (const entry of readdirSync(qtLib)) {
      if (entry.endsWith('.framework')) {
        cpSync(join(qtLib, entry), join(target, entry), { recursive: true })
        frameworks += 1
      } else if (entry.endsWith('.dylib')) {
        copyFileSync(join(qtLib, entry), join(target, entry))
        dylibs += 1
      }
    }

    const pluginGroups = [
      'platforms', 'imageformats', 'styles', 'iconengines',
      'multimedia', 'tls', 'networkinformation', 'generic',
    ]
    let plugins = 0
    for (const group of pluginGroups) {
      const source = join(qtPrefix, 'plugins', group)
      if (!existsSync(source)) continue
      const dest = join(target, group)
      mkdirSync(dest, { recursive: true })
      for (const entry of readdirSync(source)) {
        if (!entry.endsWith('.dylib')) continue
        const destFile = join(dest, entry)
        copyFileSync(join(source, entry), destFile)
        spawnSync('install_name_tool', ['-add_rpath', '@loader_path/..', destFile], { stdio: 'ignore' })
        plugins += 1
      }
    }
    console.log(`[koi-shot] macOS 手工部署：${frameworks} 个 framework + ${dylibs} 个 dylib + ${plugins} 个插件`)
    return
  }

  // Linux：手工部署。$QT_PREFIX/lib 下所有 lib*.so*（含 ICU、libQt6XcbQpa）一起拷，
  // 少一个就是运行期 "error while loading shared libraries"。rpath=$ORIGIN 由
  // KoiShotEmbed.cmake 写进 libkoishot_core.so，所以同目录即可被找到。
  const qtLib = join(qtPrefix, 'lib')
  if (!existsSync(qtLib)) {
    console.warn(`[koi-shot] 找不到 Qt 库目录：${qtLib}`)
    return
  }
  let libs = 0
  for (const entry of readdirSync(qtLib)) {
    if (!entry.startsWith('lib') || !entry.includes('.so')) continue
    // 只拷真实文件，跳过 *.so / *.so.6 这类指向真实版本的符号链接指向的重复项
    copyFileSync(join(qtLib, entry), join(target, entry))
    libs += 1
  }

  const pluginGroups = [
    'platforms', 'platforminputcontexts', 'imageformats', 'styles', 'iconengines',
    'multimedia', 'tls', 'networkinformation', 'generic', 'egldeviceintegrations',
  ]
  for (const group of pluginGroups) {
    const source = join(qtPrefix, 'plugins', group)
    if (!existsSync(source)) continue
    const dest = join(target, group)
    mkdirSync(dest, { recursive: true })
    for (const entry of readdirSync(source)) {
      if (!entry.endsWith('.so')) continue
      copyFileSync(join(source, entry), join(dest, entry))
    }
  }
  console.log(`[koi-shot] Linux 手工部署：${libs} 个 Qt 库 + ${pluginGroups.length} 组插件`)
}

// ── 3. 自检 ────────────────────────────────────────────────────────────
const platformPlugin = isWindows
  ? join(outDir, 'platforms', 'qwindows.dll')
  : join(outDir, 'platforms', isMac ? 'libqcocoa.dylib' : 'libqxcb.so')
if (!existsSync(platformPlugin)) {
  console.error(`[koi-shot] 缺少 Qt 平台插件：${platformPlugin}`)
  console.error('[koi-shot] 加载该库会让宿主进程直接 abort（Qt 的 qFatal），请检查 windeployqt')
  process.exit(1)
}

// 发布模式下顺手把已构建好的 .node 也搬进来，方便本地 `require('./npm/<suffix>')` 直接试。
if (stage) {
  const nodeFile = join(pkgRoot, `koi-shot.${suffix}.node`)
  if (existsSync(nodeFile)) {
    copyFileSync(nodeFile, join(pkgRoot, 'npm', suffix, `koi-shot.${suffix}.node`))
  } else {
    console.warn(`[koi-shot] 还没有 ${suffix} 的 .node，先跑 npm run build -- --target <triple>`)
  }
}

const copied = readdirSync(outDir)
console.log(`[koi-shot] ${stage ? `已暂存到 npm/${suffix}/bin` : 'bin/'}（${copied.length} 项）：`)
for (const name of copied.slice(0, 12)) {
  const size = statSync(join(outDir, name)).size
  console.log(`  ${name}  ${(size / 1024).toFixed(0)} KB`)
}
