/**
 * 场景视图。
 *
 * SCENES 是一个**可变对象**：模块启动时按城市数据填一遍（applyCity），
 * 城市数据来自包内自带的 data/city.json（蓝汐小镇）。所有调用方（world / npcs / residents / 自检）
 * 都持有同一个引用，所以填一次就够，不用改任何 import。
 *
 * 每个 spot 的 kind：
 *   room  家里的一间（画在室内平面图）
 *   place 城里的一个地方（画在分区图）
 *   area  小区
 */

import { fileURLToPath } from 'node:url'

import { loadCity } from './city.js'

export const SCENES = {}

/** 当前生效的城市数据（walks、home、name 在里面） */
let ACTIVE = null

export function activeCity() {
  return ACTIVE
}

/** 用一份城市数据填满 SCENES（幂等：先清空再填）。必须给一份有效城市 */
export function applyCity(city) {
  if (!city || !city.scenes) throw new Error('蓝汐小镇：applyCity 需要一份有效城市数据')
  const src = city
  ACTIVE = src
  for (const key of Object.keys(SCENES)) delete SCENES[key]
  for (const [id, sc] of Object.entries(src.scenes)) {
    SCENES[id] = {
      name: sc.name,
      note: sc.note || '',
      rooms: sc.rooms || sc.spots.filter((p) => p.kind === 'room'),
      spots: sc.spots || [],
      props: [],
    }
  }
  return src
}

/** 模块加载即用包内城市初始化；蓝汐小镇是唯一正式城市 */
function bundledCity() {
  const dir = fileURLToPath(new URL('../data', import.meta.url))
  const city = loadCity(dir)
  if (!city || city.error) throw new Error('蓝汐小镇：包内城市数据不可用 —— ' + (city && city.error || '读不到'))
  return city
}
applyCity(bundledCity())

/** 名字 → 场景 id 的松散匹配，方便她/主人说「回家」「去老街」 */
export const SCENE_ALIAS = {
  home: ['家', '回家', '家里', '屋', '房子', '房间', '小区', '松园', 'home', 'house'],
  park: ['公园', '园子', 'park', '外面', '散步', '河滨'],
  school: ['学校', '校', '上课', 'school', '教室', '学院', '大学'],
  street: ['老街', '街', '市集', '夜市', 'street', '老城', '商店'],
  river: ['江', '江堤', '河边', '堤', '码头', 'river', '水边'],
  mountain: ['山', '北山', '爬山', '庙', 'mountain', '登山'],
  amusement: ['游乐园', '乐园', '游乐场', 'amusement', '摩天轮', '过山车', '旋转木马'],
}

export function findScene(text) {
  const t = String(text || '').trim().toLowerCase()
  if (!t) return null
  if (SCENES[t]) return t
  // 先按名字精确匹配（「老街」这种两字的容易被 includes 抢走）
  for (const [id, sc] of Object.entries(SCENES)) {
    if (sc.name === t) return id
  }
  for (const [id, words] of Object.entries(SCENE_ALIAS)) {
    if (!SCENES[id]) continue
    if (words.some((w) => t === w.toLowerCase())) return id
  }
  for (const [id, words] of Object.entries(SCENE_ALIAS)) {
    if (!SCENES[id]) continue
    if (words.some((w) => t.includes(w))) return id
  }
  return null
}

/** 在所有场景里找一个位置（跨分区找，用于「去菜市场」这种不说分区的说法） */
export function findSpotAnywhere(text) {
  const t = String(text || '').trim()
  if (!t) return null
  for (const [sceneId, sc] of Object.entries(SCENES)) {
    const hit = sc.spots.find((p) => p.id === t || p.name === t)
    if (hit) return { scene: sceneId, spot: hit }
  }
  for (const [sceneId, sc] of Object.entries(SCENES)) {
    const hit = sc.spots.find((p) => t.includes(p.name) || p.name.includes(t))
    if (hit) return { scene: sceneId, spot: hit }
  }
  return null
}

export function findSpot(scene, text) {
  const s = SCENES[scene]
  if (!s) return null
  const t = String(text || '').trim()
  if (!t) return null
  const hit = s.spots.find((p) => p.id === t || p.name === t)
  if (hit) return hit
  return s.spots.find((p) => t.includes(p.name) || p.name.includes(t)) || null
}

export function spotOf(scene, spotId) {
  const s = SCENES[scene]
  if (!s) return null
  return s.spots.find((p) => p.id === spotId) || s.spots[0] || null
}

/** 这个位置是不是家里的一间 */
export function isRoom(scene, spotId) {
  const s = SCENES[scene]
  if (!s) return false
  const p = s.spots.find((x) => x.id === spotId)
  return Boolean(p && p.kind === 'room')
}

/** 场景里「外面」的位置（不含家里的房间） */
export function placesOf(scene) {
  const s = SCENES[scene]
  if (!s) return []
  return s.spots.filter((p) => p.kind !== 'room')
}

/** 全场景的位置清单，给她的工具报错时用 */
export function spotList(scene, max = 20) {
  const s = SCENES[scene]
  if (!s) return ''
  const list = placesOf(scene)
  const head = list.slice(0, max).map((p) => `${p.id}（${p.name}）`).join('、')
  return list.length > max ? `${head} 等 ${list.length} 个` : head
}
