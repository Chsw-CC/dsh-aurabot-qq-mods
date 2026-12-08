/**
 * 把插件记忆库同步进咱们自己的总库（2026-11-21 第一步）
 *
 * 干什么：
 *   以「只读」方式打开插件的 memory.sqlite，把 items / kv / meta 抄进咱们的库。
 *   插件那边一个字都不改，抄完它照样用。
 *
 * 抄哪些：
 *   items          —— 全部（连已下架的也抄，下架信息在 json 的 invalidAt 里）
 *   kv             —— 全部（profiles 人物档案、relations 关系、styles 说话方式都在里面）
 *   meta           —— 全部
 *   memory_links   —— 不抄。它是按人查的索引，模块有了 about 字段就够用，
 *                     等真接管那天再考虑。
 *
 * 怎么判断新老：
 *   按 id 对比。插件有、我们没有 → 抄进来
 *             两边都有、但插件那边的 json 变了 → 覆盖成插件的
 *             我们没有的 id 不删（那是模块自己攒的，比如抖音、热榜那些）
 *
 * 什么时候跑：
 *   1. 模块启动后过一会儿自动跑一次
 *   2. 之后每小时跑一次（增量）
 *   3. 也能手动调 POST /sync/run
 */

import { DatabaseSync } from 'node:sqlite'
import { readFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

import { findPluginDb } from './wrap.mjs'
export { findPluginDb }

/**
 * 把这几个「用着用着会变」的字段抹掉，用来比较内容有没有变。
 *
 * 为什么：hits（被读写多少次）、hitDays（多少天用过）、lastHit（最后一次用）这三个，
 * 插件和模块各算各的，差一两个很正常。带着它们比，会误判成「内容变了」，
 * 每次同步都把这几条重写一遍，纯属白费力气。
 *
 * 做法：比较前先把这几个字段从对象里摘掉，序列化后再比。
 * 写进去的还是原样的插件数据（计数也照抄），只是「要不要写」这个判断不看它们。
 */
function normalizeForCompare(jsonStr) {
  try {
    const d = JSON.parse(jsonStr)
    delete d.hits
    delete d.hitDays
    delete d.lastHit
    delete d._lastHitDay
    return JSON.stringify(d)
  } catch {
    return jsonStr
  }
}

/**
 * 同步一次。
 *
 * @param {object} opts
 * @param {string} opts.pluginDb 插件库路径
 * @param {object} opts.store 模块的 store（要有文件路径和写能力）
 * @param {string} opts.targetDb 咱们的库路径
 * @param {object} [opts.log]
 * @returns {{ ok: boolean, added: number, updated: number, total: number, message?: string }}
 */
/**
 * JSON 后端：把插件 sqlite 里的条目按 id 合并进模块的 JSON 库。
 * 只读打开插件库，不动它一个字。
 */
function syncIntoJsonStore({ pluginDb, store, log }) {
  let src
  try {
    src = new DatabaseSync(pluginDb, { readOnly: true })
  } catch (error) {
    return { ok: false, added: 0, updated: 0, total: 0, message: '打不开插件库：' + error.message }
  }
  try {
    const items = []
    for (const r of src.prepare('SELECT id, json FROM items').all()) {
      try {
        items.push(JSON.parse(String(r.json)))
      } catch {
        /* 坏行跳过 */
      }
    }
    const st = store.importItems(items)
    if (st.added || st.updated) {
      log?.info?.(`[memory-grade] JSON 库已从插件库同步：新增 ${st.added}，更新 ${st.updated}，共 ${st.total}`)
    }
    return { ok: true, added: st.added, updated: st.updated, total: st.total, message: '已合并进 JSON 库（' + st.added + ' 新增）' }
  } catch (error) {
    return { ok: false, added: 0, updated: 0, total: 0, message: '同步 JSON 库失败：' + error.message }
  } finally {
    try {
      src.close()
    } catch {
      /* 关不掉也算了 */
    }
  }
}

export function syncFromPlugin({ pluginDb, targetDb, store, log } = {}) {
  if (!pluginDb || !targetDb) return { ok: false, added: 0, updated: 0, total: 0, message: '没给路径' }

  // 2026-11-27 修：JSON 后端下 targetDb 是 memory.json，被当 sqlite 打开会报
  // "file is not a database"。同步功能是给 sqlite 后端用的，JSON 后端跳过即可。
  // 用文件头判断：sqlite 文件头是 "SQLite format 3\0"，JSON 不是。
  // 2026-12-08 修：先判断目标库到底是不是 sqlite。
  // 原来只看文件头，而 memory.json 还没落盘（空库）时 readFileSync 会抛 ENOENT，
  // 被 catch 吞掉后直接落到 sqlite 分支——于是在 memory.json 路径上生成一个 sqlite 文件，
  // 把 JSON 库整个盖丏。现在：文件不存在 = 还没数据，也当 JSON 路。
  let isSqliteTarget = false
  try {
    const head = readFileSync(targetDb).subarray(0, 16).toString('latin1')
    isSqliteTarget = head.startsWith('SQLite format 3')
  } catch {
    isSqliteTarget = false
  }
  if (!isSqliteTarget) {
    // JSON 后端：以前直接跳过，结果插件那边 831 条、模块这边 0 条，召回全空；
    // 而且每 30 分钟打一条 warn。现在改成按 id 合并进 JSON store。
    if (!store || typeof store.importItems !== 'function') {
      return { ok: false, added: 0, updated: 0, total: 0, message: '目标库不是 sqlite，store 也没提供 importItems' }
    }
    return syncIntoJsonStore({ pluginDb, store, log })
  }

  let src
  try {
    // 只读打开，绝不改插件的库
    src = new DatabaseSync(pluginDb, { readOnly: true })
  } catch (error) {
    return { ok: false, added: 0, updated: 0, total: 0, message: '打不开插件库：' + error.message }
  }

  let dst
  let added = 0
  let updated = 0
  let unchanged = 0

  try {
    // 先把插件那边的东西全读出来（读的时候还开着源连接）
    const srcItems = []
    try {
      for (const r of src.prepare('SELECT id, json FROM items').all()) {
        srcItems.push({ id: String(r.id), json: String(r.json) })
      }
    } catch (error) {
      return { ok: false, added: 0, updated: 0, total: 0, message: '读插件 items 失败：' + error.message }
    }

    const srcKv = []
    try {
      for (const r of src.prepare('SELECT key, json FROM kv').all()) srcKv.push({ key: String(r.key), json: String(r.json) })
    } catch {
      /* 没 kv 表就算了 */
    }

    const srcMeta = []
    try {
      for (const r of src.prepare('SELECT key, json FROM meta').all()) srcMeta.push({ key: String(r.key), json: String(r.json) })
    } catch {
      /* 没 meta 表就算了 */
    }

    // 源库读完，关掉，别占着文件
    try {
      src.close()
    } catch {}
    src = null

    // 打开咱们的库
    dst = new DatabaseSync(targetDb)
    dst.exec('PRAGMA journal_mode = WAL')
    dst.exec('PRAGMA busy_timeout = 5000')

    // 确保表在
    dst.exec(`
      CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS gists (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, json TEXT NOT NULL);
    `)

    // 现有 id → json 快照，用来判断要不要覆盖
    const existing = new Map()
    for (const r of dst.prepare('SELECT id, json FROM items').all()) existing.set(String(r.id), String(r.json))

    dst.exec('BEGIN IMMEDIATE')
    try {
      const put = dst.prepare('INSERT INTO items (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json')
      for (const it of srcItems) {
        const old = existing.get(it.id)
        if (old === undefined) {
          // 新的一条，直接抄
          put.run(it.id, it.json)
          added++
        } else if (normalizeForCompare(old) !== normalizeForCompare(it.json)) {
          // 内容真的变了才写
          put.run(it.id, it.json)
          updated++
        } else {
          unchanged++
        }
      }

      if (srcKv.length) {
        const putKv = dst.prepare('INSERT INTO kv (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json')
        for (const r of srcKv) putKv.run(r.key, r.json)
      }
      if (srcMeta.length) {
        const putMeta = dst.prepare('INSERT INTO meta (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json')
        for (const r of srcMeta) putMeta.run(r.key, r.json)
      }

      dst.exec('COMMIT')
    } catch (error) {
      try {
        dst.exec('ROLLBACK')
      } catch {}
      return { ok: false, added: 0, updated: 0, total: 0, message: '写入失败：' + error.message }
    }

    const total = Number(dst.prepare('SELECT COUNT(*) AS n FROM items').get()?.n) || 0
    log?.info?.(
      '[memory-grade] 同步插件记忆：新增 ' + added + '，更新 ' + updated + '，没变 ' + unchanged + '，总库现在 ' + total + ' 条',
    )
    return { ok: true, added, updated, unchanged, total }
  } catch (error) {
    return { ok: false, added: 0, updated: 0, total: 0, message: error.message }
  } finally {
    try {
      src?.close()
    } catch {}
    try {
      dst?.close()
    } catch {}
  }
}

/**
 * 对标插件总库的对账删除（2026-11-29 加，issue #357 收尾）
 *
 * 只删同时满足这几条的，宁可少删绝不误删：
 *   1. 模块库里有、插件库里已经没有（孤儿）
 *   2. source 是当初从插件库同步来的镜像：session / auto / tool
 *      ——模块自产的 abstract / knowledge / absorb / digest 一律不碰
 *   3. session 还要带 invalidAt 或 archivedAt（已下架/归档）；
 *      auto / tool 是直接被插件清掉的镜像，没有失效标记，插件库没了就跟着删。
 * 置顶的（pin）也不删。
 *
 * apply=true 才真删；删之前整条写进 dropped-*.jsonl 归档，随时能恢复。
 * dry（默认）只统计、一个字不改。
 *
 * @param {object} opts
 * @param {string} opts.pluginDb 插件库路径（只读）
 * @param {string} opts.targetDb 咱们的库路径
 * @param {boolean} [opts.apply] true 才真删，默认 false 只预览
 * @param {string} [opts.archiveDir] 归档文件放哪，给了才写归档
 * @param {object} [opts.log]
 */
export function reconcileDelete({ pluginDb, targetDb, apply = false, archiveDir = '', log } = {}) {
  let src
  try {
    src = new DatabaseSync(pluginDb, { readOnly: true })
  } catch (error) {
    return { ok: false, message: '打不开插件库：' + error.message, matches: 0, removed: 0 }
  }
  // 插件库里的 id 集合
  const pluginIds = new Set()
  try {
    for (const r of src.prepare('SELECT id FROM items').all()) pluginIds.add(String(r.id))
  } catch (error) {
    try { src.close() } catch {}
    return { ok: false, message: '读插件库 id 失败：' + error.message, matches: 0, removed: 0 }
  }
  try { src.close() } catch {}
  src = null

  let dst
  try {
    dst = new DatabaseSync(targetDb)
    // 先只读地找出该删的，攒起来
    const candidates = []
    for (const r of dst.prepare('SELECT id, json FROM items').all()) {
      const id = String(r.id)
      if (pluginIds.has(id)) continue
      let o
      try { o = JSON.parse(String(r.json)) } catch { continue }
      const source = String(o.source || '')
      // 只认当初从插件库同步来的镜像来源；模块自产的一律不碰。
      if (!(source === 'session' || source === 'auto' || source === 'tool')) continue
      // session 要保持原口径（已下架/归档才删）；auto/tool 是直接被清的镜像，不需要失效标记。
      if (source === 'session' && !(o.invalidAt || o.archivedAt)) continue
      if (o.pin) continue
      candidates.push({ id, json: String(r.json) })
    }

    const result = { ok: true, matches: candidates.length, removed: 0, archive: '', dry: !apply }
    if (!apply || candidates.length === 0) {
      result.removed = 0
      return result
    }

    // 真删：先写归档，再在一个事务里删。归档失败就不删（保命）。
    if (archiveDir) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const archive = join(archiveDir, 'dropped-' + stamp + '.jsonl')
      const lines = candidates.map((c) => JSON.stringify({ id: c.id, at: Date.now(), item: c.json })).join('\n') + '\n'
      appendFileSync(archive, lines, 'utf8')
      result.archive = archive
    }
    dst.exec('BEGIN IMMEDIATE')
    try {
      const del = dst.prepare('DELETE FROM items WHERE id = ?')
      for (const c of candidates) del.run(c.id)
      dst.exec('COMMIT')
      result.removed = candidates.length
    } catch (error) {
      try { dst.exec('ROLLBACK') } catch {}
      return { ok: false, message: '删除事务失败：' + error.message, matches: candidates.length, removed: 0 }
    }
    log?.info?.('[memory-grade] 对账删除：清了 ' + result.removed + ' 条，归档 ' + (result.archive || '无'))
    return result
  } catch (error) {
    return { ok: false, message: error.message, matches: 0, removed: 0 }
  } finally {
    try { dst?.close() } catch {}
  }
}
