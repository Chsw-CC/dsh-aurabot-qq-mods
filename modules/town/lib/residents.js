/**
 * 后来搬进蓝汐小镇的人。
 *
 * 为什么要有这一层：
 * 内置的 11 个人是写死在 npcs.js 里的常量，改一次得改代码、传一次文件。
 * 但「世界里多了一个人」这件事本身应该是活的——她可能在公园撞见一个没见过的老太太，
 * 也可能在聊天里提到「我们班转来一个新同学」。这些人都该真的存在于世界里，
 * 而不是说完就没了。
 *
 * 做法：
 * - 动态居民存 api.dataDir()/residents.json（跟 world.json 分开，重置世界不会丢人）。
 * - 启动时 register() 把它们塞进 NPCS（同一个数组引用），world.js / talk.js / bond.js 全都不用改。
 * - 模型只填「名字 / 身份 / 多大 / 什么人 / 常在哪 / 什么时候在」，
 *   坐标、颜色、日程结构、兜底台词由这里生成——让模型少写一点，出错面就小一点。
 *
 * 三道闸（防止世界被人塞爆）：
 * 1. 总数上限 12 个动态居民；
 * 2. 一天最多新增 1 个；
 * 3. 家里不许加人——那是她和主人的家，不是旅馆。
 */

import { SCENES, findSpot } from './scenes.js'
import { hash } from './util.js'

export const LIMIT = 12
export const PER_DAY = 1

const COLORS = ['#f0a8a8', '#a8c8f0', '#f0d0a0', '#b8e0b8', '#d8b0e8', '#e8c8a0', '#a0d8d8', '#e8b8c8']

/** 没写时段时按身份给一套默认的（都是"人会在的时候"，不会凌晨三点站公园里） */
const KIND_HOURS = {
  elder: '9-11,15-17',
  adult: '8-11,17-20',
  kid: '16-18',
  student: '8-12',
  animal: '7-20',
}

const KIND_LINES = {
  elder: ['（慢慢点了点头）', '人老了，腿脚不利索。', '这天儿，说变就变。'],
  adult: ['哎，你好啊。', '这天儿真够呛。', '（手上还忙着）'],
  kid: ['你是谁呀？', '（跑开了）', '我知道一个秘密，不告诉你。'],
  student: ['（抱着书）嗯……你好。', '下节课是什么来着？', '（笑了一下，没说话）'],
  animal: ['（看了你一眼）', '（凑过来嗅了嗅）', '（尾巴晃了一下）'],
}

/**
 * 把 "18-20" / "18:30-20:00" / "9-11,15-17" 解析成 [{from,to}]
 * 解析不了就返回 null，交给调用方拒绝——不猜。
 */
export function parseHours(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  const out = []
  for (const piece of raw.split(/[,，、;/\s]+/)) {
    const m = piece.match(/^(\d{1,2})(?::(\d{2}))?\s*[-~到至]\s*(\d{1,2})(?::(\d{2}))?$/)
    if (!m) return null
    const from = Number(m[1]) + Number(m[2] || 0) / 60
    const to = Number(m[3]) + Number(m[4] || 0) / 60
    if (!(from >= 0 && to <= 24 && to - from >= 0.5)) return null
    out.push({ from, to })
  }
  return out.length ? out : null
}

/** 从「常在哪」+「什么时候在」拼出日程 */
export function buildRoutine({ place, spot, hours, kind }) {
  const scene = SCENES[place]
  if (!scene) return null
  const fallback = spot || (scene.spots[0] || {}).id || ''
  const given = String(hours || '').trim()
  // 显式给了时段就按给的来；写错了直接判失败，别偷偷换成默认——
  // 不然她会以为「说好 13 点在学校」，去了发现没人。
  const segs = given ? parseHours(given) : parseHours(KIND_HOURS[kind] || KIND_HOURS.adult)
  if (!segs) return null

  let picked = segs
  if (place === 'school') {
    // 学校只有上午有人：她 12 点就放学了，别人下午也不该留在学校
    picked = segs
      .map((s) => ({ from: Math.max(8, s.from), to: Math.min(12, s.to) }))
      .filter((r) => r.to - r.from >= 0.5)
    if (!picked.length) return null
  }

  const routine = picked.map((s) => ({ from: s.from, to: s.to, scene: place, spot: fallback }))
  // 小孩平日要上学，白天公园里不该有他们
  if (kind === 'kid') for (const r of routine) r.days = 'weekday'
  return routine
}

/** 名字 → 稳定 id。同名不会重复入住（前面已拦），这里只保证同一名字每次算出来一样。 */
export function idOf(name) {
  return 'x' + (hash(String(name || '')) % 1679616).toString(36)
}

export function sameName(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase()
}

/**
 * 校验并组装一个居民。
 * @param spec 模型/面板给的原始字段
 * @param known 现有的全部 NPC（含内置），用来判重名和腾颜色
 * @returns { ok, npc?, err? }
 */
export function makeResident(spec, known = []) {
  const name = String(spec.name || '').trim()
  const role = String(spec.role || '').trim()
  const about = String((spec.about || spec.persona || '')).trim()
  const age = Number(spec.age) || 0
  const kind = ['elder', 'adult', 'kid', 'student', 'animal'].includes(spec.kind) ? spec.kind : 'adult'
  const place = String(spec.place || 'park').trim()

  if (name.length < 1 || name.length > 8) return { ok: false, err: '名字要 1 到 8 个字' }
  if (role.length < 2 || role.length > 16) return { ok: false, err: '身份要写清楚一点，2 到 16 个字（比如「公园里跳广场舞的」）' }
  if (about.length < 12) return { ok: false, err: '介绍太短了，至少写十二个字：多大年纪、做什么的、什么脾气、说话什么调' }
  if (name.length <= 1 && kind !== 'animal') return { ok: false, err: '名字再具体点' }

  if (!SCENES[place]) return { ok: false, err: '现在能加人的地方：park（公园）、school（学校）、amusement（游乐园）' }
  if (place === 'home') return { ok: false, err: '家里不能加人——家里只有她和主人' }

  if (known.some((n) => sameName(n.name, name))) return { ok: false, err: `已经有个叫「${name}」的人了` }
  if (known.some((n) => n.id === idOf(name))) return { ok: false, err: `「${name}」已经在世界里了` }

  const spot = String(spec.spot || '').trim()
  if (spot && !findSpot(place, spot)) {
    const list = (SCENES[place].spots || []).map((p) => `${p.id}（${p.name}）`).join('、')
    return { ok: false, err: `这个场景没有「${spot}」这个位置。能选：${list}` }
  }

  const routine = buildRoutine({ place, spot, hours: spec.hours, kind })
  if (!routine) return { ok: false, err: '时段写法不对，或者这个时段没人会在那儿。写成 18-20 这样，或者干脆不写' }

  const id = idOf(name)
  const color = COLORS[Math.abs(hash(id)) % COLORS.length]
  const used = new Set(known.map((n) => n.color))
  const finalColor = used.has(color) ? COLORS[(COLORS.indexOf(color) + 1 + Math.abs(hash(name)) % 3) % COLORS.length] : color

  const who = [
    `你叫${name}${age ? `，${age} 岁` : ''}，${role}。`,
    about,
    '你住在这个小区，日子过得跟大多数人一样。',
  ].join('')

  const lines = Array.isArray(spec.lines) && spec.lines.length
    ? spec.lines.map((x) => String(x).trim()).filter(Boolean).slice(0, 4)
    : (KIND_LINES[kind] || KIND_LINES.adult).slice()

  const npc = {
    id,
    name,
    role,
    color: finalColor,
    tone: '',
    persona: who,
    likes: '',
    kind,
    animal: kind === 'animal',
    extra: true,
    addedAt: Date.now(),
    routine,
    lines,
  }
  // 常在公园的人，下雨下雪就不来了（除非是看门人那类，这里不开放）
  if (place === 'park') npc.awayInRain = ['park']
  return { ok: true, npc }
}

/**
 * 把存档里的居民塞进 NPCS。
 * 幂等：同一个 id 已经在里面就跳过（模块热重载会重复调用）。
 */
export function register(list, NPCS) {
  let added = 0
  for (const item of list || []) {
    if (!item || !item.id || !item.name) continue
    if (NPCS.some((n) => n.id === item.id)) continue
    NPCS.push({
      ...item,
      extra: true,
      persona: item.persona || item.about || '',
      lines: Array.isArray(item.lines) && item.lines.length ? item.lines : (KIND_LINES[item.kind] || KIND_LINES.adult).slice(),
      routine: Array.isArray(item.routine) ? item.routine : [],
    })
    added++
  }
  return added
}

/** 从 NPCS 里挑出动态居民（给存档和面板用） */
export function extrasOf(NPCS) {
  return NPCS.filter((n) => n.extra)
}

/** 落盘用的精简结构（不带函数，不带运行时字段） */
export function toStore(npc) {
  return {
    id: npc.id,
    name: npc.name,
    role: npc.role,
    color: npc.color,
    kind: npc.kind || 'adult',
    animal: Boolean(npc.animal),
    persona: npc.persona,
    tone: npc.tone || '',
    likes: npc.likes || '',
    routine: npc.routine || [],
    lines: npc.lines || [],
    awayInRain: npc.awayInRain || [],
    addedAt: Number(npc.addedAt) || 0,
    note: npc.note || '',
  }
}

/** 今天还能不能加人 */
export function canAddToday(stats, now = Date.now()) {
  const key = new Date(now).toISOString().slice(0, 10)
  if (!stats || stats.day !== key) return { ok: true, left: PER_DAY }
  const n = Number(stats.n) || 0
  return { ok: n < PER_DAY, left: Math.max(0, PER_DAY - n), n }
}

export function bumpStats(stats, now = Date.now()) {
  const key = new Date(now).toISOString().slice(0, 10)
  const out = stats && stats.day === key ? { ...stats } : { day: key, n: 0 }
  out.n = (Number(out.n) || 0) + 1
  out.lastAt = now
  return out
}
