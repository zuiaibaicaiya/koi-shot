#!/usr/bin/env node
/**
 * 把主包的 version 同步到每个平台子包及其 optionalDependencies。
 *
 * `napi version` 通常已经做了这件事，但它只在版本号是以 CLI 为唯一入口时才可靠；
 * 手工改 package.json 或 `npm version` 之后就容易漂移 —— 而版本一旦不一致，
 * npm 安装时要么装不上（找不到该版本的子包），要么装到旧版二进制而主包装的是新版，
 * 表现成「函数不存在」这种毫无指向性的错误。
 *
 * 幂等，可以随时跑。
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mainPath = join(pkgRoot, 'package.json')
const mainPkg = JSON.parse(readFileSync(mainPath, 'utf8'))
const version = mainPkg.version

let changed = 0

// 1) optionalDependencies 的版本
for (const name of Object.keys(mainPkg.optionalDependencies ?? {})) {
  if (mainPkg.optionalDependencies[name] !== version) {
    mainPkg.optionalDependencies[name] = version
    changed += 1
  }
}
writeFileSync(mainPath, `${JSON.stringify(mainPkg, null, 2)}\n`)

// 2) 每个平台子包自己的 version
for (const entry of readdirSync(join(pkgRoot, 'npm'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const path = join(pkgRoot, 'npm', entry.name, 'package.json')
  let pkg
  try {
    pkg = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    continue
  }
  if (pkg.version !== version) {
    pkg.version = version
    writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`)
    changed += 1
  }
}

console.log(
  changed === 0
    ? `[koi-shot] 版本已一致：${version}`
    : `[koi-shot] 已同步 ${changed} 处到 ${version}`,
)
