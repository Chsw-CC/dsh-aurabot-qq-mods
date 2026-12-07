/**
 * 日记：每天 22 点，她自己在房间里写一段。
 *
 * 为什么这件事值得花一次模型调用：日志是「发生了什么」，日记是「她怎么想」。
 * 前者面板上早就有，后者才是让这个角色从「会走动的 NPC」变成「有内心的人」的东西。
 *
 * 成本控制：
 * - 一天只写一次（state.diaryStats 记账，最多 2 次兜底重试）；
 * - 材料从当天日志里取，不重放整段对话；
 * - 模型不可用就退回本地模板，绝不空着。
 */

import { dayKey } from './util.js'
import { askWithModel } from './model.js'

const MAX_CHARS = 420
const TIMEOUT = 25_000

const RULES = [
  '用第一人称写，像真的写给自己看，不是写给别人看的汇报。',
  '写今天具体发生的一两件事，加上你当时心里怎么想的。不要罗列，不要写「今天学到了」。',
  '150 到 250 字，可以分两段。句子短一点，别用书面语。',
  '不要提 AI、模型、设定、系统、世界、剧本。你不是在扮演谁，你就是你。',
  '不要写日期标题，不要写「日记」两个字，直接写正文。',
]

/** 当天（从 0 点起）的日志，按时间正序 */
export function todayLog(state, now = Date.now()) {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  const from = start.getTime()
  return (state.log || [])
    .filter((x) => Number(x.at || 0) >= from)
    .slice()
    .sort((a, b) => a.at - b.at)
}

function clockOf(at) {
  const d = new Date(at)
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}

/** 把一天的日志压成几行材料 */
export function diaryMaterial(state, now, weather) {
  const items = todayLog(state, now)
  const lines = []
  for (const x of items) {
    if (x.kind === 'ambient') continue
    if (x.kind === 'move') {
      lines.push(`${clockOf(x.at)} ${x.text}`)
    } else if (x.kind === 'talk') {
      lines.push(`${clockOf(x.at)} ${x.text}`)
    } else if (x.kind === 'event') {
      lines.push(`${clockOf(x.at)} ${x.text}`)
    }
  }
  return lines.slice(-24)
}

export function buildDiaryPrompt({ state, now, weather }) {
  const d = new Date(now)
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()]
  const material = diaryMaterial(state, now, weather)
  const clock = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
  const head = [
    `今天是 ${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日，${week}，现在 ${clock}。`,
    weather ? `天气：${weather.name}，${weather.temp} 度。` : '',
    '你住在和主人一起的家里，有自己的房间。白天上半天学，下午和晚上是自己安排。',
    '',
    material.length ? '今天发生的（按时间）：\n' + material.map((x) => '- ' + x).join('\n') : '今天很安静，没什么特别的事。',
  ].filter(Boolean)
  return {
    system: [`你是一个住在蓝汐小镇里的姑娘，正坐在自己房间的书桌前写今天的日记。`, ...RULES].join('\n'),
    text: head.join('\n'),
  }
}

/** 模型输出清洗：去标题、去引号、只留正文 */
export function cleanDiary(raw) {
  let s = String(raw == null ? '' : raw).trim()
  if (!s) return ''
  s = s.replace(/^\s*(日记|今天)?\s*[:：]\s*/, '')
  s = s.replace(/^\s*\d{4}[.\-/年]\s*\d{1,2}[.\-/月]\s*\d{1,2}日?\s*/, '')
  s = s.replace(/^["'“”「」『』]+/, '').replace(/["'“”「」『』]+$/, '')
  s = s.replace(/\n{3,}/g, '\n\n').trim()
  if (s.length > MAX_CHARS) s = s.slice(0, MAX_CHARS) + '…'
  return s
}

/** 模型用不了时的兜底：从今天的日志拼一段，虽然平，但不会空着 */
export function localDiary({ state, now, weather }) {
  const items = todayLog(state, now)
  const moves = []
  const talks = []
  const evs = []
  for (const x of items) {
    if (x.kind === 'move') moves.push(x.text)
    if (x.kind === 'talk') talks.push(x.text)
    if (x.kind === 'event') evs.push(x.text)
  }
  const parts = []
  parts.push(weather ? `今天${weather.name === '晴' ? '是个晴天' : '是' + weather.name}，${weather.temp} 度。` : '今天过去了。')
  const places = [...new Set(moves.map((m) => (m.split('：')[1] || m).split(' · ')[0]))].filter(Boolean)
  if (places.length) parts.push(`我去了${places.slice(0, 3).join('、')}。`)
  if (talks.length) parts.push(`跟人说了${talks.length}次话，${talks[talks.length - 1].replace(/^你/, '我')}`)
  if (evs.length) parts.push(evs[evs.length - 1])
  parts.push('就这样过了一天。')
  return parts.join('')
}

/**
 * 写今天的日记（如果还没写）。
 * @returns {{ text: string, byModel: boolean, why?: string } | null}
 */
export async function writeDiary({ api, state, now = Date.now(), weather, resolveModel = null }) {
  const key = dayKey(now)
  const stats = state.diaryStats || { day: key, n: 0 }
  if (stats.day !== key) {
    stats.day = key
    stats.n = 0
  }
  if (stats.n >= 2) return null
  stats.n += 1
  state.diaryStats = stats

  const prompt = buildDiaryPrompt({ state, now, weather })
  let timer = null
  try {
    const out = await Promise.race([
      resolveModel ? askWithModel(api, resolveModel, { system: prompt.system, text: prompt.text, maxTokens: 520 })
        : api.ask({ system: prompt.system, text: prompt.text, maxTokens: 520 }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), TIMEOUT)
        if (timer.unref) timer.unref()
      }),
    ])
    if (out == null) return { text: localDiary({ state, now, weather }), byModel: false, why: 'timeout' }
    const raw = typeof out === 'string' ? out : (out && (out.text || out.content || out.reply || out.answer)) || ''
    const text = cleanDiary(raw)
    if (!text) return { text: localDiary({ state, now, weather }), byModel: false, why: 'empty' }
    return { text, byModel: true }
  } catch (error) {
    return {
      text: localDiary({ state, now, weather }),
      byModel: false,
      why: 'error:' + (error && error.message ? error.message : String(error)),
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 今天写过没有 */
export function hasDiaryToday(state, now = Date.now()) {
  const key = dayKey(now)
  return (state.diary || []).some((x) => x.date === key)
}

export function pushDiary(state, entry) {
  if (!Array.isArray(state.diary)) state.diary = []
  state.diary.unshift(entry)
  if (state.diary.length > 21) state.diary.length = 21
  return entry
}

export { dayKey }
