/**
 * 身体和钱。
 *
 * 为什么要有这个文件：
 * 之前的 82 个地点只是背景板——她路过面馆，跟路过江边没有区别。有了饿和钱，
 * 「去老街吃碗面」才第一次成为一个决定：走过去要 6 分钟、一碗素面 8 块、
 * 兜里只剩 40 的时候就得吃挂面。这才叫过日子。
 *
 * 三条原则：
 * 1. 不靠定时器累积。存一个 `at`，每次读的时候按「过了多久」算出来（跟天气一个路子），
 *    重启、断电、睡一晚都不会错乱。
 * 2. 数字不给她看，给她「感觉」。「有点饿」「撑不住了」比「hunger: 78」有用。
 * 3. 饿了会自己去吃，不用模型决策、不花 token。这层是零成本的活人感。
 */

import { SCENES, spotOf, activeCity } from './scenes.js'
import { walkMinutes, isOpen } from './city.js'
import { hash, dayKey } from './util.js'

/** 饿的程度线。到了 STARVING 就会自己出门找吃的 */
export const HUNGRY = 45
export const STARVING = 75
export const FAINT = 90

/** 精神的程度线 */
export const TIRED = 45
export const SPENT = 28
export const DONE = 12

/** 一顿饭至少得管这么多，不然不算吃过——一杯奶茶填 6，不能当饭 */
export const MIN_FILL = 55

/** 起手有多少钱、每月几号发多少 */
export const START_MONEY = 600
export const ALLOWANCE = 600

/** 主人一次最多给多少，防手滑多打一个零 */
export const MAX_GRANT = 100000

/** 饭点。到了这个点，有点饿就会去吃；不在饭点上，得真饿（STARVING）才动 */
const MEAL_WINDOWS = [[7, 9.5], [11.5, 13.5], [17.5, 19.5]]

function inMealWindow(now) {
  const d = new Date(now)
  const h = d.getHours() + d.getMinutes() / 60
  return MEAL_WINDOWS.some(([a, b]) => h >= a && h < b)
}

/** 饿得慢的时段（睡着了还在消化，但慢得多） */
const SLEEP_FROM = 23
const SLEEP_TO = 7

/** 每小时变化 */
const RATE = {
  hungerAwake: 8.5,
  hungerSleep: 1.2,
  energyAwake: -5,
  energySleep: 14,
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

export function blankLife(now = Date.now()) {
  return {
    hunger: 18,
    energy: 82,
    at: now,
    wallet: { money: START_MONEY, lastAllowance: '', spent: 0 },
    meals: [],        // 最近吃了什么：[{ at, dish, price, fill, spot }]
    allowance: [],    // 零花钱记录：[{ at, amount }]
    careUntil: 0,     // 自动照料的冷却，免得一分钟里反复决策
  }
}

/** 老存档补齐 */
export function normalizeLife(life, now = Date.now()) {
  const base = blankLife(now)
  const l = life && typeof life === 'object' ? { ...base, ...life } : base
  if (!l.wallet || typeof l.wallet !== 'object') l.wallet = { ...base.wallet }
  if (!Number.isFinite(Number(l.wallet.money))) l.wallet.money = START_MONEY
  l.wallet.money = Math.round(Number(l.wallet.money))
  if (!Array.isArray(l.meals)) l.meals = []
  if (!Array.isArray(l.allowance)) l.allowance = []
  if (!Number.isFinite(Number(l.at))) l.at = now
  l.hunger = clamp(Number(l.hunger) || 0, 0, 100)
  l.energy = clamp(Number(l.energy) || 0, 0, 100)
  return l
}

/** 一个时间区间里有几个小时是在睡觉 */
function sleepHours(from, to) {
  let h = 0
  const step = 15 * 60_000
  let t = Math.max(from, to - 7 * 24 * 3600_000) // 断了很久就只算最近七天
  while (t < to) {
    const hh = new Date(t).getHours()
    const span = Math.min(step, to - t) / 3600_000
    if (hh >= SLEEP_FROM || hh < SLEEP_TO) h += span
    t += step
  }
  return h
}

/**
 * 把身体推到 now。
 * @returns {{ slept: number, awake: number }} 这段时间里睡了几小时、醒着几小时
 */
export function advance(life, now = Date.now()) {
  const from = Number(life.at) || now
  if (now <= from) return { slept: 0, awake: 0 }
  const total = (now - from) / 3600_000
  const slept = sleepHours(from, now)
  const awake = Math.max(0, total - slept)

  life.hunger = clamp(life.hunger + RATE.hungerAwake * awake + RATE.hungerSleep * slept, 0, 100)
  life.energy = clamp(life.energy + RATE.energyAwake * awake + RATE.energySleep * slept, 0, 100)
  life.at = now
  return { slept, awake }
}

// ------------------------------------------------------------------ 菜单

/**
 * 一个地方能吃到什么。
 *
 * 82 个地点挨个写菜单不现实，所以按名字和标签认：带「面」「馄饨」的给面条，
 * 带「食堂」的给一荤一素，带「火锅」的给火锅。规则从上往下第一条命中就用它，
 * 所以具体的（奶茶、咖啡）必须排在笼统的（喝的、吃的）前面。
 */
const MENU_RULES = [
  { hit: /奶茶/, dishes: [{ name: '一杯奶茶', price: 15, fill: 8, energy: 10, verb: '喝' }] },
  { hit: /咖啡/, dishes: [{ name: '一杯咖啡', price: 18, fill: 6, energy: 16, verb: '喝' }] },
  { hit: /火锅/, dishes: [{ name: '一顿火锅', price: 58, fill: 95, energy: 6 }] },
  { hit: /江鱼|河鲜|鱼馆/, dishes: [{ name: '一条清蒸鱼', price: 42, fill: 88 }] },
  { hit: /麻辣烫/, dishes: [{ name: '一碗麻辣烫', price: 16, fill: 86 }] },
  { hit: /烤串|烧烤|夜宵/, dishes: [{ name: '几串烤串', price: 15, fill: 74 }] },
  { hit: /米粉|卤粉/, dishes: [{ name: '一碗卤粉', price: 10, fill: 74 }, { name: '卤粉加蛋', price: 13, fill: 84 }] },
  { hit: /面馆|拉面|面$|馄饨/, dishes: [{ name: '一碗素面', price: 8, fill: 70 }, { name: '一碗牛肉面', price: 12, fill: 82 }] },
  { hit: /包子/, dishes: [{ name: '两个包子', price: 5, fill: 52 }, { name: '包子加豆浆', price: 8, fill: 68 }] },
  { hit: /食堂/, dishes: [{ name: '两个素菜', price: 7, fill: 64 }, { name: '一荤一素', price: 12, fill: 84 }] },
  { hit: /家常菜|炒菜/, dishes: [{ name: '一份素菜盖饭', price: 13, fill: 74 }, { name: '一荤一素', price: 26, fill: 90 }] },
  { hit: /汉堡|快餐|薯条/, dishes: [{ name: '一份汉堡套餐', price: 22, fill: 80 }] },
  { hit: /小吃/, dishes: [{ name: '一份小吃', price: 12, fill: 72 }] },
  { hit: /便利店|超市|零食/, dishes: [{ name: '一个饭团', price: 6, fill: 64 }, { name: '一份关东煮', price: 10, fill: 70 }] },
  { hit: /菜市场|早市/, dishes: [{ name: '两个馒头', price: 2, fill: 46 }] },
]

/** 家里厨房：不花钱，但也就那样 */
const HOME_DISHES = [
  { name: '一碗挂面', price: 0, fill: 68 },
  { name: '一碗蛋炒饭', price: 0, fill: 76 },
  { name: '一包泡面加蛋', price: 0, fill: 62 },
]

/**
 * 这个地方能吃到什么。返回 [] 表示这儿没得吃。
 * @param {object} spot 地点对象（要有 name、tags）
 */
export function menuOf(spot) {
  if (!spot) return []
  if (spot.id === 'kitchen') return HOME_DISHES
  const text = String(spot.name || '') + '|' + (Array.isArray(spot.tags) ? spot.tags.join('|') : '')
  for (const rule of MENU_RULES) if (rule.hit.test(text)) return rule.dishes
  return []
}

export function canEat(spot) {
  return menuOf(spot).length > 0
}

/**
 * 从菜单里挑一样。
 *
 * 钱多的时候挑最扛饿的（想吃顿好的），钱紧的时候挑「每块钱能填多少」最高的。
 * 这条小规则让钱包真的影响行为，而不是只挂在面板上。
 */
export function pickDish(menu, money, seed = 0) {
  const can = menu.filter((d) => d.price <= money)
  if (!can.length) return null
  // 全都不要钱（家里做饭）就按天轮着来，不然永远是一碗挂面
  if (can.every((d) => d.price === 0) && can.length > 1) return can[seed % can.length]
  if (money >= 120) {
    return [...can].sort((a, b) => b.fill - a.fill || a.price - b.price)[0]
  }
  return [...can].sort((a, b) => b.fill / (b.price + 1) - a.fill / (a.price + 1))[0]
}

// ------------------------------------------------------------------ 钱

export function grantAllowance(life, now = Date.now()) {
  const d = new Date(now)
  const key = `${d.getFullYear()}-${d.getMonth() + 1}`
  if (!life.wallet.lastAllowance) {
    life.wallet.lastAllowance = key
    return 0
  }
  if (life.wallet.lastAllowance === key) return 0
  life.wallet.lastAllowance = key
  life.wallet.money += ALLOWANCE
  life.allowance.unshift({ at: now, amount: ALLOWANCE })
  if (life.allowance.length > 12) life.allowance.length = 12
  return ALLOWANCE
}

/**
 * 主人当场给零用钱。钱进钱包、进零花钱本，跟每月 1 号那笔走同一本账。
 * 返回 { ok, amount, money, reason } 或 { ok: false, err }。
 */
export function grantMoney(life, amount, now = Date.now(), reason = '') {
  if (!life || typeof life !== 'object') return { ok: false, err: '钱包还没准备好' }
  const n = Math.round(Number(amount))
  if (!Number.isFinite(n) || n <= 0 || n > MAX_GRANT) {
    return { ok: false, err: `零用钱只能是 1 到 ${MAX_GRANT} 块` }
  }
  const why = String(reason == null ? '' : reason).replace(/\s+/g, ' ').trim().slice(0, 40)
  life.wallet = life.wallet && typeof life.wallet === 'object' ? life.wallet : {}
  life.wallet.money = Math.max(0, Math.round(Number(life.wallet.money) || 0)) + n
  life.allowance = Array.isArray(life.allowance) ? life.allowance : []
  life.allowance.unshift(why ? { at: now, amount: n, reason: why } : { at: now, amount: n })
  if (life.allowance.length > 12) life.allowance.length = 12
  return { ok: true, amount: n, money: life.wallet.money, reason: why }
}

function spend(life, amount, now) {
  life.wallet.money = Math.max(0, life.wallet.money - amount)
  life.wallet.spent = (Number(life.wallet.spent) || 0) + amount
  life.wallet.lastAt = now
}

/**
 * 吃一顿。
 * @returns {{ ok: boolean, dish?, price?, err?, message? }}
 */
export function eat(state, now = Date.now(), opts = {}) {
  const life = state.life
  const spot = spotOf(state.she.scene, state.she.spot)
  const menu = menuOf(spot)
  if (!menu.length) return { ok: false, err: '这儿没有吃的' }

  let dish = null
  const want = String(opts.dish || '').trim()
  if (want) {
    dish = menu.find((d) => d.name === want) || menu.find((d) => d.name.includes(want) || want.includes(d.name.replace(/^一|^几|^两个/, '')))
  }
  if (!dish) dish = pickDish(menu, life.wallet.money, Math.floor(now / 86400000))
  if (!dish) {
    return { ok: false, err: `钱不够了——最便宜的${menu[0].name}也要 ${menu[0].price} 块，你现在有 ${life.wallet.money} 块` }
  }
  if (dish.price > life.wallet.money) {
    return { ok: false, err: `${dish.name}要 ${dish.price} 块，你身上只有 ${life.wallet.money} 块` }
  }

  // 先按老本算到这一刻，再把这顿算进去
  advance(life, now)
  if (dish.price > 0) spend(life, dish.price, now)
  life.hunger = clamp(life.hunger - dish.fill, 0, 100)
  if (dish.energy) life.energy = clamp(life.energy + dish.energy, 0, 100)
  life.meals.unshift({ at: now, dish: dish.name, price: dish.price, fill: dish.fill, spot: spot ? spot.name : '' })
  if (life.meals.length > 12) life.meals.length = 12

  const where = spot ? spot.name : '这儿'
  const verb = dish.verb || '吃'
  const message = dish.price > 0
    ? `在${where}${verb}了${dish.name}，花了 ${dish.price} 块。`
    : `在家下了${dish.name}，没花钱。`
  return { ok: true, dish, price: dish.price, message }
}

// ------------------------------------------------------------------ 感觉

/** 身体的三个说法：饿、乏、钱 */
export function feel(life) {
  const h = Number(life.hunger) || 0
  const e = Number(life.energy) || 0
  const money = Number(life.wallet.money) || 0

  const hunger = h >= FAINT ? '饿得有点发慌，肚子一直在叫'
    : h >= STARVING ? '很饿，脑子里想的都是吃的'
      : h >= HUNGRY ? '有点饿了'
        : h >= 30 ? '不饿'
          : '刚吃过，胃里很踏实'

  const energy = e <= DONE ? '困得眼睛都睁不太开，站着都能睡着'
    : e <= SPENT ? '累得厉害，腿沉'
      : e <= TIRED ? '有点乏'
        : e >= 80 ? '精神很好'
          : '还行'

  const pocket = money >= 200 ? `身上有 ${money} 块，够吃好几顿`
    : money >= 60 ? `身上还有 ${money} 块`
      : money >= 20 ? `兜里只剩 ${money} 块了`
        : money > 0 ? `只剩 ${money} 块，得省着`
          : '一分钱都没有了'

  return { hunger, energy, pocket, hungerV: h, energyV: e, money }
}

/** 给提示词用的两三句话。没到阈值就不说，免得每轮都念一遍 */
export function bodyLine(life, now = Date.now()) {
  const f = feel(life)
  const hour = new Date(now).getHours()
  const out = []
  if (f.hungerV >= HUNGRY) out.push(`你${f.hunger}。`)
  if (f.energyV <= TIRED) out.push(`你${f.energy}。`)
  if ((hour >= 22 || hour < 6) && f.energyV <= TIRED) out.push('这个点该睡了。')
  out.push(`你${f.pocket}。`)
  return out.join('')
}

// ------------------------------------------------------------------ 自己照料自己

/** 今天在外面（花了钱）吃过几顿 */
function mealsOutToday(life, now) {
  const d = new Date(now)
  return (life.meals || []).filter((m) => {
    if (!m.price) return false
    const x = new Date(m.at)
    return x.getFullYear() === d.getFullYear() && x.getMonth() === d.getMonth() && x.getDate() === d.getDate()
  }).length
}

/**
 * 找一个现在能去的吃饭地方。
 *
 * 两个讲究：
 * - 只算要花钱的店。有钱的时候不该为了省几步路回家吃挂面。
 * - 不光按远近排：最近两顿吃过的那家先排除，剩下的前三名按当天日期轮换。
 *   不这么做，她会顿顿吃楼下同一家便利店——推演一周吃了 23 顿关东煮，太假了。
 */
export function pickMealSpot(state, life, now = Date.now()) {
  const s = state.she || {}
  const city = activeCity()
  const date = new Date(now)
  const money = life.wallet.money
  const out = []
  for (const [sid, sc] of Object.entries(SCENES)) {
    for (const p of sc.spots || []) {
      const menu = menuOf(p)
      if (!menu.length) continue
      if (!isOpen(p, date)) continue
      if (!menu.some((d) => d.price > 0 && d.price <= money && d.fill >= MIN_FILL)) continue
      const here = sid === s.scene
      out.push({
        scene: sid, spotId: p.id, spot: p,
        minutes: here ? 0 : walkMinutes(city || { walks: [] }, s.scene, sid),
      })
    }
  }
  if (!out.length) return null

  const recent = new Set((life.meals || []).slice(0, 2).map((m) => m.spot))
  const fresh = out.filter((o) => !recent.has(o.spot.name))
  const list = (fresh.length ? fresh : out).sort((a, b) => a.minutes - b.minutes)
  const top = list.slice(0, 3)
  const k = hash(dayKey(now) + '|' + (life.meals || []).length) % top.length
  return top[k]
}

/** 在家做饭（不要钱，但天天吃也就那样） */
const HOME_MEAL = { name: '一碗挂面', price: 0, fill: 42 }

/**
 * 自己照料自己：饿了去吃、困了回家睡。一分钟一跳，只在真的需要动的时候才动。
 *
 * 这里不调模型——「饿了自己去面馆」是写死的行为，跟作息一个层级。
 * 模型只在她开口说话时才介入。
 *
 * 优先级：深夜撑不住 > 饿。半夜两点不该为了吃跑出去。
 *
 * @returns {{ log: string[], ate?: object, moved?: boolean }}
 */
export function autoCare(state, now = Date.now(), opts = {}) {
  const life = state.life
  const out = { log: [], ate: null, moved: false }
  if (opts.enabled === false) return out
  // 出门这一步由调用方注入（world.js 的 travel），免得这两个文件互相 import
  const go = typeof opts.travel === 'function' ? opts.travel : null

  advance(life, now)
  grantAllowance(life, now)

  const s = state.she || {}
  if (s.trip) return out                    // 在路上，先走到
  if (state.event) return out               // 有张卡等她选，别抢戏
  if (opts.busy) return out                 // 一会儿有约，别自作主张跑出去吃
  if (now < Number(s.manualUntil || 0)) return out  // 刚被主人挪过，让她待着
  if (now < Number(life.careUntil || 0)) return out
  if (opts.routineFree === false) return out // 上学时段别乱跑

  const date = new Date(now)
  const hour = date.getHours()
  const night = hour >= 22 || hour < 6
  const atHome = s.scene === 'home'
  const spot = spotOf(s.scene, s.spot)

  // 一、深夜撑不住了：睡觉优先于吃
  if (night && life.energy <= DONE) {
    if (go && (s.scene !== 'home' || s.spot !== 'room')) {
      const r = go(state, 'home', 'room', now)
      out.moved = Boolean(r.ok)
      if (r.ok) out.log.push('她困得撑不住了，回家睡觉。')
      life.careUntil = now + 40 * 60_000
    }
    return out
  }

  // 饭点上，有点饿就去吃；不在饭点上，得真饿到 STARVING 才动
  const need = inMealWindow(now) ? HUNGRY : STARVING
  if (life.hunger < need) return out

  // 二、就着手边能吃就吃
  // 一天只在外头吃一顿。第二顿时人还在外面，就得先回家
  const outToday = mealsOutToday(life, now)
  if (!atHome && outToday >= 1 && go) {
    const r = go(state, 'home', 'kitchen', now)
    out.moved = Boolean(r.ok)
    if (r.ok) out.log.push('她饿了，今天在外头吃过了，回家吃。')
    life.careUntil = now + 20 * 60_000
    return out
  }
  // 一天里还没在外面吃过，饭点就出去吃一顿；家里那碗面让一让
  const wantOut = atHome && outToday === 0 && hour >= 11 && hour < 20 && life.wallet.money >= 12
  const menu = menuOf(spot)
  const paid = menu.filter((d) => d.price > 0 && d.price <= life.wallet.money && d.fill >= MIN_FILL)
  const freeHere = menu.length > 0 && !menu.some((d) => d.price > 0)
  // 六个小时之内不在同一家店吃第二顿——不然她吃完饭不走，
  // 下一顿还在桌上，一天能在这家店吃三顿，钱挡不住
  const last = (life.meals || [])[0]
  const stuckHere = Boolean(last && spot && last.spot === spot.name && now - Number(last.at) < 6 * 3600_000)
  if (menu.length && isOpen(spot, date) && !stuckHere && (paid.length || (freeHere && !wantOut))) {
    const r = eat(state, now)
    if (r.ok) {
      out.log.push(`她饿了，${r.message}`)
      out.ate = { dish: r.dish.name, price: r.price }
      life.careUntil = now + 100 * 60_000   // 刚吃过，两小时内不再张罗下一顿
      return out
    }
  }

  // 三、在家：做饭吃。一天里还没在外面吃过，就出去吃一顿——不然太闷
  if (atHome) {
    const target = wantOut ? pickMealSpot(state, life, now) : null
    if (target && go) {
      const r = go(state, target.scene, target.spotId, now)
      out.moved = Boolean(r.ok)
      if (r.ok) out.log.push(target.minutes
        ? `她饿了，出门去${target.spot.name}吃，走过去 ${target.minutes} 分钟。`
        : `她饿了，下楼去${target.spot.name}吃。`)
      life.careUntil = now + 20 * 60_000
      return out
    }
    if (go && s.spot !== 'kitchen') {
      const r = go(state, 'home', 'kitchen', now)
      out.moved = Boolean(r.ok)
      if (r.ok) out.log.push('她饿了，去厨房下了碗面。')
      life.careUntil = now + 20 * 60_000
      return out
    }
    // 已经在厨房：直接下（厨房的菜单就是这个）
    const r = eat(state, now)
    if (r.ok) {
      out.log.push(`她饿了，${r.message}`)
      out.ate = { dish: r.dish.name, price: 0 }
      life.careUntil = now + 100 * 60_000
    }
    return out
  }

  // 四、在外面：白天就近找店；深夜不出门，回家
  if (!night) {
    const target = pickMealSpot(state, life, now)
    if (target && go) {
      const r = go(state, target.scene, target.spotId, now)
      out.moved = Boolean(r.ok)
      if (r.ok) {
        out.log.push(target.minutes
          ? `她饿了，往${target.spot.name}去，走过去 ${target.minutes} 分钟。`
          : `她饿了，就在${target.spot.name}吃点。`)
      }
      life.careUntil = now + 20 * 60_000
      return out
    }
  }
  if (go) {
    const r = go(state, 'home', 'kitchen', now)
    out.moved = Boolean(r.ok)
    if (r.ok) out.log.push('她饿了，这个点外头没得吃，回家下挂面。')
    life.careUntil = now + 20 * 60_000
  }
  return out
}
