/**
 * 让模型现编一段「有人来找她」。
 *
 * 为什么不全交给模型：
 * 一次拜访有三样东西——谁来的、说了什么、后果是什么。
 * 「后果」决定她的肚子、脚和关系值，这些不能让它自由发挥（它会把「一碗南瓜」
 * 写成「一顿火锅」，然后 hunger 扣 18 对不上）；而「说了什么」恰恰是写死的
 * 26 段段子最容易听腻的地方。所以分工是：**本地定骨架，模型只写话**。
 *
 * 三条硬约束（改之前先看）：
 * 1. 任何一步失败都回落本地段子。模型挂了、超时了、吐了个不能解析的东西，
 *    世界照常运转——这张卡只是「没那么具体」，不能消失。
 * 2. 有时限（12 秒）。这条路径挡在「开卡」前面，卡太久不如不织。
 * 3. 有预算（每小时 12 次）。她要是被逗着反复触发，不能无限烧。
 *
 * 输出只覆盖文字，不覆盖数值：text / 两个选项的 label、result、chat。
 * bond / hunger / go 原样保留本地算出来的那份。
 */

import { SCENES, spotOf } from './scenes.js'
import { npcById } from './npcs.js'
import { bondOf } from './bond.js'
import { describeTime } from './world.js'
import { clockOf } from './promises.js'
import { askWithModel } from './model.js'

const ASK_TIMEOUT = 12_000
const HOUR_LIMIT = 12

/** 这一段「会发生什么」：吃了东西 / 去了某个地方 / 只是说了几句 */
export function effectOf(card) {
  const yes = (card.options || [])[0]
  if (!yes) return { kind: 'chat' }
  if (yes.go && yes.go.scene && SCENES[yes.go.scene]) {
    return { kind: 'go', scene: yes.go.scene, spot: yes.go.spot || '' }
  }
  if (Number(yes.hunger) <= -25) return { kind: 'meal' }
  return { kind: 'chat' }
}

const KIND_HINT = {
  knock: '{name}站在她家门口敲门。',
  msg: '{name}给她发消息，她低头看手机。',
  invite: '{name}在路上碰见她，当面喊住她。',
}

/** 这一段的信息，拼成给模型的现场 */
function sceneLine(card, state, now) {
  const scene = SCENES[card.scene] || {}
  const spot = spotOf(card.scene, card.spot)
  const t = describeTime(now)
  const bits = [`现在是${t.weekday}${t.part}${t.clock}`]
  bits.push(`她在${scene.name || '家里'}${spot ? '·' + spot.name : ''}`)
  return bits.join('，') + '。'
}

function effectLine(effect, name) {
  if (effect.kind === 'go') {
    const scene = SCENES[effect.scene] || {}
    const spot = spotOf(effect.scene, effect.spot)
    // 别在这里写「她答应的话她自己会走过去」——那是给引擎看的话，
    // 模型会当成台词抄进正文（真机里出过「……她自己走过去就行」）。
    return `${name}打算带她去 ${scene.name || ''}${spot ? '·' + spot.name : ''}。`
  }
  if (effect.kind === 'meal') return `${name}带了吃的来（或者要请她吃点什么），她答应就能吃上。`
  return `${name}只是来跟她说几句话，说完就走。`
}

export function buildWoven(card, state, now = Date.now()) {
  const npc = npcById(card.npcId) || {}
  const bond = bondOf(state, card.npcId, now)
  const effect = effectOf(card)
  const name = card.npcName
  // 有的段子是「约她几点见」。钟点是本地按相对时间算死的，模型不能自己编一个，
  // 否则卡片上写着七点、引擎到点却按八点半带她出门。
  const yes0 = (card.options || [])[0] || {}
  const at = Number(yes0.at || 0)
  const clock = at ? clockOf(at) : ''
  const system = [
    `你在写这座小城里的一小段旁白：${name}来打扰她一下。`,
    `${name}，${npc.role || '这个小区的邻居'}。她和这姑娘不算熟，${bond.level}。`,
    // persona 原文是写给「他本人」的（「你叫王丽娟…你全知道」），
    // 直接贴进来会跟下面「不许用我」打架，所以先把人称掰过来。
    npc.persona ? `这人的底细（原文里的「你」指${name}，你落笔时一律写「${name}」或「他/她」）：${String(npc.persona)}` : null,
    '',
    // 这一条是踩过的坑，别删：原型写「你是李爷爷」的时候，
    // 模型整段用「我」自述，卡片上就成了「我站在面馆门口」，跟旁白打架。
    '**视角（最容易写错，务必照做）**：全篇是第三人称旁白，不是第一人称自述。',
    `提到${name}就写「${name}」或「他/她」，绝对不能用「我」指${name}。`,
    '她一律写「她」（她叫小满，别写她的名字）。要说的话放进「」里原样引出来。',
    '',
    '只输出一个 JSON 对象，不要解释，不要代码块，不要多余的字。字段就这三个：',
    '{"text":"...","yes":{"label":"...","result":"...","chat":[["说话人","内容"]]},"no":{"label":"...","result":"..."}}',
    '',
    '要求：',
    `- text：一到两句，写${name}做了什么、隔着什么说话，白描。不写心理，不写「她感到」。不超过 70 字。`,
    '- yes.label：她答应。动词开头，不超过 8 个字。',
    '- yes.result：她答应之后发生了什么。一到两句，不超过 80 字，要具体（钟点、吃了什么、去了哪）。',
    `- yes.chat：两到四句对白，说话人只写「${name}」或「她」。内容口语，每句不超过 40 字。`,
    '- no.label / no.result：她把这事推掉的版本，同样要求。no 不需要 chat。',
    '- 必须具体：写得出菜名、钟点、地名、手里的东西。不要「关心你」「照顾你」「有什么需要帮忙的」这种空话。',
    '- 不要提 AI、模型、设定、扮演。不要用括号写动作超过一次。',
    '',
    clock
      ? `这一段是要定时间的：她说定 ${clock} 见面。这个钟点必须出现在 text 或 yes.label 里，`
        + `一个字都不能改（别写成「晚上七点」也别写「半小时后」）。no 那条不用提时间。`
      : null,
    `这一趟的性质：${effectLine(effect, name)}`,
  ].filter((x) => x != null).join('\n')

  const text = [
    sceneLine(card, state, now),
    String(KIND_HINT[card.kind] || '').replace(/\{name\}/g, name),
    effectLine(effect, name),
    '用第三人称旁白写这一小段。',
  ].filter(Boolean).join('')
  return { system, text }
}

function clip(value, max) {
  const s = String(value == null ? '' : value).trim().replace(/\s+/g, ' ')
  return s.length > max ? s.slice(0, max) : s
}

/**
 * 旁白里不能有「我」。
 *
 * 提示词已经写死了第三人称，但模型偶尔还是整段自述（「我站在面馆门口」），
 * 卡片上跟别的段子放一起就露馅了。引号里的对白不算——「我蒸了南瓜」是正常的。
 * 判到就整张丢掉，回落本地段子：宁可听旧的那 31 段，也不要一张视角错乱的卡。
 */
const stripQuoted = (s) => String(s == null ? '' : s)
  .replace(/「[^」]*」/g, '')
  .replace(/“[^”]*”/g, '')
  .replace(/『[^』]*』/g, '')
const narrates = (s) => !/[我咱]/.test(stripQuoted(s))

/** 从模型输出里抠出 JSON：可能裹着 ```json，也可能前面有一句废话 */
function pickJson(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return null
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fenced ? fenced[1] : s
  const a = body.indexOf('{')
  const b = body.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try {
    return JSON.parse(body.slice(a, b + 1))
  } catch {
    return null
  }
}

/** 把 [{who,said}] / [["who","said"]] / [{speaker,text}] 都收成统一形状 */
function normalizeChat(list, fallbackName) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const row of list) {
    let who = ''
    let said = ''
    if (Array.isArray(row)) {
      who = row[0]
      said = row[1]
    } else if (row && typeof row === 'object') {
      who = row.who || row.speaker || row.name || ''
      said = row.said || row.text || row.content || ''
    }
    who = clip(who, 8)
    said = clip(said, 60)
    if (!said) continue
    // 模型常把「她」写成「小满」，得收回来——面板上是按这个名字上色的
    if (/小满/.test(who)) who = '她'
    if (!who) who = fallbackName
    // 只认「她」和对方的名字，别让模型自己发明第三个人
    if (who !== '她' && who !== fallbackName) who = fallbackName
    out.push({ who, said })
    if (out.length >= 4) break
  }
  return out
}

/**
 * 校验并清洗模型输出。不合格返回 null（调用方回落本地段子）。
 * @returns {null | { text: string, options: Array }}
 */
export function parseWoven(raw, card) {
  const obj = pickJson(raw)
  if (!obj || typeof obj !== 'object') return null

  const text = clip(obj.text || obj.scene || '', 90)
  const yes = obj.yes || {}
  const no = obj.no || {}
  const yLabel = clip(yes.label, 12)
  const yResult = clip(yes.result, 100)
  const nLabel = clip(no.label, 12)
  const nResult = clip(no.result, 100)

  // 缺一块就不用——宁可回落到写好的段子，也不要半残的卡
  if (text.length < 6) return null
  if (!yLabel || !yResult || !nLabel || !nResult) return null
  // 视角错了也整张丢掉：旁白（引号外）出现「我」，说明模型写成了自述
  if (!narrates(text) || !narrates(yResult) || !narrates(nResult)) return null

  const base = card.options || []

  // 约好时间的卡，钟点必须出现在她看得见的地方。
  // 否则卡片上只写「过来吃」，引擎到 20:55 却真的把她带走了——她像凭空知道时间。
  const at = Number((base[0] || {}).at || 0)
  if (at) {
    const c = clockOf(at)
    if (!text.includes(c) && !yLabel.includes(c) && !yResult.includes(c)) return null
  }
  const mk = (i, label, result, chat) => {
    const src = base[i] || {}
    return {
      ...src,
      id: src.id || (i === 0 ? 'a' : 'b'),
      label,
      result,
      // 数值一律用本地的：它决定她的肚子和脚，不能让模型写
      bond: Number(src.bond) || 0,
      hunger: Number(src.hunger) || 0,
      go: src.go || null,
      chat: i === 0 ? (chat.length ? chat : src.chat || []) : (src.chat || []),
    }
  }

  const chat = normalizeChat(yes.chat || yes.lines, card.npcName)
  return {
    text,
    options: [mk(0, yLabel, yResult, chat), mk(1, nLabel, nResult, [])],
    byModel: true,
  }
}

function textOf(out) {
  if (out == null) return ''
  if (typeof out === 'string') return out
  return out.text || out.content || out.reply || out.answer || ''
}

/** 每小时预算，跟 NPC 回话的预算分开算——那边说满了不该连着这边一起停 */
function budgetOk(state, now, limit = HOUR_LIMIT) {
  const d = new Date(now)
  const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}-${d.getHours()}`
  if (!state.visitBudget || state.visitBudget.hour !== key) state.visitBudget = { hour: key, n: 0 }
  if (state.visitBudget.n >= limit) return false
  state.visitBudget.n += 1
  return true
}

/**
 * 织一张卡。成功返回 { text, options, byModel:true }，任何原因失败返回 null。
 */
export async function weaveVisit({ api, card, state, now = Date.now(), hourLimit = HOUR_LIMIT, resolveModel = null }) {
  if (!api || typeof api.ask !== 'function') return null
  if (!budgetOk(state, now, hourLimit)) return null

  const { system, text } = buildWoven(card, state, now)
  let timer = null
  try {
    const out = await Promise.race([
      resolveModel ? askWithModel(api, resolveModel, { system, text, maxTokens: 360 })
        : api.ask({ system, text, maxTokens: 360 }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), ASK_TIMEOUT)
        if (timer.unref) timer.unref()
      }),
    ])
    if (out == null) return null
    return parseWoven(textOf(out), card)
  } catch (error) {
    api.log && api.log.debug && api.log.debug('蓝汐小镇：现编这段没成 —— ' + (error && error.message ? error.message : error))
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}
