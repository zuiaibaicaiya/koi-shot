/**
 * 给 @napi-rs/cli 的 executeProcessIncarnationCommand 加 spawn 兜底。
 *
 * 背景：napi build 收尾时为了拿到跨进程文件锁，会 spawn `reg.exe` 读取 MachineGuid。
 * 本机安全中心的程序黑名单把 reg.exe 拦掉，进程创建直接同步抛 EPERM，而 CLI 只处理了
 * 回调里的错误、没处理同步抛错，于是整个 build 以 `Internal Error: spawn EPERM` 中断
 * （此时 Rust 其实已经编译完成，只是 .node 没被拷到包根）。
 *
 * 这里给该函数包一层 try/catch：读不到机器标识时返回 null，CLI 会自行跳过文件锁并打一条
 * warning，构建正常完成。脚本幂等，重复执行不会叠加改动；若之后把 reg.exe 移出黑名单，
 * 这个补丁也无害（catch 永不触发）。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const MARKER = '/* koi-shot-spawn-guard */'
const SIGNATURE = 'function executeProcessIncarnationCommand(command, args, env = process.env) {'
const PROMISE_OPEN = 'return new Promise((resolveCommand) => {'
const TAIL = '\n\t\t});\n\t});\n}'
const TAIL_PATCHED = '\n\t\t});\n\t\t} catch {\n\t\t\tresolveCommand(null);\n\t\t}\n\t});\n}'

function resolveCliEntry() {
  try {
    const require = createRequire(import.meta.url)
    return join(dirname(require.resolve('@napi-rs/cli/package.json')), 'dist', 'cli.js')
  } catch {
    return join(process.cwd(), 'node_modules', '@napi-rs', 'cli', 'dist', 'cli.js')
  }
}

const cliPath = resolveCliEntry()

if (!existsSync(cliPath)) {
  console.log('[patch-napi-cli] 未找到 @napi-rs/cli，跳过')
  process.exit(0)
}

const source = readFileSync(cliPath, 'utf8')

if (source.includes(MARKER)) {
  console.log('[patch-napi-cli] 已打过补丁，跳过')
  process.exit(0)
}

const start = source.indexOf(SIGNATURE)
const tailAt = start === -1 ? -1 : source.indexOf(TAIL, start)
const promiseAt = start === -1 ? -1 : source.indexOf(PROMISE_OPEN, start)

if (start === -1 || tailAt === -1 || promiseAt === -1) {
  console.warn('[patch-napi-cli] 未匹配到目标函数，CLI 结构可能已变化，跳过')
  process.exit(0)
}

// 先改尾部（位置在 promise 之后，不会影响前面的偏移），再插入 try。
let patched = source.slice(0, tailAt) + TAIL_PATCHED + source.slice(tailAt + TAIL.length)
patched =
  patched.slice(0, promiseAt) +
  `${PROMISE_OPEN} ${MARKER}\n\t\ttry {` +
  patched.slice(promiseAt + PROMISE_OPEN.length)

writeFileSync(cliPath, patched)
console.log('[patch-napi-cli] 已为 @napi-rs/cli 加上 spawn EPERM 兜底')
