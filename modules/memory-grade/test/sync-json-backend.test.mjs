// JSON 后端同步回归（issue：模块默认 storage='json'，同步永远跳过）
//
// 以前的毛病：syncFromPlugin 看到 targetDb 不是 sqlite 就直接 return {ok:false}。
// 结果插件那边几千条记忆、模块这边 0 条，召回一直是空的，
// 而且每 30 分钟往日志里写一条「目标库不是 sqlite（JSON 后端），跳过同步」。
import { test } from 'node:test'
import assert from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const { syncFromPlugin } = await import(pathToFileURL(join(here, '..', 'lib', 'sync-plugin.mjs')).href)
const { openStore } = await import(pathToFileURL(join(here, '..', 'lib', 'store.mjs')).href)

const quiet = { info() {}, warn() {} }

/** 临时目录 + 一个只读用的插件库（就 items 表）。 */
function sandbox(items) {
  const dir = mkdtempSync(join(tmpdir(), 'mgsync-'))
  const pluginDb = join(dir, 'plugin.sqlite')
  const db = new DatabaseSync(pluginDb)
  db.exec('CREATE TABLE items(id TEXT PRIMARY KEY, json TEXT NOT NULL)')
  const put = db.prepare('INSERT INTO items(id,json) VALUES(?,?)')
  for (const it of items) put.run(String(it.id), JSON.stringify(it))
  db.close()
  const dataDir = join(dir, 'mod')
  const store = openStore(dataDir)
  const cleanup = () => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch {} }
  return { dir, pluginDb, store, cleanup }
}

const item = (id, text, at = 1000) => ({ id, text, tags: [], importance: 0.5, at, cls: 'internal' })

test('JSON 后端：不报错，真的把插件记忆合并进来', () => {
  const s = sandbox([item('a', '她喜欢白米饭'), item('b', '昨天去了医院', 2000)])
  try {
    assert.equal(s.store.stats().total, 0, '起始应为空')
    const r = syncFromPlugin({ pluginDb: s.pluginDb, targetDb: s.store.file, store: s.store, log: quiet })
    assert.equal(r.ok, true, 'JSON 后端不该再返回 ok:false')
    assert.equal(r.added, 2)
    assert.equal(s.store.stats().total, 2)
    // 关键：召回能查到东西了
    assert.ok(s.store.search('白米饭', { limit: 5 }).length > 0, '召回仍是空的')
  } finally { s.cleanup() }
})

test('JSON 后端：重复同步幂等，不翻倍也不重排', () => {
  const s = sandbox([item('a', '一'), item('b', '二', 2000)])
  try {
    syncFromPlugin({ pluginDb: s.pluginDb, targetDb: s.store.file, store: s.store, log: quiet })
    const firstOrder = readFileSync(s.store.file, 'utf8')
    const r2 = syncFromPlugin({ pluginDb: s.pluginDb, targetDb: s.store.file, store: s.store, log: quiet })
    assert.equal(r2.added, 0)
    assert.equal(r2.updated, 0)
    assert.equal(s.store.stats().total, 2)
    assert.equal(readFileSync(s.store.file, 'utf8'), firstOrder, '内容没变就不该改写文件')
  } finally { s.cleanup() }
})

test('JSON 后端：插件那边改了内容要同步过来', () => {
  const s = sandbox([item('a', '旧的说法')])
  try {
    syncFromPlugin({ pluginDb: s.pluginDb, targetDb: s.store.file, store: s.store, log: quiet })
    // 插件库里换掉正文，模拟用户在插件面板上改了
    const db = new DatabaseSync(s.pluginDb)
    db.prepare('UPDATE items SET json=? WHERE id=?').run(JSON.stringify(item('a', '新的说法')), 'a')
    db.close()
    const r = syncFromPlugin({ pluginDb: s.pluginDb, targetDb: s.store.file, store: s.store, log: quiet })
    assert.equal(r.updated, 1)
    assert.equal(s.store.get('a').text, '新的说法')
  } finally { s.cleanup() }
})

test('memory.json 还没落盘时也必须走 JSON 路，不能在那条路径上生成 sqlite 文件', () => {
  const s = sandbox([item('a', '一')])
  try {
    // 全新库：memory.json 并不存在，此时按文件头判断会抛 ENOENT，
    // 老代码被 catch 吞掉后落到 sqlite 分支，会在 memory.json 这个路径上写一个 sqlite 文件把 JSON 库盖掉。
    assert.equal(existsSync(s.store.file), false, '前置条件：文件还不存在')
    const r = syncFromPlugin({ pluginDb: s.pluginDb, targetDb: s.store.file, store: s.store, log: quiet })
    assert.equal(r.ok, true)
    const head = readFileSync(s.store.file).subarray(0, 15).toString('latin1')
    assert.notEqual(head, 'SQLite format 3', 'memory.json 被写成 sqlite 了')
    assert.equal(JSON.parse(readFileSync(s.store.file, 'utf8')).items.length, 1)
  } finally { s.cleanup() }
})

test('store 没提供 importItems 时给出明确原因，而不是静默跳过', () => {
  const s = sandbox([item('a', '一')])
  try {
    const bare = { file: s.store.file }
    const r = syncFromPlugin({ pluginDb: s.pluginDb, targetDb: s.store.file, store: bare, log: quiet })
    assert.equal(r.ok, false)
    assert.match(r.message, /importItems/)
  } finally { s.cleanup() }
})
