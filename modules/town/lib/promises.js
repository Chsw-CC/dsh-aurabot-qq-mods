/**
 * 答应过的事。
 *
 * 0.9 里「答应」只换了一句话：她说「好，我一会儿过去」，世界里什么都没发生。
 * 这一版让它真的占住她的时间——登记一条约定，到点她自己走过去，坐下来吃，
 * 回来时肚子是饱的、关系是近的。
 *
 * 三条约束（改之前先看）：
 * 1. 出发和结算全部本地判断，不调模型。一天最多两三条约定，不该为此付费。
 * 2. 约定只在她的空闲时段成立：上课、深夜、已经有两个待办的，都不许再加。
 *    不然会出现「她上课上到一半被拽去吃饭」这种一眼假的画面。
 * 3. 到点没去就算没去（超过 GRACE 记一笔），不无限挂着——她的日子要往前走。
 */

import { advance } from './life.js'

/** 同时最多挂几条；一天两三条已经很热闹了 */
export const MAX_OPEN = 2
/** 到点前后这么久还没到，就算没去 */
export const GRACE = 45 * 60_000
/** 提前多少分钟往那儿走（不够再按步行时间加） */
export const LEAD = 6 * 60_000

const KINDS = new Set(['meal', 'go', 'meet'])

/**
 * 对方那句话是不是推掉了邀约。
 * 只认说得出口的拒绝；「再说吧」也不算答应——
 * 真机踩过一次：含糊话被当成同意，世界就凭空多出一场没人去的见面。
 */
export function declinesReply(text) {
  return /(不行|去不了|来不了|没空|没时间|改天|下次|过几天|不去了|不要了|算了|得回去|要回家|要补课|要写作业|不方便|再说吧|怕是不行)/.test(String(text || ''))
}

/** 「一起看书」「散步」「见面」都写成一句顺的话，别拼出「一起一起看书」 */
export function doingOf(what) {
  const s = String(what || '').trim()
  if (!s || s === '见面') return '见面'
  return /^(一起|陪|去|逛|吃|看|散|打|喝|爬|买)/.test(s) ? s : `一起${s}`
}

/** '18:30' → 今天那个钟点（已经过了就算明天）；'+150' → 现在之后 150 分钟 */
export function whenOf(spec, now = Date.now()) {
  const s = String(spec == null ? '' : spec).trim()
  const rel = s.match(/^\+(\d{1,4})$/)
  if (rel) return now + Number(rel[1]) * 60_000
  const abs = s.match(/^(\d{1,2}):(\d{2})$/)
  if (!abs) return 0
  const h = Number(abs[1])
  const m = Number(abs[2])
  if (h > 23 || m > 59) return 0
  const d = new Date(now)
  d.setHours(h, m, 0, 0)
  let at = d.getTime()
  if (at <= now + 60_000) at += 24 * 3600_000
  return at
}

export function openPromises(state) {
  return (state.promises || []).filter((p) => p && p.status === 'open')
}

function sameKey(a, b) {
  return a.npcId === b.npcId && a.scene === b.scene && Math.abs(Number(a.at) - Number(b.at)) < 15 * 60_000
}

/**
 * 记一条约定。
 * @param {{ at:number, kind?:string, npcId?:string, npcName?:string, scene?:string, spot?:string,
 *           placeName?:string, what?:string, fill?:number, dish?:string, chat?:Array }} p
 */
export function add(state, p, now = Date.now()) {
  if (!p || !p.at) return { ok: false, err: '没有时间' }
  const at = Number(p.at)
  if (!(at > now + 2 * 60_000)) return { ok: false, err: '这个点已经过了' }
  if (at > now + 20 * 3600_000) return { ok: false, err: '太远了' }
  if (!Array.isArray(state.promises)) state.promises = []
  // 同一个人同一件事，别挂两条（重复答应只改时间）
  const dup = state.promises.find((x) => x.status === 'open' && sameKey(x, p))
  if (dup) {
    dup.at = at
    dup.what = String(p.what || dup.what || '')
    return { ok: true, promise: dup, updated: true }
  }

  if (openPromises(state).length >= MAX_OPEN) {
    return { ok: false, err: '已经有两个约了' }
  }

  const item = {
    id: 'p' + at.toString(36) + Math.floor(Math.random() * 1000).toString(36),
    at,
    kind: KINDS.has(p.kind) ? p.kind : 'go',
    npcId: String(p.npcId || ''),
    npcName: String(p.npcName || ''),
    scene: String(p.scene || ''),
    spot: String(p.spot || ''),
    placeName: String(p.placeName || ''),
    what: String(p.what || ''),
    fill: Number(p.fill) || 0,
    dish: String(p.dish || ''),
    madeAt: now,
    // 主动约人：对方的原话、约的是哪片地方、这人在约定时段该待到几点。
    // until 同时是 NPC 临时行程的覆盖窗口（见 world.js 的 plansAt）。
    whoReply: String(p.whoReply || ''),
    until: Number(p.until) || at + 90 * 60_000,
    madeBy: String(p.madeBy || 'visit'),
    status: 'open',
    resolvedAt: 0,
  }
  state.promises.unshift(item)
  if (state.promises.length > 12) state.promises.length = 12
  return { ok: true, promise: item }
}

/** 她是不是已经在那儿了 */
export function arrived(state, p) {
  const s = state.she || {}
  if (s.scene !== p.scene) return false
  if (!p.spot) return true
  return String(s.spot || '') === p.spot
}

export function clockOf(ms) {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * 推进一步：该出发的出发、到了的结算、过期的记一笔。
 *
 * @param {object} opts { travel, blocked, walkMinutes }
 *   blocked：现在这个点她走不开（上课 / 深夜）
 *   walkMinutes(fromScene, toScene)：走过去要几分钟
 */
export function run(state, now = Date.now(), opts = {}) {
  const out = { log: [], moved: false, ate: 0, talks: [] }
  const list = openPromises(state)
  if (!list.length) return out

  for (const p of list) {
    const at = Number(p.at) || 0

    // 迟到太久：算没去
    if (at && now > at + GRACE) {
      p.status = 'missed'
      p.resolvedAt = now
      out.log.push(`${p.npcName || '有人'}在${p.placeName || '那儿'}等她，她没去。`)
      continue
    }
    if (!at) { p.status = 'missed'; continue }

    if (arrived(state, p)) {
      if (now >= at - 60_000) settle(state, p, now, out)
      continue
    }

    // 还没到出发的时间
    const walk = Math.max(3, Number(opts.walkMinutes ? opts.walkMinutes(state.she.scene, p.scene) : 8) || 8)
    const leaveAt = at - Math.max(LEAD, walk * 60_000)
    if (now < leaveAt) continue

    // 走不开就别硬走：要么还在上课，要么已经深夜——记一笔没去
    if (opts.blocked) {
      if (now > at) {
        p.status = 'missed'
        p.resolvedAt = now
        out.log.push(`约好了${clockOf(at)}去${p.placeName || '那儿'}，她走不开。`)
      }
      continue
    }

    if (typeof opts.travel !== 'function') continue
    const r = opts.travel(state, p.scene, p.spot, now)
    if (r && r.ok && (r.walk || r.onWay)) {
      out.moved = true
      const mins = Number(r.minutes) || walk
      out.log.push(`${p.npcName || '有人'}约了${clockOf(at)}，她动身往${p.placeName || '那边'}走（${mins} 分钟）。`)
    }
  }
  return out
}

/** 当场结算：填肚子、涨熟络度、留一段对话 */
function settle(state, p, now, out) {
  p.status = 'done'
  p.resolvedAt = now
  const place = p.placeName || '那儿'

  if (p.kind === 'meal' && state.life) {
    const life = state.life
    advance(life, now)
    const fill = Math.max(0, Number(p.fill) || 50)
    life.hunger = Math.max(0, Number(life.hunger) - fill)
    if (!Array.isArray(life.meals)) life.meals = []
    life.meals.unshift({
      at: now,
      dish: p.dish || '在' + place + '吃的',
      price: 0,
      fill,
      spot: place,
    })
    if (life.meals.length > 12) life.meals.length = 12
    out.ate += 1
  }

  const doing = doingOf(p.what)
  const what = doing === '见面' ? '碰了面' : doing
  out.log.push(`她如约去了${place}，${p.npcName || '人'}在那儿，两人${what}。`)

  const lines = (p.chat && p.chat.length ? p.chat : defaultChat(p)).map((l) => ({
    who: String(l.who || ''),
    said: String(l.said || ''),
  })).filter((l) => l.said)
  if (lines.length) out.talks.push({ kind: 'meet', npc: p.npcName, title: place, lines })
}

/** 赴约时说的话。没有现成对话就用这套，按约定类型分 */
function defaultChat(p) {
  const who = p.npcName || '对方'
  if (p.kind === 'meet') {
    return [
      { who, said: '你来了，我还怕你记不住地方。' },
      { who: '她', said: '说好的事，忘不了。' },
    ]
  }
  if (p.kind === 'meal') {
    return [
      { who, said: '来了，快坐。' },
      { who: '她', said: '嗯，闻着就香。' },
      { who, said: '趁热，凉了就不好吃了。' },
    ]
  }
  return [
    { who, said: '你来了。' },
    { who: '她', said: '嗯，路上有点堵。' },
  ]
}

/** 给提示词的一句话：她现在有没有约 */
export function line(state, now = Date.now()) {
  const open = openPromises(state).filter((p) => Number(p.at) > now - GRACE)
  if (!open.length) return ''
  const p = open.slice().sort((a, b) => Number(a.at) - Number(b.at))[0]
  const mins = Math.round((Number(p.at) - now) / 60_000)
  const when = clockOf(p.at)
  const doing = doingOf(p.what)
  if (mins <= 0) return `你答应了${p.npcName}${doing}，地点在${p.placeName || '那儿'}，时间到了，该过去了。`
  if (mins <= 20) return `${when} 你要去${p.placeName || '那儿'}跟${p.npcName}${doing}，还有 ${mins} 分钟，差不多该动身了。`
  if (mins <= 240) return `${when} 你约了${p.npcName}在${p.placeName || '那儿'}${doing}，还有 ${Math.round(mins / 60)} 个钟头。`
  return ''
}

/** 给面板的一份 */
export function list(state, now = Date.now()) {
  return openPromises(state)
    .slice()
    .sort((a, b) => Number(a.at) - Number(b.at))
    .slice(0, 3)
    .map((p) => ({
      at: Number(p.at),
      clock: clockOf(Number(p.at)),
      npc: p.npcName,
      place: p.placeName || '',
      kind: p.kind,
      what: p.what,
      mins: Math.round((Number(p.at) - now) / 60_000),
    }))
}
