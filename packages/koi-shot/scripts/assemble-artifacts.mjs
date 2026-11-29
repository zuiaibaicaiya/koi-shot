#!/usr/bin/env node
/**
 * 把各平台构建产物拼成一个可发布的 npm 目录树。
 *
 * 输入（CI 里由 actions/download-artifact 铺好）：
 *   native-artifacts/native-<suffix>/bin/**        ← 各平台构建的 Qt 运行期
 *   artifacts/bindings-<triple>/*.node            ← napi build 的产物
 *
 * 输出：
 *   npm/<suffix>/bin/**            + npm/<suffix>/koi-shot.<suffix>.node
 *
 * 为什么需要这一步：`napi artifacts` 只认 `.node`，它不认识我们的 `bin/`
 * （koishot_core + Qt 运行期）。少了 `bin/`，用户 `require` 时会因为找不到库而
 * 在加载阶段失败 —— 而 `npm publish` 本身不会报错，所以必须在发布前拼好并体检。
 */
import { cpSync, existsSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mainPkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
/** .node 文件名由 napi.binaryName 决定；包名可能带作用域，不能拿来拼文件名 */
const binaryName = mainPkg.napi?.binaryName ?? mainPkg.name

const suffixes = Object.keys(mainPkg.optionalDependencies ?? {}).map((name) =>
  name.replace(`${mainPkg.name}-`, ''),
)

const nativeRoot = join(pkgRoot, 'native-artifacts')
const bindingsRoot = join(pkgRoot, 'artifacts')

let copied = 0

for (const suffix of suffixes) {
  const target = join(pkgRoot, 'npm', suffix)
  if (!existsSync(target)) {
    console.warn(`[koi-shot] 跳过 ${suffix}：npm/${suffix} 不存在（先跑 napi create-npm-dirs）`)
    continue
  }

  // 1) bin/：Qt 运行期。
  // upload-artifact 的 path 是 `.../<suffix>/bin`，产物里**不再套一层 bin**，
  // 下载到 native-artifacts/ 后就是 native-<suffix>/<文件>。两种布局都认，
  // 免得改一次 workflow 就得改这里。
  const artifactRoot = join(nativeRoot, `native-${suffix}`)
  const binSource = existsSync(join(artifactRoot, 'bin')) ? join(artifactRoot, 'bin') : artifactRoot
  if (existsSync(binSource) && readdirSync(binSource).length > 0) {
    cpSync(binSource, join(target, 'bin'), { recursive: true })
    console.log(`[koi-shot] ${suffix}: bin/ 已拼入（来自 ${relative(pkgRoot, binSource)}）`)
    copied += 1
  } else {
    console.warn(`[koi-shot] ${suffix}: 没有 native-${suffix} 产物（该平台没构建原生库？）`)
  }

  // 2) .node：napi artifacts 通常已经放好了，这里兜一层「还在别处」的情况
  const nodeFile = join(target, `${binaryName}.${suffix}.node`)
  if (!existsSync(nodeFile) && existsSync(bindingsRoot)) {
    for (const dir of readdirSync(bindingsRoot, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue
      const candidate = join(bindingsRoot, dir.name, `${binaryName}.${suffix}.node`)
      if (existsSync(candidate)) {
        renameSync(candidate, nodeFile)
        console.log(`[koi-shot] ${suffix}: .node 已拼入`)
        break
      }
    }
  }
}

console.log(`[koi-shot] 拼装完成：${copied}/${suffixes.length} 个平台包带上了 bin/`)
