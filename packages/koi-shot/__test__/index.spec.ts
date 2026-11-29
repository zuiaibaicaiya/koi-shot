import test from 'ava'

import { abort, isSupported } from '../index'

// 这里只做「绑定能加载、导出齐全、纯逻辑不崩」的冒烟。
// 真正的截屏用例必须弹浮层，不能放进单测（CI 里没有可交互的桌面）——
// 端到端放在 example/ 与文档里，由人手跑。
test('native binding loads and exports the public surface', (t) => {
  t.is(typeof isSupported, 'function')
  t.is(typeof abort, 'function')

  const info = isSupported()
  t.is(typeof info.supported, 'boolean')
  if (!info.supported) {
    t.truthy(info.reason, '不支持时必须给出原因')
  }
})

test('abort() is safe when nothing is running', (t) => {
  t.is(abort(), false)
})
