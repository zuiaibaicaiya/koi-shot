#!/usr/bin/env node
/**
 * 发布前体检：主包 + 6 个平台子包是否都齐了。
 *
 * 为什么需要：napi-rs 的 `prepublish` 会把 `npm/` 下的子包逐个推上去，但它只检查
 * `.node` 在不在。我们这个包还依赖每个子包里的 `bin/`（koishot_core + Qt 运行期），
 * 少一个的后果是**用户装完 require 就崩**，而 `npm publish` 不会报错。
 *
 * 缺东西时打印一张清单并以非 0 退出，把 `npm publish` 拦在前面。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mainPkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
/** .node 文件名由 napi.binaryName 决定；包名可能带作用域，不能拿来拼文件名 */
const binaryName = mainPkg.napi?.binaryName ?? mainPkg.name

/** 平台后缀 → 该平台的 core 库 / Qt 平台插件文件名 */
function coreNameFor(suffix) {
  if (suffix.startsWith('win32')) return 'koishot_core.dll'
  if (suffix.startsWith('darwin')) return 'libkoishot_core.dylib'
  return 'libkoishot_core.so'
}

function platformPluginFor(suffix) {
  if (suffix.startsWith('win32')) return 'qwindows.dll'
  if (suffix.startsWith('darwin')) return 'libqcocoa.dylib'
  return 'libqxcb.so'
}

function directorySize(dir) {
  let total = 0
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else total += statSync(full).size
    }
  }
  walk(dir)
  return total
}

const suffixes = Object.keys(mainPkg.optionalDependencies ?? {}).map((name) =>
  name.replace(`${mainPkg.name}-`, ''),
)

if (suffixes.length === 0) {
  console.error('[koi-shot] package.json 里没有 optionalDependencies，无法分发平台包')
  process.exit(1)
}

const rows = []
let missing = 0

for (const suffix of suffixes) {
  const dir = join(pkgRoot, 'npm', suffix)
  const nodeFile = join(dir, `${binaryName}.${suffix}.node`)

  const problems = []
  if (!existsSync(join(dir, 'package.json'))) problems.push('package.json')
  if (!existsSync(nodeFile)) problems.push(`${binaryName}.${suffix}.node`)
  if (!existsSync(join(dir, 'bin', coreNameFor(suffix)))) problems.push(`bin/${coreNameFor(suffix)}`)
  if (!existsSync(join(dir, 'bin', 'platforms', platformPluginFor(suffix)))) {
    problems.push(`bin/platforms/${platformPluginFor(suffix)}`)
  }

  if (problems.length > 0) {
    missing += 1
    rows.push(`  x ${suffix.padEnd(18)} 缺：${problems.join(', ')}`)
  } else {
    const size = directorySize(join(dir, 'bin'))
    rows.push(`  + ${suffix.padEnd(18)} ${(size / 1048576).toFixed(0)} MB`)
  }
}

console.log(`[koi-shot] 平台包体检（${mainPkg.name}@${mainPkg.version}）`)
console.log(rows.join('\n'))

if (missing > 0) {
  console.error('')
  console.error(`[koi-shot] ${missing}/${suffixes.length} 个平台包不完整，已中止发布。`)
  console.error('[koi-shot] 在**每个**平台的目标机上依次执行：')
  console.error('  npm run build:native -- --stage     # koishot_core + Qt 运行期 → npm/<suffix>/bin')
  console.error('  npm run build -- --target <triple>  # .node')
  console.error('  npm run artifacts                   # 把 .node 收进 npm/<suffix>/')
  process.exit(1)
}

console.log(`[koi-shot] 全部 ${suffixes.length} 个平台包就绪`)
