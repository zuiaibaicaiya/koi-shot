#!/usr/bin/env node
/**
 * 把 KoiShot 源码打成一份可提交的快照，供 CI 构建 Qt 侧动态库。
 *
 * 为什么要 vendoring：
 *   KoiShot 托管在 Gitee，而 GitHub Actions 的 runner 在海外 —— 实测
 *   `git clone` 与 `repository/archive` 都拿不到内容（后者连国内匿名访问都是 403）。
 *   没有源码就没法构建 koishot_core，所以把指定 commit 的源码树快照进仓库。
 *
 * 快照是**只读副本**，不修改 KoiShot 任何代码；更新上游后重跑本脚本即可：
 *
 *   npm run vendor:koishot                       # 默认 ../../../KoiShot
 *   KOISHOT_SOURCE=/path/to/KoiShot npm run vendor:koishot
 *
 * 用 `git archive` 而不是直接拷目录：只导出已提交的内容，不会把 build/、
 * 未跟踪文件、.git 带进来（.git 缺失时 KoiShot 的版本探测会走 fallback）。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const source = resolve(process.env.KOISHOT_SOURCE ?? join(pkgRoot, '..', '..', '..', 'KoiShot'))
const outDir = join(pkgRoot, 'native', 'vendor')
const outFile = join(outDir, 'koishot-src.tar.gz')

if (!existsSync(join(source, 'CMakeLists.txt'))) {
  console.error(`[koi-shot] 找不到 KoiShot 源码：${source}`)
  console.error('[koi-shot] 用 KOISHOT_SOURCE 指向其检出目录')
  process.exit(1)
}

const git = (args) => execFileSync('git', args, { cwd: source, maxBuffer: 512 * 1024 * 1024 })
const commit = git(['rev-parse', 'HEAD']).toString().trim()

/* --prefix 保证解压后得到 <目标>/KoiShot/，与 CI 里 KOISHOT_SOURCE 的路径一致 */
const tar = git(['archive', '--format=tar', '--prefix=KoiShot/', 'HEAD'])
mkdirSync(outDir, { recursive: true })
writeFileSync(outFile, gzipSync(tar, { level: 9 }))

/* 工作区有未提交改动时提醒：git archive 只导出 HEAD，改了一半的文件不会进去 */
const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: source }).toString().trim()
if (dirty) {
  const lines = dirty.split('\n')
  console.warn(`[koi-shot] 注意：KoiShot 工作区有 ${lines.length} 处未提交改动，未进入快照`)
  for (const line of lines.slice(0, 5)) console.warn(`  ${line}`)
}

writeFileSync(
  join(outDir, 'koishot-src.txt'),
  [
    `commit: ${commit}`,
    `generated: ${new Date().toISOString()}`,
    'tool: git archive --format=tar --prefix=KoiShot/ HEAD | gzip -9',
    'note: CI 用这份快照构建 Qt 侧动态库；更新 KoiShot 后请重跑 npm run vendor:koishot',
    '',
  ].join('\n'),
)

const kb = (gzipSync(tar, { level: 9 }).length / 1024).toFixed(0)
console.log(`[koi-shot] 快照已生成：${outFile}  ${kb} KB  @ ${commit.slice(0, 7)}`)
