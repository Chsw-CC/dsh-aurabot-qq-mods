/**
 * 蓝汐小镇的状态机。
 *
 * 时间口径：1 现实小时 = 1 游戏小时，直接跟随真实时钟。
 * 好处是「现在几点」永远跟窗外一致，不需要单独的世界时钟，也不会跑偏。
 *
 * 一天的结构（工作日）：
 *   00-07 睡 → 07-08 起床 → 08-12 上学 → 12:00 放学回家 → 12:20-23:00 她自己的时间 → 23-24 睡
 * 「她自己的时间」这一段不强制挪位置：她爱待哪儿待哪儿。
 * 只有睡觉和上学是硬锚点——不然凌晨三点她还在江堤站着，看着不对劲。
 *
 * v0.5.0 城市：
 * - she.trip：跨分区走动是「上路」，不是瞬移。路上不带她做别的事，也不让作息把她拽走。
 * - 地点有 kind（room 家里的一间 / place 城里的地方 / area 小区）、tags、营业时间。
 */

import { SCENES, spotOf, placesOf, isRoom, activeCity } from './scenes.js'
import { NPCS, placeOf } from './npcs.js'
import { weatherAt, outdoorHint } from './weather.js'
import { bondOf } from './bond.js'
import { blankLife, normalizeLife, bodyLine } from './life.js'
import { line as promiseLine } from './promises.js'

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 工作日的作息：hour → { scene, spot, label } */
const WEEKDAY_ROUTINE = [
  { from: 0, to: 7, scene: 'home', spot: 'room', label: '在睡觉' },
  { from: 7, to: 7.8, scene: 'home', spot: 'room', label: '刚醒，还没起来' },
  { from: 7.8, to: 8, scene: 'home', spot: 'living', label: '收拾一下准备出门' },
  { from: 8, to: 12, scene: 'school', spot: 'classroom', label: '在学校' },
  { from: 12, to: 12.34, scene: 'home', spot: 'living', label: '放学回家' },
  { from: 12.34, to: 23, scene: '', spot: '', label: '自己的时间', free: true },
  { from: 23, to: 24, scene: 'home', spot: 'room', label: '准备睡了' },
]

/** 周末：不用上学，一整天都是她自己的，只有睡觉是锚点 */
const WEEKEND_ROUTINE = [
  { from: 0, to: 8, scene: 'home', spot: 'room', label: '在睡觉' },
  { from: 8, to: 8.6, scene: 'home', spot: 'kitchen', label: '找点吃的' },
  { from: 8.6, to: 23, scene: '', spot: '', label: '自己的时间', free: true },
  { from: 23, to: 24, scene: 'home', spot: 'room', label: '准备睡了' },
]

/** 卡在路上的兜底：超过预计到达这么久还没落地，强制落地 */
const TRIP_GRACE = 30 * 60 * 1000

export function isWeekend(date) {
  const d = date.getDay()
  return d === 0 || d === 6
}

export function routineAt(date) {
  const h = date.getHours() + date.getMinutes() / 60
  const table = isWeekend(date) ? WEEKEND_ROUTINE : WEEKDAY_ROUTINE
  return table.find((r) => h >= r.from && h < r.to) || table[0]
}

export function defaultState() {
  return {
    version: 6,
    she: { scene: 'home', spot: 'room', since: Date.now(), manualUntil: 0, trip: null },
    log: [],
    talk: {},        // { npcId: [{ at, said, reply, byModel }] } 最近跟她说过的话
    // [{ at, npc, text }] 邻居刚说的事实。只留一句，写进每轮注入的快照里——
    // NPC 原话不进主人会话（独立会话），但主人问起「她怎么说的」时必须有据可依，
    // 不然模型会在上下文压缩后凭空编一个答案。见 npcFactsLine / rememberNpcFact。
    npcFacts: [],
    // [{ at, kind, npc, scene, lines: [{ who, said }] }] —— 面板上那个「对话」窗口
    // 跟 talk 的区别：talk 是给模型看的原料（按人存、只留最近三句），
    // talks 是给人看的流水（按时间存、谁都能来一句），两回事，别合并。
    talks: [],
    bond: {},        // { npcId: { v, last, day, todayN } } 熟络度（实际值现算，见 bond.js）
    budget: null,    // { hour: 'YYYY-MM-DD-HH', n: 0 } 每小时 NPC 模型调用计数
    event: null,     // 正在等她选择的事件卡
    eventStats: { day: '', n: 0, used: [], lastAt: 0 },
    visitStats: { day: '', n: 0, win: [], used: [], lastAt: 0 },  // 今天已经来过几次、哪几个时段来过了
    diary: [],       // [{ date, at, text, byModel }]
    diaryStats: { day: '', n: 0 },
    life: blankLife(),   // 饿、累、兜里多少钱：她现在是什么状态
    // [{ at, kind, npcId, npcName, scene, spot, placeName, fill, dish, status }]
    // 答应过的事：到点她自己会去（见 lib/promises.js）
    promises: [],
    slotKey: '',         // 上一次推进时落在哪个作息段，用来判断「刚跨进自由时间」
    lastTick: 0,
    lastBeat: 0,        // 上次心跳是哪一刻（定时器和 live() 共用，用来保证一分钟只跑一次）
  }
}

/** 老存档补齐新字段（load 时调一次） */
export function normalize(state) {
  const base = defaultState()
  const s = { ...base, ...state }
  if (!s.she || !s.she.scene) s.she = { ...base.she }
  if (s.she.trip === undefined) s.she.trip = null
  if (!SCENES[s.she.scene]) s.she = { ...base.she }
  if (!s.talk || typeof s.talk !== 'object') s.talk = {}
  if (!Array.isArray(s.talks)) s.talks = []
  if (!Array.isArray(s.npcFacts)) s.npcFacts = []
  if (!Array.isArray(s.promises)) s.promises = []
  if (!s.bond || typeof s.bond !== 'object') s.bond = {}
  if (!Array.isArray(s.log)) s.log = []
  if (!Array.isArray(s.diary)) s.diary = []
  if (!s.eventStats || typeof s.eventStats !== 'object') s.eventStats = base.eventStats
  if (!s.visitStats || typeof s.visitStats !== 'object') s.visitStats = base.visitStats
  if (!s.diaryStats || typeof s.diaryStats !== 'object') s.diaryStats = base.diaryStats
  if (s.event === undefined) s.event = null
  s.life = normalizeLife(s.life)
  if (typeof s.slotKey !== 'string') s.slotKey = ''
  if (typeof s.lastBeat !== 'number') s.lastBeat = 0
  s.version = 6
  return s
}

function pushLog(state, text, now = Date.now()) {
  state.log.unshift({ at: now, text, kind: 'move' })
  if (state.log.length > 60) state.log.length = 60
}

/** 落地：把 trip 结算掉，人放到目的地 */
function land(state, now) {
  const trip = state.she.trip
  if (!trip) return null
  const scene = SCENES[trip.to]
  const spot = spotOf(trip.to, trip.toSpot)
  state.she = {
    ...state.she,
    scene: trip.to,
    spot: spot ? spot.id : '',
    since: now,
    manualUntil: 0,
    trip: null,
  }
  return `到了 ${scene ? scene.name : trip.to}${trip.named && spot ? ' · ' + spot.name : ''}`
}

/**
 * 推进一次。返回这一跳里发生的变化（没变化返回空数组）。
 *
 * 顺序很重要：
 * 1. 在路上 → 只看看到没到，别的都不管（不然上学路上会被作息直接拽进教室）
 * 2. 没在走 → 按作息
 */
export function tick(state, now = Date.now(), followRoutine = true) {
  const changes = []
  const date = new Date(now)
  const prev = state.she || {}

  if (prev.trip) {
    const arriveAt = Number(prev.trip.arriveAt) || 0
    if (now >= arriveAt) {
      const msg = land(state, now)
      if (msg) changes.push({ at: now, text: msg })
    } else if (now > arriveAt + TRIP_GRACE) {
      const msg = land(state, now)
      if (msg) changes.push({ at: now, text: msg + '（路上耽搁了）' })
    }
    state.lastTick = now
    for (const c of changes) pushLog(state, c.text, c.at)
    return changes
  }

  const slot = routineAt(date)
  // 只有「刚从非自由时段跨进自由时段」这一个瞬间才放学回家。
  // 不加这个判断，她自由时间去学校附近吃东西，下一跳就会被拽回家——
  // 然后她又出门吃，一分钟来回一次，永远吃不上饭。
  const slotKey = slot ? `${slot.from}|${slot.to}` : ''
  const oldKey = String(state.slotKey || '')
  // 上一跳还在「上学」那一段，这一跳进了自由时间——这才叫放学。
  // 只是「现在是自由时间」不够：她自由时间跑去学院吃饭，也会被算成放学。
  const enteredFree = slot && slot.free && slotKey !== oldKey && oldKey.startsWith('8|12')
  if (followRoutine && slot && now > Number(prev.manualUntil || 0)) {
    // 从「在上学」跨进「自己的时间」：先把她带回家。
    if (enteredFree && prev.scene === 'school') {
      const p = spotOf('home', 'living')
      state.she = { ...prev, scene: 'home', spot: 'living', since: now, manualUntil: 0, trip: null }
      changes.push({ at: now, text: `放学回家：家 · ${p ? p.name : '客厅'}` })
    } else if (!slot.free && (prev.scene !== slot.scene || prev.spot !== slot.spot)) {
      state.she = { ...prev, scene: slot.scene, spot: slot.spot, since: now, manualUntil: 0, trip: null }
      const s = SCENES[slot.scene]
      const p = spotOf(slot.scene, slot.spot)
      changes.push({ at: now, text: `${slot.label}：${s ? s.name : slot.scene} · ${p ? p.name : slot.spot}` })
    }
  }
  state.slotKey = slotKey
  state.lastTick = now
  for (const c of changes) pushLog(state, c.text, c.at)
  return changes
}

/** 手动把她挪过去（同一分区内），5 分钟内不让作息覆盖 */
export function moveShe(state, scene, spot, now = Date.now(), holdMs = 5 * 60 * 1000) {
  const s = SCENES[scene]
  if (!s) return { ok: false, reason: '没有这个场景：' + scene }
  const p = spotOf(scene, spot)
  state.she = { ...(state.she || {}), scene, spot: p ? p.id : '', since: now, manualUntil: now + holdMs, trip: null }
  pushLog(state, `她自己走到了 ${s.name} · ${p ? p.name : ''}`, now)
  return { ok: true, scene, spot: p ? p.id : '', spotName: p ? p.name : '' }
}

/**
 * 出门。跨分区就是上路，返回「还有几分钟到」；同分区直接到。
 * 不填 spot 时到那个分区的第一个地方。
 */
export function travel(state, scene, spot, now = Date.now()) {
  const city = activeCity()
  const target = SCENES[scene]
  if (!target) return { ok: false, reason: '没有这个地方：' + scene }
  const here = state.she || {}
  const p = spot ? spotOf(scene, spot) : placesOf(scene)[0] || spotOf(scene, '')
  const toSpot = p ? p.id : ''

  if (here.scene === scene) {
    const r = moveShe(state, scene, toSpot, now)
    return { ...r, walk: true, minutes: 0 }
  }

  // 已经把脚迈出去过：重复调用不该重置计时
  if (here.trip && here.trip.to === scene) {
    return { ok: true, already: true, minutes: leftMinutes(here.trip, now), arriveAt: here.trip.arriveAt }
  }

  const walks = city && city.walks ? city.walks : []
  const hit = walks.find(
    (w) => (w.a === here.scene && w.b === scene) || (w.a === scene && w.b === here.scene),
  )
  const minutes = hit ? Number(hit.minutes) || 10 : 10
  state.she = {
    ...here,
    trip: {
      from: here.scene,
      fromSpot: here.spot,
      to: scene,
      toSpot,
      departAt: now,
      arriveAt: now + minutes * 60_000,
      road: hit ? hit.road || '' : '',
      minutes,
      named: Boolean(spot),
    },
    manualUntil: 0,
  }
  const fromName = (SCENES[here.scene] || {}).name || here.scene
  pushLog(state, `出门了：从 ${fromName} 走去 ${target.name}，${minutes} 分钟`, now)
  return { ok: true, onWay: true, minutes, arriveAt: state.she.trip.arriveAt, road: state.she.trip.road }
}

function leftMinutes(trip, now) {
  return Math.max(0, Math.ceil((Number(trip.arriveAt) - now) / 60_000))
}

/** 她这会儿在路上吗，还剩几分钟 */
export function tripInfo(state, now = Date.now()) {
  const trip = (state.she || {}).trip
  if (!trip) return null
  const to = SCENES[trip.to] || {}
  const toSpot = spotOf(trip.to, trip.toSpot)
  return {
    ...trip,
    toName: to.name || trip.to,
    toSpotName: toSpot ? toSpot.name : '',
    left: leftMinutes(trip, now),
  }
}

/**
 * 进行中的约定：这段时间里，被约的人真的该在约定的地方。
 *
 * 以前 NPC 的位置全按固定作息推——答应了「四点在公园见」，四点她照样待在教室，
 * 她走过去扑空，主人还以为世界在骗人。约定一旦成立，就得压过作息：
 * 从约定前 15 分钟到 until，人挪到约定地点，原来的位置不再有她。
 * 没到点、已经结算、已经过期的都不算（见 promises.js 的状态机）。
 */
function plansAt(state, now) {
  const map = new Map()
  const list = state && Array.isArray(state.promises) ? state.promises : []
  for (const p of list) {
    if (!p || p.status !== 'open') continue
    const npcId = String(p.npcId || '')
    const scene = String(p.scene || '')
    if (!npcId || !scene || !SCENES[scene]) continue
    const at = Number(p.at) || 0
    if (!at) continue
    const until = Number(p.until) || at + 90 * 60_000
    if (now < at - 15 * 60_000 || now > until) continue
    const prev = map.get(npcId)
    if (prev && Number(prev.at) > at) continue
    map.set(npcId, p)
  }
  return map
}

/** 某个场景在此刻有谁。传 state 时，进行中的约定会覆盖固定作息。 */
export function peopleIn(scene, now = Date.now(), state = null) {
  const date = new Date(now)
  const wet = Boolean(weatherAt(now).wet)
  const out = []
  const plans = plansAt(state, now)
  for (const npc of NPCS) {
    const planned = plans.get(npc.id)
    // 她已经答应去别处见了，就别让固定作息把她留在这儿——两头都在等于没发生
    if (planned && planned.scene !== scene) continue
    const place = planned
      ? { scene: planned.scene, spot: String(planned.spot || '') }
      : placeOf(npc, date, wet)
    if (!place || place.scene !== scene) continue
    if (!place.spot) continue
    const p = spotOf(place.scene, place.spot)
    out.push({
      npc,
      spot: p ? p.name : place.spot,
      spotId: p ? p.id : place.spot,
      planned: Boolean(planned),
    })
  }
  return out
}

/** 现在跟她在一个场景的人 */
export function npcsHere(state, now = Date.now()) {
  const scene = (state.she || {}).scene
  return scene ? peopleIn(scene, now, state) : []
}

export function describeTime(now = Date.now()) {
  const d = new Date(now)
  const h = d.getHours()
  const part = h < 6 ? '凌晨' : h < 9 ? '早上' : h < 12 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : h < 22 ? '晚上' : '深夜'
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return { clock: `${hh}:${mm}`, part, weekday: WEEKDAYS[d.getDay()], weekend: isWeekend(d) }
}

/**
 * 在场名单的一行（人多时截断，免得占满上下文）。
 * 熟到「亲近」以上的人后面加一个词——她自己看得出来谁跟她亲。
 */
function peopleLine(here, state = null, now = Date.now(), max = 4) {
  if (!here.length) return '这会儿没有别人，只有你自己。'
  const list = here.slice(0, max).map((x) => {
    const b = state ? bondOf(state, x.npc.id, now) : { level: '陌生' }
    const mark = b.level === '老熟人' || b.level === '亲近' ? `，${b.level}` : ''
    return `${x.npc.name}（在${x.spot}${mark}）`
  })
  const more = here.length > max ? `，还有 ${here.length - max} 个` : ''
  return '在场的人：' + list.join('、') + more + '。'
}

/** 这个分区能去的别处，按远近排 */
function goList(scene) {
  const city = activeCity()
  if (!city || !city.walks || !city.walks.length) return ''
  const items = Object.keys(SCENES)
    .filter((id) => id !== scene)
    .map((id) => {
      const w = (city.walks || []).find(
        (x) => (x.a === scene && x.b === id) || (x.a === id && x.b === scene),
      )
      return { id, name: SCENES[id].name, minutes: w ? Number(w.minutes) || 10 : 10 }
    })
    .sort((a, b) => a.minutes - b.minutes)
    .slice(0, 4)
  return items.map((x) => `${x.name} ${x.minutes} 分钟`).join('、')
}

/** 一个地点的补充说明：标签、营业时间 */
function spotNote(spot, now) {
  if (!spot) return ''
  const bits = []
  if (spot.tags && spot.tags.length) bits.push(spot.tags.join('、'))
  if (spot.hours && spot.hours.length === 2) bits.push(`${spot.hours[0]} 到 ${spot.hours[1]} 开门`)
  if (spot.kind === 'area' && spot.homes && spot.homes.rooms) bits.push(`${spot.homes.rooms} 户`)
  return bits.length ? `（${bits.join('；')}）` : ''
}

/** 记下邻居刚说的一句事实。只留最近 4 条，给每轮快照用。 */
export function rememberNpcFact(state, { npc, text, at }) {
  if (!state || typeof state !== 'object') return
  if (!Array.isArray(state.npcFacts)) state.npcFacts = []
  const line = String(text || '').replace(/\s+/g, ' ').trim()
  if (!line) return
  state.npcFacts.unshift({
    at: Number(at) || Date.now(),
    npc: String(npc || '').slice(0, 12),
    text: line.length > 80 ? line.slice(0, 80) + '…' : line,
  })
  state.npcFacts = state.npcFacts.slice(0, 4)
}

/** 最近半小时跟邻居说过的话。写进每轮快照，抗上下文压缩。 */
export function npcFactsLine(state, now = Date.now()) {
  const all = Array.isArray(state && state.npcFacts) ? state.npcFacts : []
  const recent = all.filter((f) => f && Number(f.at) > now - 30 * 60_000).slice(0, 2)
  if (!recent.length) return ''
  const parts = recent.map((f) => {
    const d = new Date(Number(f.at))
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `${f.npc}（${hh}:${mm}）说：「${f.text}」`
  })
  return `【刚跟邻居聊过·主人问起照这个转述】${parts.join(' / ')}。没记在这儿的就当没问过，别替他们编答案。`
}

// s.log 是给人看的流水（60 条，旁观口吻），也是她今天唯一可靠的经历来源。
// 但直接整段塞给她有两个问题：一是「她走过来」会让她用第三人称讲自己；
// 二是「水壶开了」这类环境音占了大半，把蹭饭、赴约这种有讲头的事挤掉。
// 所以这里按事件价值挑，再按时间排回去——她讲出来的还是一条时间线。
const LIFE_KEEP = 8
const LIFE_AMBIENT = 1
const LIFE_CHARS = 60
const LIFE_WEIGHT = {
  promise: 5, talk: 4, visit: 4, gift: 3, event: 3, diary: 2, need: 1, resident: 1, ambient: 0, move: 0,
}

/** 今天发生过的事——从 s.log 整理成她能讲、也记得住的一段。 */
export function lifeLine(state, now = Date.now()) {
  const all = Array.isArray(state && state.log) ? state.log : []
  if (!all.length) return ''
  const today = new Date(now)
  const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
  const key = dayKey(today)
  const seen = new Set()
  const picked = []
  for (const e of all) {
    if (!e || !Number(e.at)) continue
    const at = Number(e.at)
    if (dayKey(new Date(at)) !== key) continue
    const raw = String(e.text || '').replace(/\s+/g, ' ').trim()
    if (!raw) continue
    const sig = raw.slice(0, 24)
    if (seen.has(sig)) continue
    seen.add(sig)
    // 日志是旁观视角写的；这里的「她」基本都是她自己，换成「你」她才不会讲成别人。
    // 行首直接换，句中只换「动词+她」这种明确指她的搭配，避免误伤别人。
    const text = raw
      .replace(/^(【[^】]*】)?她/, (m, title) => (title || '') + '你')
      .replace(/(给她|瞧见她|看见她|望见她|找到她|遇见她|碰到她|撞见她|喊她|叫住她|等她|问她|跟她|对她)/g, (m) => m.slice(0, -1) + '你')
    picked.push({ at, text, w: LIFE_WEIGHT[String(e.kind || '')] ?? 1 })
  }
  if (!picked.length) return ''
  picked.sort((a, b) => b.at - a.at)
  const notable = picked.filter((x) => x.w > 0).slice(0, LIFE_KEEP)
  const ambient = picked.filter((x) => x.w === 0).slice(0, LIFE_AMBIENT)
  const chosen = [...notable, ...ambient].sort((a, b) => a.at - b.at)
  const parts = chosen.map((x) => {
    const d = new Date(x.at)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    const t = x.text.length > LIFE_CHARS ? x.text.slice(0, LIFE_CHARS) + '…' : x.text
    return `${hh}:${mm} ${t}`
  })
  const body = parts.join(' / ')
  const tail = /[。！？!?]$/.test(body) ? '' : '。'
  return `【今天发生过·你亲历的】${body}${tail}这些是你今天真经历过的事，主人问起或聊到就照这个说，没写在这儿别编。`
}

/** 一段给她的位置事实（塞进提示词用）。opts 支持关掉天气/事件/关系。 */
export function snapshot(state, now = Date.now(), opts = {}) {
  const useWeather = opts.weather !== false
  const useEvents = opts.events !== false
  const city = activeCity()
  const isCity = Boolean(city && city.walks && city.walks.length)
  const t = describeTime(now)
  const she = state.she || {}
  const trip = tripInfo(state, now)
  const slot = routineAt(new Date(now))
  const w = useWeather ? weatherAt(now) : null
  const lines = []

  if (trip) {
    lines.push(
      `【你在路上】现在 ${t.clock}（${t.weekday}${t.part}），你从 ${(SCENES[trip.from] || {}).name || trip.from} 走去 ${trip.toName}` +
        `${trip.road ? '，走' + trip.road : ''}，还有 ${trip.left} 分钟到${trip.named && trip.toSpotName ? ' ' + trip.toSpotName : '门口'}。`,
    )
    if (w) lines.push(w.line)
    const bodyOnWay = state.life ? bodyLine(state.life, now) : ''
    if (bodyOnWay) lines.push(bodyOnWay)
    const onWayPromise = promiseLine(state, now)
    if (onWayPromise) lines.push(onWayPromise)
    const onWayFacts = npcFactsLine(state, now)
    if (onWayFacts) lines.push(onWayFacts)
    if (opts.life !== false) {
      const onWayLife = lifeLine(state, now)
      if (onWayLife) lines.push(onWayLife)
    }
    lines.push('路上就先走着，到了再做事。')
    return lines.join('\n')
  }

  const sheScene = she.scene || 'home'
  const sheSpot = she.spot
  const scene = SCENES[sheScene]
  const spot = spotOf(sheScene, sheSpot)
  const here = npcsHere(state, now)
  // 她能"看见"的是同一个地点的人。同一个片区、隔着几家店的人不算在场——
  // 不然她在菜市场会被告知「还有 18 个人」，那 18 个其实在便利店和药房。
  const sameSpot = here.filter((x) => x.spotId === sheSpot)
  const nearby = here.length - sameSpot.length
  const room = isRoom(sheScene, sheSpot)

  lines.push(
    `【你现在在${isCity ? city.name : '自己的蓝汐小镇'}】现在 ${t.clock}（${t.weekday}${t.part}），你在 ${scene ? scene.name : sheScene} · ${spot ? spot.name : ''}` +
      `${spot && spot.desc ? '——' + spot.desc : ''}${room ? '' : spotNote(spot, now)}。`,
  )
  if (w) lines.push(w.line)
  if (w && sheScene !== 'home' && w.note) lines.push(w.note)
  const body = state.life ? bodyLine(state.life, now) : ''
  if (body) lines.push(body)
  if (sameSpot.length) {
    lines.push(peopleLine(sameSpot, state, now))
    if (nearby) lines.push(`这一片还有 ${nearby} 个人，在别的店、别的楼底下。`)
  } else {
    lines.push(`这会儿这儿没有别人${nearby ? `，这一片还有 ${nearby} 个人在别处` : ''}。`)
  }
  // 答应了人家的事，得让她自己知道——不然聊天时她会说「我今天没安排」
  const promise = promiseLine(state, now)
  if (promise) lines.push(promise)
  // 邻居刚说的话在这里出现，主人问起就有据可依（见 npcFacts 注释）。
  // 每轮重新注入，所以就算 DSH 中途压缩上下文也不会把事实吞掉。
  const facts = npcFactsLine(state, now)
  if (facts) lines.push(facts)
  // 今天发生过的事跟位置一起每轮重新注入——压缩压的是会话历史，压不掉这段。
  if (opts.life !== false) {
    const life = lifeLine(state, now)
    if (life) lines.push(life)
  }

  if (slot && slot.free) {
    lines.push('这个点是你自己的时间——想待在原地就待着，想出去就用 go_place。')
  } else if (slot && slot.label) {
    lines.push(`这个点你本来在做：${slot.label}。`)
  }
  if (w && sheScene !== 'home' && !w.outdoor) lines.push(outdoorHint(w))

  const go = goList(sheScene)
  if (go) lines.push(`从这儿能去：${go}。`)

  if (room) {
    lines.push('这是你和主人一起住的家：客厅、厨房、阳台是你们俩共用的，房间是你自己的。家里没有别人。')
  } else if (isCity) {
    const around = placesOf(sheScene).filter((p) => p.id !== sheSpot).slice(0, 8).map((p) => p.name)
    lines.push(`${scene ? scene.name : ''}这一片还有：${around.join('、')}。不知道去哪儿就先逛逛。`)
  } else {
    lines.push('这个世界只有家、公园、学校三个地方。家里只有你和主人两个人。问起来照这个说，别编不存在的地方和人。')
  }

  if (useEvents && state.event) {
    lines.push('')
    lines.push(`【眼下有件事】${state.event.text}`)
    lines.push('要怎么办？（用 choose 选：' + state.event.options.map((o) => `${o.id} ${o.label}`).join(' / ') + '）')
  }
  return lines.join('\n')
}

/** 更细的一眼：这一片有什么、人在哪、几点关门 */
export function lookAround(state, now = Date.now()) {
  const city = activeCity()
  const trip = tripInfo(state, now)
  const t = describeTime(now)
  const w = weatherAt(now)

  if (trip) {
    const lines = [`${t.clock}，在路上：从 ${(SCENES[trip.from] || {}).name || trip.from} 去 ${trip.toName}${trip.road ? '，走' + trip.road : ''}，还有 ${trip.left} 分钟。`]
    lines.push(w.line + (w.note || ''))
    lines.push('走到就到了，路上没什么可做的。')
    return lines.join('\n')
  }

  const sheScene = (state.she || {}).scene || 'home'
  const scene = SCENES[sheScene]
  if (!scene) return '眼前一片空白。'
  const spot = spotOf(sheScene, (state.she || {}).spot)
  const here = npcsHere(state, now)
  const lines = []
  lines.push(`${t.clock}，${scene.name}${spot ? ' · ' + spot.name : ''}`)
  if (spot && spot.desc) lines.push(spot.desc)
  if (spot && spot.tags && spot.tags.length) lines.push('这里大概是：' + spot.tags.join('、'))
  if (spot && spot.hours && spot.hours.length === 2) lines.push(`营业时间：${spot.hours[0]} 到 ${spot.hours[1]}`)
  if (sheScene !== 'home') lines.push(w.line + (w.note || ''))

  const rooms = (scene.rooms || []).filter((p) => p.id !== (spot && spot.id))
  if (rooms.length && isRoom(sheScene, (state.she || {}).spot)) {
    lines.push('家里还有：' + rooms.map((p) => `${p.name}（${p.id}）`).join('、'))
  }
  const list = placesOf(sheScene).filter((p) => p.id !== (spot && spot.id))
  if (list.length) {
    lines.push((isRoom(sheScene, (state.she || {}).spot) ? '出门下楼这一片：' : '这一片还有：') +
      list.slice(0, 14).map((s) => `${s.name}（${s.id}）`).join('、'))
  }
  // 站在家里的时候不该"看见"楼下的邻居——隔着几层楼和一道门。
  const inRoom = isRoom(sheScene, (state.she || {}).spot)
  const visible = inRoom ? here.filter((x) => x.spotId === (state.she || {}).spot) : here
  if (visible.length) {
    const groups = new Map()
    for (const x of visible) {
      const k = x.spot || ''
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(x.npc.name)
    }
    const mine = spot ? spot.name : ''
    const entries = [...groups.entries()].sort(
      (a, b) => (b[0] === mine ? 1 : 0) - (a[0] === mine ? 1 : 0),
    )
    const shown = entries.slice(0, 5).map(([k, names]) =>
      `${k}：${names.slice(0, 6).join('、')}${names.length > 6 ? ` 等 ${names.length} 人` : ''}`)
    const more = entries.length > 5 ? `（另外 ${entries.length - 5} 处也有人）` : ''
    lines.push('在场：' + shown.join('；') + more)
  } else if (inRoom && here.length) {
    lines.push(`家里只有你自己。楼下这一片有 ${here.length} 个人。`)
  } else {
    lines.push('周围没有人。')
  }
  if (city && city.walks && city.walks.length) {
    lines.push('能去：' + goList(sheScene))
  }
  if (state.event) {
    lines.push(`【眼下有件事】${state.event.text}`)
    lines.push('要怎么办？' + state.event.options.map((o, i) => `${i + 1}. ${o.label}`).join('  '))
  }
  return lines.join('\n')
}

export { SCENES, NPCS, peopleLine }

// ------------------------------------------------------------------ 氛围

/**
 * 每隔一阵往世界日志里放一句「环境里发生的小事」。
 * 全部本地拼，不调模型、不联网——它只为了让面板看起来像有生活，不参与她的决策。
 */
const AMBIENT = {
  home: [
    '楼下有人在装修，隔一会儿响一声。',
    '冰箱嗡嗡地响了一阵，又停了。',
    '窗外有自行车铃铛响过去。',
    '楼道里有脚步声，上楼去了。',
    '对门开门又关门，电视声漏出来一点。',
    '水壶开了，咕嘟了一会儿。',
    '阳台的绿萝叶子晃了一下，风进来了。',
  ],
  park: [
    '风吹过来，槐树叶子响了一阵。',
    '湖边有人撒了把面包屑，鸭子围过来了。',
    '远处有小孩在喊，听不清喊什么。',
    '广场那边传来音乐声，是大妈们在跳舞。',
    '一只麻雀落在长椅靠背上，停了两秒又飞了。',
    '太阳偏了一点，树影挪到长椅这边来了。',
  ],
  school: [
    '隔壁班在上音乐课，隐约听到唱歌。',
    '走廊尽头有人跑过去，被老师喊住了。',
    '下课铃响了，走廊一下子吵起来，又慢慢安静。',
    '操场有人在打球，球砸在地上的声音很闷。',
  ],
  street: [
    '对面摊位换了块价牌，用记号笔写的。',
    '有人骑着三轮车过去，车斗里的瓶子响成一片。',
    '卷帘门拉下来一半，又推上去了。',
    '炸东西的油锅响了一下，飘过来一股香。',
    '两只猫蹲在墙头上，一只在舔爪子。',
  ],
  river: [
    '一艘货船过去，水面晃了一会儿才平。',
    '钓鱼的人提了下竿，什么也没钓上来。',
    '风从江面上刮过来，比岸上凉。',
    '堤下有人放风筝，线放得很长。',
  ],
  mountain: [
    '远处有钟声，隔着山谷传过来。',
    '树叶掉了两片，落在脚边。',
    '山道上有人下来，喘得很重。',
    '一只鸟从林子里窜出来，扑棱一下没影了。',
  ],
}

const AMBIENT_RAIN = {
  home: [
    '雨点打在窗台上，一阵一阵的。',
    '阳台上晾的衣服被风吹得贴在墙上。',
    '楼下有人跑过去，踩得水响。',
    '雨声里夹着远处过车的声音。',
  ],
  park: [
    '雨点打在凉亭的瓦上，声音很密。',
    '长椅上积了一小滩水，映着灰白的天。',
    '湖边一个人也没有，鸭子都躲到芦苇里去了。',
  ],
  school: [
    '雨打在走廊的窗户上，教室里听得见。',
    '操场上没人，跑道的红色被雨浇得更深了。',
  ],
  street: [
    '雨顺着棚子的边往下滴，摊主把货往里挪了挪。',
    '街上人少了，伞尖碰着伞尖。',
    '屋檐下站了一排等雨停的人。',
  ],
  river: [
    '雨点砸在江面上，一片小白点。',
    '堤上空了，只有雨。',
  ],
  mountain: [
    '雨打在山道上，石头更滑了。',
    '林子里的声音被雨声盖住了。',
  ],
}

const AMBIENT_SNOW = {
  home: [
    '窗外飘着雪，落在窗台边上就化了一点。',
    '楼下有小孩在喊，声音被雪闷住了。',
  ],
  park: [
    '雪落在长椅上，没人坐过的地方是平的。',
    '湖边的栏杆上积了一层白。',
  ],
  school: [
    '雪落在操场中间，跑道那边还是红的。',
  ],
  street: [
    '雪落在棚子上，摊主隔一会儿抖一下。',
    '街上没什么人，脚印一串一路。',
  ],
  river: [
    '江面上起了雾，对岸看不清。',
    '堤栏上落了一层雪，摸上去是硬的。',
  ],
  mountain: [
    '山路上白了一层，走上去咯吱响。',
    '庙的屋顶也白了，烟从廊下飘出来。',
  ],
}

let ambientSeed = 0
export function ambient(state, now = Date.now(), weather = null) {
  const scene = (state.she || {}).scene
  const w = weather || weatherAt(now)
  const table = w.kind === 'snow' ? AMBIENT_SNOW : w.wet ? AMBIENT_RAIN : AMBIENT
  const pool = table[scene] || AMBIENT[scene]
  if (!pool || !pool.length) return ''
  const recent = (state.log || []).slice(0, 3)
  if (recent.length === 3 && recent.every((x) => x.kind === 'ambient')) return ''
  ambientSeed = (ambientSeed + 7) % 997
  const idx = (Math.floor(now / 60_000) + ambientSeed + pool.length) % pool.length
  return pool[idx]
}
