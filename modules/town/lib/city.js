/**
 * 城市数据层。
 *
 * 两种形态：
 * - 有 city.json   → 七个分区的蓝汐小镇，地点从 15 个扩到 92 个。
 *
 * city.json 最终放在 api.dataDir()，数据在谁手里谁说了算：已有城市绝不覆盖。
 * 包内 data/city.json 只是一份自带底图，首次安装时由 ensureBundledCity 复制过去，
 * 之后用户改的那份为准；复制发生在 dataDir，不写模块目录（避免热重载）。
 *
 * 每个地点（spot）的 kind：
 *   room   家里的一间（房间、客厅、厨房、阳台），画在室内平面图上
 *   place  城里的一个地方（菜市场、面馆、江堤），画在分区图上
 *   area   小区（有自己的门牌结构）
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'

/**
 * 首次安装：把包内自带的 city.json 复制到 dataDir，之后以 dataDir 那份为准。
 * 返回 'seeded'（刚复制）/ 'kept'（已有城市，原样保留）/ 'skipped'（包内无城市或读不到）。
 * 关键：绝不动模块目录（会触发 3 秒热重载），也绝不覆盖 dataDir 里已有的城市。
 */
export function ensureBundledCity(dataDir, bundleDir) {
  if (!dataDir || !bundleDir) return 'skipped'
  const target = join(dataDir, 'city.json')
  if (existsSync(target)) return 'kept'
  try {
    const raw = readFileSync(join(bundleDir, 'city.json'), 'utf8')
    JSON.parse(raw)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, raw)
    return 'seeded'
  } catch {
    return 'skipped'
  }
}

/** 六个分区的走路时间表（city.json 没给时用这张兜底） */
const DEFAULT_WALKS = [
  { a: 'home', b: 'park', minutes: 4, road: '松园路' },
  { a: 'home', b: 'street', minutes: 6, road: '桥头街' },
  { a: 'home', b: 'school', minutes: 10, road: '学院路' },
  { a: 'home', b: 'river', minutes: 12, road: '沿江大道' },
  { a: 'home', b: 'mountain', minutes: 16, road: '北山路' },
  { a: 'park', b: 'street', minutes: 5, road: '松园路' },
  { a: 'park', b: 'school', minutes: 8, road: '学院路' },
  { a: 'park', b: 'river', minutes: 9, road: '河堤步道' },
  { a: 'park', b: 'mountain', minutes: 12, road: '北山路' },
  { a: 'street', b: 'school', minutes: 8, road: '学院路' },
  { a: 'street', b: 'river', minutes: 10, road: '沿江大道' },
  { a: 'street', b: 'mountain', minutes: 14, road: '北山路' },
  { a: 'school', b: 'river', minutes: 14, road: '沿江大道' },
  { a: 'school', b: 'mountain', minutes: 12, road: '北山路' },
  { a: 'river', b: 'mountain', minutes: 20, road: '沿江大道' },
]

/**
 * 读 city.json。读不到、坏了、结构不对，一律返回 null（由调用方决定怎么处理）。
 * 校验宁可严一点：一份坏的城市数据比没有城市数据难查得多。
 */
export function loadCity(dataDir) {
  if (!dataDir) return null
  let raw = null
  try {
    raw = JSON.parse(readFileSync(join(dataDir, 'city.json'), 'utf8'))
  } catch {
    return null
  }
  const bad = []
  if (!raw || typeof raw !== 'object') return null
  if (!raw.scenes || typeof raw.scenes !== 'object') bad.push('scenes')
  if (!raw.name) bad.push('name')
  for (const [id, s] of Object.entries(raw.scenes || {})) {
    if (!s.name) bad.push(`${id}.name`)
    if (!Array.isArray(s.spots) || !s.spots.length) bad.push(`${id}.spots`)
    for (const p of s.spots || []) {
      if (!p.id || !p.name) bad.push(`${id}.spot 缺 id/name`)
      if (typeof p.x !== 'number' || typeof p.y !== 'number') bad.push(`${id}.${p.id} 坐标不对`)
      if (!p.kind) p.kind = 'place'
    }
  }
  if (bad.length) return { error: bad.slice(0, 6).join('；'), name: raw.name }

  const city = {
    name: raw.name,
    note: raw.note || '',
    scenes: {},
    walks: Array.isArray(raw.walks) && raw.walks.length ? raw.walks : DEFAULT_WALKS,
    home: raw.home || null,
  }
  const shape = (p, kind) => ({
    id: p.id,
    name: p.name,
    x: p.x,
    y: p.y,
    kind: p.kind || kind,
    desc: p.desc || '',
    tags: Array.isArray(p.tags) ? p.tags : [],
    hours: Array.isArray(p.hours) ? p.hours : null,
    private: Boolean(p.private),
    homes: p.homes || null,
  })

  for (const [id, s] of Object.entries(raw.scenes)) {
    // 室内那几间（房间/客厅/厨房/阳台）并进 spots，老的作息表和工具靠这些 id 找位置。
    // 同时单独留一份 rooms，面板画室内平面图时用。
    const rooms = Array.isArray(s.interior) ? s.interior.map((p) => shape(p, 'room')) : []
    city.scenes[id] = {
      name: s.name,
      note: s.note || '',
      rooms,
      spots: [...rooms, ...s.spots.map((p) => shape(p, 'place'))],
    }
  }
  return city
}

/** 两个分区之间走多久（分钟）。同一分区是 0。查不到按 10 分钟算。 */
export function walkMinutes(city, a, b) {
  if (!a || !b || a === b) return 0
  const hits = (city.walks || []).filter(
    (w) => (w.a === a && w.b === b) || (w.a === b && w.b === a),
  )
  if (!hits.length) return 10
  return Math.min(...hits.map((w) => Number(w.minutes) || 10))
}

/** 走这条路叫什么（报给她的文案里用） */
export function walkRoad(city, a, b) {
  const hit = (city.walks || []).find(
    (w) => (w.a === a && w.b === b) || (w.a === b && w.b === a),
  )
  return hit ? hit.road || '' : ''
}

/** 从这儿能去哪儿：按分钟排序 */
export function placesFrom(city, sceneId) {
  return Object.keys(city.scenes)
    .filter((id) => id !== sceneId)
    .map((id) => ({ id, name: city.scenes[id].name, minutes: walkMinutes(city, sceneId, id) }))
    .sort((a, b) => a.minutes - b.minutes)
}

/** 门牌：松园里 3 栋 502 */
export function homeLabel(city) {
  const h = city.home
  if (!h) return ''
  return `${h.area || ''} ${h.label || ''}`.trim()
}

/** 营业时间判断。["06:00","13:00"] 是白天档，["17:00","02:00"] 跨夜 */
export function isOpen(spot, date = new Date()) {
  const h = spot && spot.hours
  if (!Array.isArray(h) || h.length < 2) return true
  const toMin = (s) => {
    const [hh, mm] = String(s).split(':').map(Number)
    return (hh || 0) * 60 + (mm || 0)
  }
  const now = date.getHours() * 60 + date.getMinutes()
  const [open, close] = [toMin(h[0]), toMin(h[1])]
  if (open === close) return true
  if (open < close) return now >= open && now < close
  return now >= open || now < close // 跨夜
}

/** 「还有 12 分钟关门」「17:00 才开门」 */
export function hoursHint(spot, date = new Date()) {
  const h = spot && spot.hours
  if (!Array.isArray(h) || h.length < 2) return ''
  return isOpen(spot, date) ? `${h[0]} 到 ${h[1]} 开着` : `不在这会儿，${h[0]} 到 ${h[1]}`
}
