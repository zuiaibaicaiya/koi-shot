#!/usr/bin/env node
/**
 * 把 KoiShot 源码放到 $GITHUB_WORKSPACE/KoiShot，供后续 Qt 构建使用。
 *
 * 为什么用 Node 而不是 workflow 里的 bash：
 *   Windows runner 上 `tar -C "D:\a\..."` 与 `$PWD` 的 MSYS 路径转换会打架，
 *   实测 win32 那条链在 bash 里连快照都没解出来（Linux/mac 却正常）。
 *   Node 只处理绝对路径，三平台行为一致，失败时还能给出可读原因。
 *
 * 来源优先级：
 *   1. 环境变量 KOISHOT_REPO（GitHub 镜像；可带或不带 .git）
 *   2. Gitee 上游 —— 实测 GitHub runner（境外）拿不到，仅为本地/自建 runner 保留
 *   3. 仓库内快照 native/vendor/koishot-src.tar.gz ← CI 实际走的这条
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workspace = process.env.GITHUB_WORKSPACE ?? resolve(pkgRoot, '..', '..')
const target = join(workspace, 'KoiShot')
const marker = join(target, 'CMakeLists.txt')

const ok = () => existsSync(marker)

/**
 * 是否可用写成 step output，而不是靠步骤的 success/failure。
 *
 * 原先用 `continue-on-error` + `steps.koi.outcome`，但 GitHub 上「前一步失败」
 * 会让后续步骤被跳过 —— 一个只为打印信息的 Report 步骤在 Windows 上用 pwsh
 * 跑 grep（不存在）失败，结果把 Install Qt 整条链挡掉了，表现成「源码没取到」。
 * 现在本脚本永远 exit 0，可用性只看这个 output，判据单一。
 */
function setAvailable(value) {
  const file = process.env.GITHUB_OUTPUT
  if (file) appendFileSync(file, `available=${value}\n`)
}

if (ok()) {
  console.log('[koi-shot] KoiShot 源码已就位，跳过获取')
  setAvailable('true')
  process.exit(0)
}

const cloneSources = []
if (process.env.KOISHOT_REPO) {
  const repo = process.env.KOISHOT_REPO
  cloneSources.push(/^[a-z]+:\/\//i.test(repo) ? repo : `https://github.com/${repo}.git`)
}
cloneSources.push('https://gitee.com/zuiaibaicaiya/KoiShot.git')

for (const url of cloneSources) {
  console.log(`[koi-shot] 尝试 git clone ${url}`)
  try {
    execFileSync('git', ['clone', '--depth', '1', url, target], {
      stdio: 'inherit',
      // 慢连接自动放弃：Gitee 从境外连会挂很久
      env: { ...process.env, GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '20' },
    })
    if (ok()) {
      console.log(`[koi-shot] 源码来自 ${url}`)
      setAvailable('true')
      process.exit(0)
    }
  } catch {
    console.log(`[koi-shot] clone 失败：${url}`)
  }
  rmSync(target, { recursive: true, force: true })
}

/* 兜底：仓库内快照。tar 走系统自带的（Windows 10+ 的 bsdtar 也支持 -xzf / -C） */
const snapshot = join(pkgRoot, 'native', 'vendor', 'koishot-src.tar.gz')
if (existsSync(snapshot)) {
  console.log(`[koi-shot] 解压仓库内快照 ${snapshot}`)
  try {
    execFileSync('tar', ['-xzf', snapshot, '-C', workspace], { stdio: 'inherit' })
  } catch (error) {
    console.error(`[koi-shot] tar 解压失败：${error.message.split('\n')[0]}`)
  }
  if (ok()) {
    console.log('[koi-shot] 源码来自仓库内快照')
    setAvailable('true')
    process.exit(0)
  }
  console.error('[koi-shot] 快照已解压，但仍找不到 KoiShot/CMakeLists.txt')
}

/* 不是 fail-fast：只出 .node 也是合法产物，所以这里仍然 exit 0，
   由 available=false 让依赖它的步骤自己跳过。::warning:: 会成为 check-run
   annotation —— 公开仓库的 job 日志匿名读不到，annotation 是唯一可见通道。 */
console.log('::warning title=KoiShot 源码不可用::clone 与快照都失败，本次只出 .node')
setAvailable('false')
process.exit(0)
