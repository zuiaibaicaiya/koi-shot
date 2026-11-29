#!/usr/bin/env node
/**
 * cargo 跨平台编译（按 napi.rs/docs/cross-build 的官方规则）。
 *
 * 用法：
 *   node scripts/cross-build.mjs --check                 # 所有目标只做 cargo check（不需要链接器）
 *   node scripts/cross-build.mjs                         # 只编本机目标
 *   node scripts/cross-build.mjs --target <triple>       # 编指定目标
 *   node scripts/cross-build.mjs --all                   # 编本机可行的全部目标
 *
 * ## 官方规则（别自己发明 linker 配置）
 *
 * `.cargo/config.toml` **不需要**手写 linker / rustflags —— napi 的 CLI 会按标记
 * 自动处理（例如 musl 目标自动追加 `-C target-feature=-crt-static`，glibc 目标
 * 通过 `@napi-rs/cross-toolchain` 下载的 gcc 设置 CC/AR/CFLAGS/sysroot）。
 *
 * 三种标记，**每次构建只能选一个**：
 *   （无）            Windows 主机 → 任意 MSVC 目标；macOS 主机 → 两个 darwin 目标
 *   --use-napi-cross  Linux 主机 → Linux glibc 目标；glibc 下限固定 2.17
 *   -x / --cross-compile
 *                     非 Windows 主机 → Windows MSVC（走 cargo-xwin，需 clang）
 *                     任意主机 → musl / glibc / macOS / FreeBSD（走 cargo-zigbuild，需 zig）
 *
 * 关键限制：
 *   - 从 Windows 构建 macOS：**不支持**。
 *   - 从 Linux 构建 macOS：仅对纯 Rust crate 有效（cargo-zigbuild 没有 Apple SDK；
 *     依赖 Apple framework 的 crate 会失败）。本项目只依赖 libloading，属于纯 Rust，
 *     但没有 macOS 主机时仍不推荐当作发布路径。
 *   - `--use-napi-cross` 下载的是 Linux 版工具链，只能在 Linux 主机用；
 *     macOS/Windows 主机上同样的目标要改用 `-x`，代价是 glibc 下限从 2.17 抬到 zig 默认值。
 *
 * ## 本项目额外的一条（比 .node 更要紧）
 *
 * **`.node` 能交叉编，`bin/` 不能。** 每个平台包里的 `bin/` 是 Qt 的产物
 * （koishot_core + Qt6 运行期 + 平台插件），必须在该平台的机器上用本地 Qt 构建。
 * 所以交叉编译只能省掉「跑 Rust 编译」那一步，平台包依然要有一台目标 OS 的构建机。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
const targets = pkg.napi?.targets ?? []

const args = process.argv.slice(2)
const wantCheck = args.includes('--check')
const wantAll = args.includes('--all')
const targetFlagIndex = args.indexOf('--target')
const explicitTarget = targetFlagIndex >= 0 ? args[targetFlagIndex + 1] : null

/** 本机三元组 */
function hostTriple() {
  const { platform, arch } = process
  if (platform === 'win32') return `${arch === 'x64' ? 'x86_64' : arch}-pc-windows-msvc`
  if (platform === 'darwin') return `${arch === 'x64' ? 'x86_64' : arch}-apple-darwin`
  return `${arch === 'x64' ? 'x86_64' : arch}-unknown-linux-gnu`
}

const host = hostTriple()
const hostOs = process.platform
/* zig 只解压没进 PATH 也能用（见 findZig），所以这里算一次、后面共享 */
const zig = findZig()
const zigFound = zig !== null

/**
 * 某个目标在本机该怎么编。
 * 返回 { mode: 'native' | 'napi-cross' | 'zigbuild' | 'xwin' | 'unsupported', note }
 */
function plan(target) {
  if (target === host) return { mode: 'native', note: '本机目标' }

  const targetOs = target.includes('apple-darwin')
    ? 'darwin'
    : target.includes('windows')
      ? 'win32'
      : 'linux'

  // macOS 目标：只有 macOS 主机可靠（zig 缺 Apple SDK）
  if (targetOs === 'darwin') {
    return hostOs === 'darwin'
      ? { mode: 'native', note: '同一主机，仅换架构（rustup target add 即可）' }
      : { mode: 'unsupported', note: 'macOS 目标只能从 macOS 主机构建' }
  }

  // Windows MSVC：Windows 主机原生交叉；其它主机走 cargo-xwin
  if (targetOs === 'win32') {
    return hostOs === 'win32'
      ? { mode: 'native', note: 'MSVC 原生交叉链接（需装对应架构的工具集）' }
      : { mode: 'xwin', note: 'cargo-xwin（需 clang）' }
  }

  // Linux：Linux 主机用官方 cross toolchain；其它主机走 zigbuild
  if (hostOs === 'linux' && target.includes('-gnu')) {
    return { mode: 'napi-cross', note: 'glibc 下限 2.17' }
  }
  return { mode: 'zigbuild', note: 'cargo-zigbuild（需 zig 在 PATH）' }
}

function hasCommand(cmd) {
  const probe = spawnSync(cmd, ['--version'], { stdio: 'ignore', shell: process.platform === 'win32' })
  return probe.status === 0
}

/**
 * 找 zig：优先 PATH，其次 ZIG_HOME（解压后那个目录，里面直接是 zig.exe / zig）。
 * 不在 PATH 上也能用，省得为了编一次去改全局环境变量。
 */
function findZig() {
  if (hasCommand('zig')) return { dir: null, from: 'PATH' }
  const home = process.env.ZIG_HOME
  if (home) {
    for (const name of ['zig.exe', 'zig']) {
      const candidate = join(home, name)
      if (existsSync(candidate)) return { dir: home, from: `ZIG_HOME=${home}` }
    }
  }
  return null
}

const ZIG_URL = 'https://ziglang.org/download/'
const ZIG_VERSION = '0.17.1' // 最近一次查得的 latest stable

function run(command, commandArgs, options = {}) {
  execFileSync(command, commandArgs, { stdio: 'inherit', cwd: pkgRoot, ...options })
}

function ensureRustTarget(target) {
  const installed = spawnSync('rustup', ['target', 'list', '--installed'], { encoding: 'utf8' })
  if (installed.stdout?.split('\n').some((line) => line.trim() === target)) return
  console.log(`[koi-shot] 安装 Rust 标准库：${target}`)
  run('rustup', ['target', 'add', target])
}

/** 预检：缺少工具时立刻给出可执行的解决办法，而不是让链接器报一句天书 */
function preflight(target, mode) {
  if (mode === 'zigbuild' && !zigFound) {
    return (
      `Linux/FreeBSD 交叉编译需要 zig（当前最新稳定版 ${ZIG_VERSION}）。\n` +
      `             ${ZIG_URL}zig-x86_64-windows-${ZIG_VERSION}.zip\n` +
      `             解压后把 zig.exe 所在目录设成 ZIG_HOME（或加入 PATH）再重跑。\n` +
      `             注意：cargo-zigbuild 对新版 zig 通常滞后，若报 unsupported zig version，\n` +
      `             退到 0.14.1 再试。`
    )
  }
  if (mode === 'xwin' && !hasCommand('clang')) {
    return '需要 clang 在 PATH：apt install clang / brew install llvm'
  }
  return null
}

/** 链接失败后的可执行提示。Windows 主机跨架构，最常见的根因是缺该架构的 C++ 工具集。 */
function failureHint(target) {
  if (hostOs !== 'win32' || !target.includes('windows') || target === host) return null
  const arch = target.startsWith('aarch64') ? 'ARM64' : 'x86'
  return (
    `链接既需要 Rust 的 std，也需要 MSVC 的 ${arch} 库。` +
    `在 Visual Studio Installer 里给「C++ 生成工具」勾上 ${arch} 组件即可。\n` +
    `（本机验证过：cargo check --target 全过，但链接会报 link.exe returned an unexpected error）`
  )
}

if (wantCheck) {
  console.log(`[koi-shot] cargo check：${targets.length} 个目标（不链接，不需要交叉链接器）`)
  let failed = 0
  for (const target of targets) {
    ensureRustTarget(target)
    process.stdout.write(`  ${target.padEnd(30)} `)
    const result = spawnSync(
      'cargo',
      ['check', '--release', '--target', target, '--quiet'],
      { cwd: pkgRoot, encoding: 'utf8' },
    )
    if (result.status === 0) {
      console.log('OK')
    } else {
      failed += 1
      console.log('FAIL')
      console.log((result.stderr ?? '').split('\n').slice(0, 6).join('\n'))
    }
  }
  process.exit(failed === 0 ? 0 : 1)
}

const chosen = explicitTarget ? [explicitTarget] : wantAll ? targets : [host]

for (const target of chosen) {
  if (!targets.includes(target)) {
    console.error(`[koi-shot] ${target} 不在 package.json 的 napi.targets 里`)
    process.exit(1)
  }
}

let failures = 0
for (const target of chosen) {
  const { mode, note } = plan(target)
  const label = `${target} (${mode}${note ? ` · ${note}` : ''})`

  if (mode === 'unsupported') {
    console.error(`[koi-shot] 跳过 ${label}`)
    failures += 1
    continue
  }

  const blocked = preflight(target, mode)
  if (blocked) {
    console.error(`[koi-shot] 跳过 ${label}\n             ${blocked}`)
    failures += 1
    continue
  }

  ensureRustTarget(target)

  const argv = ['napi', 'build', '--platform', '--release', '--target', target]
  if (mode === 'napi-cross') argv.push('--use-napi-cross')
  if (mode === 'zigbuild' || mode === 'xwin') argv.push('--cross-compile')

  console.log(`\n[koi-shot] 构建 ${label}`)
  const childEnv = zig?.dir
    ? { ...process.env, PATH: `${zig.dir}${delimiter}${process.env.PATH ?? ''}` }
    : process.env
  const result = spawnSync('npx', argv, {
    cwd: pkgRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: childEnv,
  })
  if (result.status !== 0) {
    failures += 1
    console.error(`[koi-shot] ${target} 构建失败`)
    const hint = failureHint(target)
    if (hint) console.error(`[koi-shot] ${hint}`)
    continue
  }

  const suffix = suffixFor(target)
  const artifact = join(pkgRoot, `${pkg.napi.binaryName}.${suffix}.node`)
  if (existsSync(artifact)) {
    console.log(`[koi-shot] 产物 ${artifact.split(/[\\/]/).pop()}  ${(statSync(artifact).size / 1024).toFixed(0)} KB`)
  }
}

if (failures > 0) {
  console.error('')
  console.error('[koi-shot] 提醒：.node 可以交叉编，但平台包里的 bin/（koishot_core + Qt）')
  console.error('[koi-shot] 必须在该平台的机器上用本地 Qt 构建 —— 交叉编译省不掉构建机。')
  process.exit(1)
}

/** 目标三元组 → npm 平台子包后缀 */
function suffixFor(target) {
  if (target.includes('windows')) {
    return `win32-${target.startsWith('aarch64') ? 'arm64' : 'x64'}-${target.endsWith('gnu') ? 'gnu' : 'msvc'}`
  }
  if (target.includes('apple-darwin')) return `darwin-${target.startsWith('aarch64') ? 'arm64' : 'x64'}`
  const libc = target.endsWith('-musl') ? 'musl' : 'gnu'
  return `linux-${target.startsWith('aarch64') ? 'arm64' : 'x64'}-${libc}`
}
