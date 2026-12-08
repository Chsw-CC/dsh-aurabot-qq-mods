// recall_history 重名回归：memory-grade 与 history-vault 都会注册这个工具名，
// 插件 buildToolsWithOwners 遇到同名会静默丢掉后加载的那个（log.debug，界面上看不出来）。
// 所以 memory-grade 必须用自己的名字。
import { test } from 'node:test'
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, '..', 'index.mjs'), 'utf8')

test('工具不叫 recall_history（会和 history-vault 撞名被丢掉）', () => {
  assert.equal(/name:\s*'recall_history'/.test(src), false, 'memory-grade 不能再叫 recall_history')
})

test('工具叫 recall_chatlog，且提示词里的名字同步改了', () => {
  assert.equal(/name:\s*'recall_chatlog'/.test(src), true, '缺少 recall_chatlog 注册')
  // 规则文案里写的名字必须和真注册的一致，否则她照着一个不存在的名字去调
  assert.equal(src.includes('历史记录工具 recall_chatlog'), true, '规则文案没跟着改名')
  assert.equal(src.includes('历史记录工具 recall_history'), false)
})
