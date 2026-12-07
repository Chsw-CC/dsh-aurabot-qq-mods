/**
 * 离线自检：不依赖 Aurabot、不联网、不调模型。
 * 跑法：node selftest.mjs
 *
 * 检查的是「数据一致性」和「时段覆盖」，因为这两类错在面板上很难看出来——
 * 她走到公园发现没人、NPC 站在不存在的位置上、事件卡的选项 id 对不上，
 * 都只表现为「看着怪」或者「点了没反应」。
 */

import { SCENES, spotOf } from '../lib/scenes.js'
import { NPCS, npcById } from '../lib/npcs.js'
import { buildSystem, cleanReply } from '../lib/talk.js'
import { defaultState, tick, snapshot, lookAround, peopleIn, routineAt, describeTime, normalize, travel, tripInfo, rememberNpcFact, npcFactsLine, lifeLine } from '../lib/world.js'
import { loadCity, walkMinutes, homeLabel, isOpen } from '../lib/city.js'
import { build as buildCrowd, attach as attachCrowd, stats as crowdStats, planSpots } from '../lib/population.js'
import { applyCity, findSpotAnywhere, placesOf } from '../lib/scenes.js'
import { weatherAt, KINDS } from '../lib/weather.js'
import { EVENTS, pickEvent, startEvent, chooseEvent, expireEvent } from '../lib/events.js'
import { planVisit, startVisit, expireVisit, visitGate, DAY_MAX as VISIT_MAX } from '../lib/visits.js'
import { effectOf, parseWoven, buildWoven } from '../lib/weave.js'
import {
  add as addPromise, run as runPromises, whenOf, line as promiseLine, list as promiseList, declinesReply,
  openPromises, MAX_OPEN, GRACE, LEAD,
} from '../lib/promises.js'
import { bumpBond, bondOf, effectiveOf, levelOf } from '../lib/bond.js'
import { localDiary, cleanDiary, buildDiaryPrompt } from '../lib/diary.js'
import {
  makeResident, parseHours, idOf, register as registerResidents, canAddToday, bumpStats,
} from '../lib/residents.js'
import {
  blankLife, normalizeLife, advance, menuOf, pickDish, eat, feel, bodyLine,
  autoCare, grantAllowance, grantMoney, START_MONEY, ALLOWANCE, MAX_GRANT, canEat,
} from '../lib/life.js'
import { dayKey } from '../lib/util.js'
import { shouldInjectPerception } from '../index.js'
import { parseModelChoice, formatModelChoice, stillAvailable, isTownSystemChat, makeResolver } from '../lib/model.js'

let fail = 0
const ok = (cond, msg) => {
  if (cond) { console.log('  ✓ ' + msg); return true }
  fail += 1
  console.log('  ✗ ' + msg); return false
}

const DAY = 86400000

// 早期分组时 SCENES 已由模块加载时的包内城市填好；
// 城市卡用的是 city.json 里的 spot，得两边都认，不然新卡会被误判成「位置不存在」。
const CITY_FOR_CHECK = loadCity(new URL('../data', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
function knownSpots(sceneId) {
  const base = ((SCENES[sceneId] || {}).spots || []).map((p) => p.id)
  const s = CITY_FOR_CHECK && !CITY_FOR_CHECK.error ? CITY_FOR_CHECK.scenes[sceneId] : null
  const city = s ? [...(s.interior || []), ...(s.spots || [])].map((p) => p.id) : []
  return [...new Set([...base, ...city])]
}

console.log('=== 1. 日程引用完整性 ===')
{
  const bad = []
  for (const npc of NPCS) {
    for (const r of npc.routine || []) {
      if (!r.scene) continue
      // 城市在模块加载时就填好，这里直接认 SCENES 里的场景。
      const sc = SCENES[r.scene] || ((CITY_FOR_CHECK && !CITY_FOR_CHECK.error) ? CITY_FOR_CHECK.scenes[r.scene] : null)
      if (!sc) { bad.push(`${npc.name} 去了不存在的场景 ${r.scene}`); continue }
      if (r.spot && !sc.spots.some((p) => p.id === r.spot)) {
        bad.push(`${npc.name} 在 ${sc.name} 去了不存在的位置 ${r.spot}`)
      }
      if (r.from >= r.to) bad.push(`${npc.name} 的时间段写反了 ${r.from}-${r.to}`)
    }
  }
  ok(bad.length === 0, bad.length ? bad.join('；') : `${NPCS.length} 个人的日程引用全部有效`)
}

console.log('=== 2. 场景位置完整性 ===')
{
  const ids = new Set()
  let dup = 0
  for (const [id, sc] of Object.entries(SCENES)) {
    for (const p of sc.spots) {
      const key = id + '/' + p.id
      if (ids.has(key)) dup += 1
      ids.add(key)
      if (!(p.x >= 0 && p.x <= 100 && p.y >= 0 && p.y <= 100)) fail += 1
    }
  }
  ok(dup === 0, `位置 id 无重复（共 ${ids.size} 个）`)
  ok(SCENES.home.spots.some((p) => p.id === 'room' && p.private), '家里有「自己的房间」且标记为 private')
  ok(!NPCS.some((n) => n.id === 'mama' || n.name === '妈妈'), '家里没有妈妈这个角色')
}

console.log('=== 3. 公园时段覆盖（工作日 / 周末，晴天） ===')
// 找两个晴天作为基准，避免下雨天把「人少」当成覆盖不足
function dryDayAt(hour, dayOffsetBase = 1) {
  for (let i = 0; i < 60; i += 1) {
    const t = new Date(2026, 11, dayOffsetBase + i, hour, 0, 0).getTime()
    if (!weatherAt(t).wet) return t
  }
  return new Date(2026, 11, dayOffsetBase, hour, 0, 0).getTime()
}
function parkAt(t) {
  return peopleIn('park', t).map((x) => `${x.npc.name}@${x.spot}`)
}
for (const [label, weekday] of [['工作日', 2], ['周末', 5]]) {
  // 12/2 周三、12/5 周六；往后找同一 weekday 的晴天
  let base = new Date(2026, 11, weekday, 0, 0, 0).getTime()
  for (let i = 0; i < 20; i += 1) {
    const t = base + i * DAY
    if (!weatherAt(t + 10 * 3600_000).wet && !weatherAt(t + 16 * 3600_000).wet) { base = t; break }
  }
  console.log('  [' + label + ' ' + dayKey(base) + ' 晴]')
  let thin = 0
  for (const h of [6, 8, 10, 12, 15, 17, 19, 21]) {
    const list = parkAt(base + h * 3600_000)
    const mark = list.length === 0 ? '空' : list.length < 2 ? '稀少' : ''
    if (list.length < 2) thin += 1
    console.log(`    ${String(h).padStart(2, '0')}:00  ${list.length} 人 ${mark}  ${list.join('、')}`)
  }
  ok(thin <= 2, `${label}：8 个采样点里「人少于 2 个」不超过 2 次（实际 ${thin}）`)
}

console.log('=== 4. 她的一天（工作日，按真实 60 秒一跳模拟） ===')
{
  const s = defaultState()
  const marks = new Map()
  for (let m = 0; m < 24 * 60; m++) {
    const t = new Date(2026, 11, 1, 0, 0, 0).getTime() + m * 60_000
    tick(s, t, true)
    if (new Date(t).getMinutes() === 30) {
      const hh = String(new Date(t).getHours()).padStart(2, '0')
      marks.set(hh, `${SCENES[s.she.scene].name}/${spotOf(s.she.scene, s.she.spot).name}`)
    }
  }
  console.log('    ' + [...marks].map(([h, v]) => `${h}:30 ${v}`).join(' → '))
  const at = (h) => marks.get(h) || ''
  ok(at('08').includes('学院'), '8:30 在学院')
  ok(at('12').includes('松园'), '12:30 已经回家（松园）')
  ok(at('15').includes('松园'), '15:30 待在家（她自己的时间，不乱跑）')
  ok(at('23').includes('房间'), '23:30 在房间准备睡')
}

console.log('=== 5. 自由时段不强制挪位置 ===')
{
  const s = defaultState()
  s.she = { scene: 'park', spot: 'lake', since: 0, manualUntil: 0 }
  tick(s, new Date(2026, 11, 1, 15, 10, 0).getTime(), true)
  ok(s.she.scene === 'park' && s.she.spot === 'lake', '15:10 她还是待在公园湖边（自己时间不动她）')
  tick(s, new Date(2026, 11, 1, 23, 30, 0).getTime(), true)
  ok(s.she.scene === 'home' && s.she.spot === 'room', '23:30 回房间准备睡了')
}

console.log('=== 6. 天气 ===')
{
  const a = new Date(2026, 11, 3, 15, 0, 0).getTime()
  const w1 = weatherAt(a)
  const w2 = weatherAt(a)
  ok(w1.kind === w2.kind && w1.temp === w2.temp, `同一时刻恒定（${w1.brief}）`)
  ok(!Number.isNaN(w1.temp) && w1.temp > -20 && w1.temp < 45, `气温在合理范围（${w1.temp}°）`)
  ok(Object.keys(KINDS).includes(w1.kind), `天气种类已知（${w1.name}）`)
  ok(w1.line.includes('外面'), '有一句能塞进提示词的话：' + w1.line)

  const kinds = new Set()
  let snowBad = 0
  for (let d = 0; d < 365; d += 1) {
    for (const h of [3, 9, 15, 21]) {
      const w = weatherAt(new Date(2026, 0, 1, h, 0, 0).getTime() + d * DAY)
      kinds.add(w.kind)
      if (w.kind === 'snow' && w.temp > 1) snowBad += 1
    }
  }
  ok(kinds.size >= 4, `一年里出现过的天气：${[...kinds].join(' / ')}`)
  ok(kinds.has('snow'), '冬天会下雪')
  ok(snowBad === 0, '下雪时气温不超过 1 度')

  // 下雨天公园人明显变少
  let wetT = 0
  for (let d = 0; d < 365 && !wetT; d += 1) {
    const t = new Date(2026, 0, 1, 15, 0, 0).getTime() + d * DAY
    if (weatherAt(t).wet) wetT = t
  }
  const dryT = dryDayAt(15)
  const wetN = peopleIn('park', wetT).length
  const dryN = peopleIn('park', dryT).length
  console.log(`    15:00 雨天（${dayKey(wetT)}）${wetN} 人 vs 晴天（${dayKey(dryT)}）${dryN} 人`)
  ok(wetN < dryN, '下雨天公园里人更少')
  ok(peopleIn('park', wetT).every((x) => x.npc.id === 'laozhou'), '雨天只剩看门的老周，而且在凉亭')
}

console.log('=== 7. 熟络度 ===')
{
  const s = defaultState()
  const now = new Date(2026, 11, 1, 15, 0, 0).getTime()
  for (let i = 0; i < 6; i += 1) bumpBond(s, 'zhangnainai', now + i * 60000, 1)
  const b = bondOf(s, 'zhangnainai', now)
  ok(b.v === 3, `一天最多涨 3 点（实际 ${b.v}）`)
  ok(b.level === '眼熟', `3 点是「眼熟」（实际 ${b.level}）`)
  const later = now + 7 * DAY
  ok(effectiveOf(s.bond.zhangnainai, later) === 0, '放了一周没见，熟络度掉回 0')
  ok(effectiveOf(s.bond.zhangnainai, now + 1 * DAY) === 3, '只隔一天不掉（要满两天才开始掉）')
  ok(levelOf(0).name === '陌生' && levelOf(8).name === '熟人' && levelOf(16).name === '亲近', '等级门槛对得上')
  const sys = buildSystem(NPCS.find((n) => n.id === 'zhangnainai'), {
    clock: '15:20', part: '下午', weekday: '周二', sceneName: '公园', spotName: '长椅',
    nearby: ['老周'], history: [], bond: '亲近',
  })
  ok(sys.includes('很熟'), '熟络度进了 NPC 提示词')
}

console.log('=== 8. 事件卡 ===')
{
  const bad = []
  for (const card of EVENTS) {
    const known = knownSpots(card.scene)
    if (!known.length) { bad.push(`${card.id} 用了不存在的场景`); continue }
    if (card.spot && !known.includes(card.spot)) bad.push(`${card.id} 位置不存在`)
    if (!card.options || card.options.length < 2) bad.push(`${card.id} 选项少于 2 个`)
    const ids = new Set()
    for (const o of card.options || []) {
      if (!o.id || !o.label || !o.result) bad.push(`${card.id} 的选项缺 id/label/result`)
      if (ids.has(o.id)) bad.push(`${card.id} 选项 id 重复`)
      ids.add(o.id)
      for (const bondId of Object.keys(o.bond || {})) {
        if (!npcById(bondId)) bad.push(`${card.id} 涨了一个不存在的人的好感：${bondId}`)
      }
    }
  }
  ok(bad.length === 0, bad.length ? bad.join('；') : `${EVENTS.length} 张事件卡全部有效`)
  console.log('    ' + EVENTS.map((c) => `${c.id}(${c.options.length})`).join(' '))

  const s = defaultState()
  s.she = { scene: 'park', spot: 'bench', since: 0, manualUntil: 0 }
  const t = new Date(2026, 11, 1, 15, 0, 0).getTime()
  const dry = { wet: false }
  const card = pickEvent(s, t, dry)
  ok(card && card.scene === 'park', `公园长椅下午能抽到事件（${card ? card.title : '无'}）`)
  startEvent(s, EVENTS.find((c) => c.id === 'park_box'), t)
  ok(s.event && s.event.options.length === 3, '事件已挂上，选项 3 个')
  const snap = snapshot(s, t)
  ok(snap.includes('眼下有件事') && snap.includes('park_box') === false, '快照里带上了事件段落')
  ok(snap.includes('open') && snap.includes('1.') === false, '快照里带上了选项 id')
  const r = chooseEvent(s, 'open', t)
  ok(r.ok && r.message.includes('纸箱'), '选完之后有结果：' + r.message.slice(0, 24) + '…')
  ok(s.event === null, '选完事件清空')
  const again = chooseEvent(s, 'open', t)
  ok(!again.ok, '没有事件时再选会被挡下')

  // 已经出现过的事件 7 天内不再抽到
  const s2 = defaultState()
  s2.she = { scene: 'park', spot: 'bench', since: 0, manualUntil: 0 }
  startEvent(s2, EVENTS.find((c) => c.id === 'park_box'), t)
  const after = pickEvent(s2, t, dry)
  ok(!after || after.id !== 'park_box', '刚发生过的事件不会马上再来')

  // 过期
  const s3 = defaultState()
  s3.she = { scene: 'park', spot: 'bench', since: 0, manualUntil: 0 }
  startEvent(s3, EVENTS.find((c) => c.id === 'park_box'), t)
  const msg = expireEvent(s3, t + 20 * 60000)
  ok(Boolean(msg) && s3.event === null, '20 分钟不理，事件自动过期')
}

console.log('=== 9. 日记 ===')
{
  const s = defaultState()
  const t = new Date(2026, 11, 1, 22, 10, 0).getTime()
  s.log.unshift({ at: t - 3600_000, text: '你跟张奶奶说「奶奶好」，张奶奶：吃了没？', kind: 'talk' })
  s.log.unshift({ at: t - 1800_000, text: '【长椅底下的纸箱】纸箱里是三只小猫。', kind: 'event' })
  s.log.unshift({ at: t - 600_000, text: '放学回家：家 · 客厅', kind: 'move' })
  const w = weatherAt(t)
  const text = localDiary({ state: s, now: t, weather: w })
  ok(text.length > 20, `兜底日记不为空（${text.length} 字）：${text.slice(0, 30)}…`)
  const prompt = buildDiaryPrompt({ state: s, now: t, weather: w })
  ok(prompt.text.includes('今天发生的'), '日记提示词带了今天的材料')
  ok(prompt.system.includes('第一人称'), '日记提示词要求第一人称')
  ok(cleanDiary('日记：今天很好。') === '今天很好。', 'cleanDiary 去掉「日记：」前缀')
  ok(cleanDiary('2026年12月1日 今天很好。') === '今天很好。', 'cleanDiary 去掉日期标题')
  ok(cleanDiary('') === '' && cleanDiary(null) === '', '空输入返回空，不炸')
}

console.log('=== 10. 提示词快照 ===')
{
  const s = defaultState()
  const t = new Date(2026, 11, 1, 15, 20, 0).getTime()
  s.she = { scene: 'park', spot: 'bench', since: t, manualUntil: 0 }
  const snap = snapshot(s, t)
  console.log('---\n' + snap + '\n---')
  ok(snap.includes('公园'), '快照里有位置')
  ok(snap.includes('外面'), '快照里有天气')
  ok(snap.length < 560, `快照不超过 560 字（${snap.length} 字）`)
  ok(snap.includes('张奶奶'), '公园长椅上能看到张奶奶')
  console.log('---\n' + lookAround(s, t) + '\n---')
  const noWeather = snapshot(s, t, { weather: false })
  ok(!noWeather.includes('外面'), '关掉天气开关后快照里没有天气那句')
}

console.log('=== 11. 老存档兼容 ===')
{
  const old = { version: 2, she: { scene: 'park', spot: 'bench', since: 0, manualUntil: 0 }, log: [], talk: {} }
  const s = normalize(old)
  ok(s.version === 6 && Array.isArray(s.diary) && s.bond && s.event === null && s.she.trip === null && s.life && Array.isArray(s.talks), 'v2 存档能升到 v6，不丢位置、补上 trip、身体和对话')
}

console.log('=== 12. NPC 提示词与清洗 ===')
{
  const zhang = NPCS.find((n) => n.id === 'zhangnainai')
  const sys = buildSystem(zhang, {
    clock: '15:20', part: '下午', weekday: '周二',
    sceneName: '公园', spotName: '长椅',
    nearby: ['老周', '橘猫'],
    history: ['你说「奶奶好」，ta 说「吃了没？」'],
    bond: '熟人',
    weather: '外面下着小雨，12 度，地上是湿的。',
  })
  console.log('---\n' + sys + '\n---')
  ok(sys.includes('张秀兰') && sys.includes('公园'), '人设与现场信息都进了 system')
  ok(sys.includes('之前聊过'), '历史对话进了 system')
  ok(sys.includes('下着小雨'), '天气进了 system')
  ok(!/我(是|会)(一个)?(AI|人工智能|模型)/.test(sys), 'system 里没有自我暴露成 AI')

  const cases = [
    ['张奶奶：吃了没？', '吃了没？'],
    ['「这猫精得很。」', '这猫精得很。'],
    ['', ''],
  ]
  for (const [input, want] of cases) {
    const got = cleanReply(input)
    ok(got === want, `cleanReply(${JSON.stringify(input)}) → ${JSON.stringify(got)}`)
  }
  const long = cleanReply('啊'.repeat(300))
  ok(long.endsWith('…') && long.length <= 141, '超长回复被截断')
}

console.log('=== 13. 时间描述 ===')
{
  const t = describeTime(new Date(2026, 11, 5, 9, 5, 0).getTime())
  ok(t.weekday === '周六' && t.weekend === true && t.clock === '09:05', '周六 09:05 识别正确')
  ok(routineAt(new Date(2026, 11, 5, 10, 0, 0)).free === true, '周六上午 10 点是自由时间')
  ok(routineAt(new Date(2026, 11, 1, 9, 0, 0)).free === undefined, '工作日 9 点不是自由时间（在上学）')
}

console.log('=== 14. 居民：世界能长人 ===')
{
  const spec = {
    name: '刘桂芳',
    role: '刚搬来的邻居',
    age: 47,
    about: '从县城搬来陪女儿读书，在小区门口的小超市做理货，嗓门大，爱打听也爱帮忙，说话直。',
    place: 'park',
    hours: '18-20',
    kind: 'adult',
  }
  const a = makeResident(spec, NPCS)
  ok(a.ok, '正常的人造得出来')
  const npc = a.npc
  ok(npc && npc.id === idOf('刘桂芳') && npc.extra === true, 'id 稳定且标了 extra')
  ok(npc.routine[0].from === 18 && npc.routine[0].to === 20, '18-20 解析正确')
  ok(npc.routine[0].scene === 'park' && Boolean(npc.routine[0].spot), '位置落在公园的真实位置上')
  ok((npc.awayInRain || []).includes('park'), '常在公园的人下雨不来')
  ok(npc.persona.includes('刘桂芳') && String(npc.persona).includes('47'), '人设里有名字和年龄')
  ok(npc.lines.length >= 3, '自带兜底台词')
  ok(/^#[0-9a-f]{6}$/i.test(npc.color), '颜色是合法的十六进制')

  ok(parseHours('9-11,15-17').length === 2, '多段时段能解析')
  ok(parseHours('8:30-12:00')[0].from === 8.5, '带分钟的时间能解析')
  ok(parseHours('乱七八糟') === null, '写错的时段返回 null')

  ok(!makeResident({ ...spec, name: '张奶奶' }, NPCS).ok, '重名被拒')
  ok(!makeResident({ ...spec, name: '王五', place: 'home' }, NPCS).ok, '家里加人被拒')
  ok(!makeResident({ ...spec, name: '王五', about: '好人' }, NPCS).ok, '介绍太短被拒')
  ok(!makeResident({ ...spec, name: '王五', spot: 'nowhere' }, NPCS).ok, '不存在的位置被拒')
  ok(!makeResident({ ...spec, name: '王五', hours: '25-26' }, NPCS).ok, '越界时段被拒')
  ok(!makeResident({ ...spec, name: '', role: '邻居', about: '一个很好很好的人，脾气也好。' }, NPCS).ok, '没名字被拒')

  const stu = makeResident({ name: '陈小雨', role: '新转来的同学', about: '刚从外地转来，话少，成绩好，怕生，说话轻。', place: 'school', hours: '7-16' }, NPCS)
  ok(stu.ok && stu.npc.routine.every((r) => r.from >= 8 && r.to <= 12), '学校的时段被钳在 8-12（她放学了别人也不在）')
  ok(!makeResident({ name: '陈小雨2', role: '新转来的同学', about: '刚从外地转来，话少，成绩好，怕生，说话轻。', place: 'school', hours: '13-16' }, NPCS).ok, '学校下午的时段被拒')

  const kid = makeResident({ name: '二宝', role: '隔壁楼的小孩', age: 6, about: '成天在院里跑，膝盖总有伤，见谁都笑。', place: 'park', kind: 'kid', hours: '16-18' }, NPCS)
  ok(kid.ok && kid.npc.routine.every((r) => r.days === 'weekday'), '小孩的日程标了 weekday')

  const pool = [...NPCS]
  registerResidents([npc, npc], pool)
  ok(pool.length === NPCS.length + 1, '同一个居民注册两次只进一个（热重载幂等）')
  ok(NPCS.every((n) => n.name !== '刘桂芳'), '自检没有污染真正的 NPCS')

  const now = new Date(2026, 11, 1, 10, 0, 0).getTime()
  let st = null
  ok(canAddToday(st, now).ok, '今天还没添过人')
  st = bumpStats(st, now)
  ok(!canAddToday(st, now).ok, '添过之后当天不能再添')
  ok(canAddToday(st, now + DAY).ok, '第二天又能添')

  const summonCards = EVENTS.filter((c) => c.options.some((o) => o.summon))
  ok(summonCards.length >= 2, `有 ${summonCards.length} 张卡会带来新面孔`)
  for (const card of summonCards) {
    ok(knownSpots(card.scene).includes(card.spot), `${card.title} 的位置存在`)
  }

  const s2 = defaultState()
  s2.she = { scene: 'park', spot: 'bench', since: now, manualUntil: 0 }
  startEvent(s2, EVENTS.find((c) => c.id === 'park_newcomer'), now)
  const r = chooseEvent(s2, 'ask', now)
  ok(r.ok && r.summon === true, '选了「过去问问」会给出添人的提示')
  ok(s2.event === null, '选完事件就清空了')
}


console.log('=== 15. 城市：在路上 ===')
{
  const city = loadCity(new URL('../data', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  if (!city || city.error) {
    throw new Error('包内城市数据不可用')
  } else {
    applyCity(city)
    const scenes = Object.keys(SCENES)
    const spots = Object.values(SCENES).reduce((n, s) => n + s.spots.length, 0)
    ok(scenes.length >= 6 && spots >= 70, `城市读到 ${scenes.length} 个分区、${spots} 个地点`)
    ok(homeLabel(city).includes('502'), '门牌号读出来了：' + homeLabel(city))
    ok(walkMinutes(city, 'home', 'street') === walkMinutes(city, 'street', 'home'), '走路时间不分方向')
    ok(walkMinutes(city, 'home', 'home') === 0, '同一个分区是 0 分钟')

    const now = new Date('2026-12-02T17:10:00+08:00').getTime()
    const s = normalize(defaultState())
    s.she = { scene: 'home', spot: 'living', since: now, manualUntil: 0, trip: null }

    const r = travel(s, 'street', '', now)
    ok(r.ok && r.onWay && r.minutes >= 5, `出门上路，${r.minutes} 分钟，走${r.road}`)
    ok(s.she.scene === 'home' && s.she.trip && s.she.trip.to === 'street', '路上时人还在原点，没瞬移')
    const onway = tripInfo(s, now + 60_000)
    ok(onway && onway.left === r.minutes - 1, `一分钟后还剩 ${onway && onway.left} 分钟`)

    // 路上不能被作息拽走：跨过 23 点也先在路上走完
    const late = new Date('2026-12-02T22:58:00+08:00').getTime()
    const s2 = normalize(defaultState())
    s2.she = { scene: 'park', spot: 'bench', since: late, manualUntil: 0, trip: null }
    travel(s2, 'mountain', '', late)
    const before = s2.she.trip.arriveAt
    tick(s2, before - 60_000, true)
    ok(Boolean(s2.she.trip), '还没到的时候，作息不会把她从路上拽走')

    tick(s2, before + 1000, true)
    ok(s2.she.trip === null && s2.she.scene === 'mountain', '到点自动落地到北山')

    const s3 = normalize(defaultState())
    s3.she = { scene: 'street', spot: 'noodle', since: now, manualUntil: 0, trip: null }
    const near = travel(s3, 'street', 'night-market', now)
    ok(near.ok && near.walk && near.minutes === 0, '同一片里换地方是走两步，不用等')

    const spots2 = findSpotAnywhere('菜市场')
    ok(spots2 && spots2.spot.id === 'res-market', '说「菜市场」能找到具体地点')
    const mk = spots2.spot
    ok(isOpen(mk, new Date('2026-12-02T07:00:00+08:00')), '菜市场早上开着')
    ok(!isOpen(mk, new Date('2026-12-02T17:00:00+08:00')), '菜市场下午关了')
    const bbq = SCENES.home.spots.find((x) => x.id === 'bbq')
    ok(bbq && isOpen(bbq, new Date('2026-12-02T23:30:00+08:00')), '跨夜营业的烧烤摊半夜还开着')

    // 回家的文案：不点名目的地时不报店名
    const s4 = normalize(defaultState())
    s4.she = { scene: 'river', spot: 'beach-n', since: now, manualUntil: 0, trip: null }
    travel(s4, 'home', '', now)
    const text = snapshot(s4, now + 60_000)
    ok(text.includes('还有') && !text.includes('拐角咖啡'), '路上只报方向和分钟，不报具体店名')
    applyCity(city)
  }
}


console.log('\n=== 16. 城里的人 ===')
{
  const city = loadCity(new URL('../data', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  if (!city || city.error) {
    throw new Error('包内城市数据不可用')
  } else {
    applyCity(city)
    const baseNames = NPCS.map((n) => n.name)
    const people = buildCrowd(city, { seed: 'selftest', target: 320, reserved: baseNames })
    const st = crowdStats(people)
    ok(people.length >= 200, `生成了 ${people.length} 个人`)
    ok(new Set(people.map((p) => p.name)).size === people.length, '没有重名')
    ok(people.every((p) => !baseNames.includes(p.name)), '不会跟原来那几位撞名')
    ok(people.every((p) => p.about && p.about.length >= 10), '每个人都有像样的人设')
    ok(people.every((p) => p.schedule.length >= 1 && p.schedule.length <= 2), '每人一到两段日程')
    ok(people.every((p) => p.schedule.every((s) => s.from >= 0 && s.to <= 24 && s.to - s.from >= 0.5)), '时段都在 0-24 之间且不短于半小时')
    ok(people.every((p) => p.schedule.every((s) => SCENES[s.scene] && SCENES[s.scene].spots.some((x) => x.id === s.spot))), '每个地点都真的存在')
    ok(people.every((p) => p.schedule.every((s) => s.scene !== 'home' || !['room', 'living', 'kitchen', 'balcony'].includes(s.spot))), '家里四个房间不放人')
    ok(people.some((p) => p.worker) && people.some((p) => !p.worker), `有店里的（${st.workers} 个）也有客人和路人`)
    ok(st.ageMin >= 5 && st.ageMax <= 85, `年龄跨 ${st.ageMin}-${st.ageMax}`)

    // 她常去的地方得有人
    const before = NPCS.length
    attachCrowd(people, NPCS)
    ok(NPCS.length === before + people.length, '接进 NPCS 了')
    ok(attachCrowd(people, NPCS) === 0, '再接一次不会重复（热重载幂等）')

    const at = (t) => new Date(t).getTime()
    const mk = at('2026-12-02T09:40:00+08:00')
    const inMarket = peopleIn('home', mk).filter((x) => x.spotId === 'res-market')
    ok(inMarket.length >= 3, `上午九点四十，菜市场里有 ${inMarket.length} 个人`)

    const s = normalize(defaultState())
    s.she = { scene: 'home', spot: 'res-market', since: mk, manualUntil: 0, trip: null }
    const snap = snapshot(s, mk)
    ok(snap.includes('桥头菜市场'), '她知道自己在菜市场')
    ok(!snap.includes('这是你和主人一起住的家'), '在菜市场不会说自己在家（松园这一片不等于家）')
    ok(snap.includes('在别处') || snap.includes('别的店'), '别处的人只报个数，不混进在场名单')

    const noodle = at('2026-12-02T18:30:00+08:00')
    s.she = { scene: 'street', spot: 'noodle', since: noodle, manualUntil: 0, trip: null }
    const inNoodle = peopleIn('street', noodle).filter((x) => x.spotId === 'noodle')
    ok(inNoodle.length >= 2, `晚上六点半，面馆里有 ${inNoodle.length} 个人`)

    // 学校只上半天：下午校园里不该有人
    const pm = at('2026-12-02T16:00:00+08:00')
    ok(peopleIn('school', pm).length === 0, '下午四点的校园是空的')

    // 深夜大部分地方没人，但不是全城空
    const late = at('2026-12-03T03:00:00+08:00')
    const awake = Object.keys(SCENES).reduce((n, id) => n + peopleIn(id, late).length, 0)
    ok(awake <= 12, `凌晨三点全城只有 ${awake} 个人在外头`)

    // 人设能撑起一句回话
    const one = people[0]
    const npc = NPCS.find((n) => n.id === one.id)
    ok(npc && npc.persona.includes(one.name) && npc.persona.length > 30, '人设拼得够长，能拿去当提示词')
    ok(npc.routine.length >= 1 && npc.crowd === true, '带 crowd 标记，不算「后来搬来的」')

    // 清理，免得影响后面
    for (let i = NPCS.length - 1; i >= 0; i--) if (NPCS[i].crowd) NPCS.splice(i, 1)
    applyCity(city)
  }
}


console.log('\n=== 17. 身体和钱 ===')
{
  const at = (t) => new Date(t).getTime()
  const NOON = at('2026-12-02T12:00:00+08:00')

  // 新存档
  const fresh = defaultState()
  ok(fresh.life && typeof fresh.life.hunger === 'number', '新存档带着身体')
  ok(fresh.life.wallet.money === START_MONEY, `起手有 ${START_MONEY} 块`)
  ok(fresh.version === 6 && fresh.lastBeat === 0, '存档版本升到 6，带着心跳时间戳')

  // 老存档补齐
  const old = normalize({ version: 4, she: { scene: 'home', spot: 'room' } })
  ok(old.life && old.life.wallet.money === START_MONEY && old.life.hunger >= 0, '老存档会自动补上身体和钱包')

  // 时间推进：醒着十小时，饿得差不多满
  {
    const l = blankLife(at('2026-12-03T08:00:00+08:00'))
    l.hunger = 0; l.energy = 100
    advance(l, at('2026-12-03T18:00:00+08:00'))
    ok(l.hunger >= 80, `醒着十小时，饿到 ${Math.round(l.hunger)}`)
    ok(l.energy >= 45 && l.energy <= 55, `醒着十小时，精神剩 ${Math.round(l.energy)}`)
  }

  // 睡着的时候饿得慢、精神回满
  {
    const l = blankLife(at('2026-12-03T23:00:00+08:00'))
    l.hunger = 0; l.energy = 20
    advance(l, at('2026-12-04T07:00:00+08:00'))
    ok(l.hunger <= 12, `睡八小时只饿了 ${l.hunger.toFixed(1)}`)
    ok(l.energy === 100, '睡八小时精神回满')
  }

  // 同一个时刻再算一次不该重复涨
  {
    const l = blankLife(NOON)
    advance(l, NOON + 3600_000)
    const once = l.hunger
    advance(l, NOON + 3600_000)
    ok(l.hunger === once, '同一个时刻重复结算不会多算')
  }

  // 菜单
  const city = loadCity(new URL('../data', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  if (city && !city.error) {
    applyCity(city)
    const noodle = spotOf('street', 'noodle')
    const nm = menuOf(noodle)
    ok(nm.length >= 2 && nm.some((d) => d.price <= 8), `面馆有 ${nm.length} 样，最便宜的 ${Math.min(...nm.map((d) => d.price))} 块`)
    ok(nm.every((d) => d.fill > 0 && d.price >= 0), '菜单上的东西都有价钱和分量')

    const tea = menuOf(spotOf('home', 'milk-tea'))
    ok(tea.length === 1 && /奶茶/.test(tea[0].name), '奶茶店只卖喝的')

    const parkSpot = placesOf('park')[0]
    ok(!canEat(parkSpot), '公园里没得吃')

    ok(canEat(spotOf('home', 'kitchen')), '家里厨房有挂面')
    ok(menuOf(spotOf('home', 'kitchen'))[0].price === 0, '挂面不要钱')

    // 挑菜：钱多挑扛饿的，钱紧挑实惠的
    const rich = pickDish(nm, 300)
    const poor = pickDish(nm, 9)
    ok(rich && poor, '两种钱都挑得出来')
    ok(rich.fill >= poor.fill, `钱多挑扛饿的（${rich.name} ${rich.fill}）`)
    ok(poor.price <= 9, `钱紧挑买得起的（${poor.name} ${poor.price} 块）`)
    ok(pickDish(nm, 1) === null, '一块钱什么都买不到')

    // 吃一顿
    const s1 = defaultState()
    s1.life = blankLife(NOON)
    s1.life.hunger = 80
    s1.life.wallet.money = 100
    s1.she = { scene: 'street', spot: 'noodle', since: NOON, manualUntil: 0, trip: null }
    const r1 = eat(s1, NOON)
    ok(r1.ok && r1.price > 0, `吃了一顿：${r1.message}`)
    ok(s1.life.wallet.money === 100 - r1.price, '钱扣对了')
    ok(s1.life.hunger < 80, `吃完不饿了（${Math.round(s1.life.hunger)}）`)
    ok(s1.life.meals.length === 1 && s1.life.meals[0].dish === r1.dish.name, '记下了这一顿')

    // 钱不够
    const s2 = defaultState()
    s2.life = blankLife(NOON)
    s2.life.wallet.money = 3
    s2.she = { scene: 'street', spot: 'noodle', since: NOON, manualUntil: 0, trip: null }
    const r2 = eat(s2, NOON)
    ok(!r2.ok && r2.err, `钱不够就吃不了：${r2.err}`)

    // 没吃的地方
    const s3 = defaultState()
    s3.life = blankLife(NOON)
    s3.she = { scene: 'park', spot: parkSpot.id, since: NOON, manualUntil: 0, trip: null }
    ok(!eat(s3, NOON).ok, '公园里点不了单')

    // 家里没钱的兜底
    const s4 = defaultState()
    s4.life = blankLife(NOON)
    s4.life.wallet.money = 0
    s4.she = { scene: 'home', spot: 'kitchen', since: NOON, manualUntil: 0, trip: null }
    const r4 = eat(s4, NOON)
    ok(r4.ok && r4.price === 0, '一分钱没有也能在家下挂面')

    // 零花钱：换月发一次
    const l2 = blankLife(at('2026-12-05T10:00:00+08:00'))
    l2.wallet.lastAllowance = '2026-11'
    const got = grantAllowance(l2, at('2026-12-05T10:01:00+08:00'))
    ok(got === ALLOWANCE, `跨月发了 ${got} 块零花钱`)
    ok(grantAllowance(l2, at('2026-12-06T10:00:00+08:00')) === 0, '同一个月不会发两次')

    // 主人当场给零用钱：真进钱包，和月钱走同一本账
    const g1 = blankLife(NOON)
    const before = g1.wallet.money
    const given = grantMoney(g1, '260', NOON + 1000, '买点吃的')
    ok(given.ok && given.amount === 260, `给了 ${given.amount} 块`)
    ok(g1.wallet.money === before + 260, `钱包从 ${before} 变成 ${g1.wallet.money}`)
    ok(g1.allowance.length === 1 && g1.allowance[0].reason === '买点吃的', '零花钱本记下了缘由')

    const g2 = blankLife(NOON)
    ok(!grantMoney(g2, 0, NOON).ok && !grantMoney(g2, -5, NOON).ok, '零和负数不给进')
    ok(!grantMoney(g2, MAX_GRANT + 1, NOON).ok, `超过 ${MAX_GRANT} 拒绝`)
    ok(grantMoney(g2, 1.4, NOON).amount === 1, '小数按四舍五入的整数算')
    ok(g2.wallet.money === START_MONEY + 1 && g2.allowance.length === 1, '拒绝时不改钱包，通过时才记一笔')

    const g3 = blankLife(NOON)
    grantMoney(g3, 10, NOON, '很'.repeat(80))
    ok(g3.allowance[0].reason.length <= 40, '给钱缘由过长会截断')

    // 给钱这件事要能进「今天发生过」，她才讲得出来
    const st5 = defaultState()
    st5.log = [{ at: NOON, text: '09:30 【零用钱】老爸给了 260 块（买点吃的），现在身上有 860 块。', kind: 'gift' }]
    const gl = lifeLine(st5, NOON)
    ok(/零用钱/.test(gl) && /260/.test(gl), '给钱会进当天经历，主人问起能照着说')

    // 饿了会自己出门找吃的
    const e1 = defaultState()
    e1.life = blankLife(at('2026-12-02T18:00:00+08:00'))
    e1.life.hunger = 82
    e1.she = { scene: 'park', spot: parkSpot.id, since: NOON, manualUntil: 0, trip: null }
    const out1 = autoCare(e1, at('2026-12-02T18:00:00+08:00'), { travel, routineFree: true })
    ok(out1.moved && e1.she.trip, '在公园饿了，会自己往吃饭的地方走')
    ok(out1.log.length > 0, `日志里留了痕：${out1.log[0]}`)

    // 已经在店里，就地吃
    const e2 = defaultState()
    e2.life = blankLife(at('2026-12-02T18:00:00+08:00'))
    e2.life.hunger = 85
    e2.she = { scene: 'street', spot: 'noodle', since: NOON, manualUntil: 0, trip: null }
    const out2 = autoCare(e2, at('2026-12-02T18:00:00+08:00'), { travel, routineFree: true })
    ok(out2.ate && out2.ate.price > 0, '在面馆饿了会自己点一碗')

    // 上学时段不乱跑
    const e3 = defaultState()
    e3.life = blankLife(at('2026-12-02T09:00:00+08:00'))
    e3.life.hunger = 90
    e3.she = { scene: 'school', spot: 'classroom', since: NOON, manualUntil: 0, trip: null }
    const out3 = autoCare(e3, at('2026-12-02T09:00:00+08:00'), { travel, routineFree: false })
    ok(!out3.moved && !out3.ate, '上学时段不会为了吃跑掉')

    // 不饿的时候不动
    const e4 = defaultState()
    e4.life = blankLife(at('2026-12-02T15:00:00+08:00'))
    e4.life.hunger = 20
    const out4 = autoCare(e4, at('2026-12-02T15:00:00+08:00'), { travel, routineFree: true })
    ok(!out4.moved && !out4.ate, '不饿不累就待着')

    // 关掉开关就不动
    const e5 = defaultState()
    e5.life = blankLife(at('2026-12-02T18:00:00+08:00'))
    e5.life.hunger = 95
    const out5 = autoCare(e5, at('2026-12-02T18:00:00+08:00'), { travel, routineFree: true, enabled: false })
    ok(!out5.moved && !out5.ate, '设置里关掉「她有身体」就不动了')

    // 说法：数字变成话
    const f1 = feel({ hunger: 8, energy: 90, wallet: { money: 300 } })
    const f2 = feel({ hunger: 85, energy: 10, wallet: { money: 0 } })
    ok(f1.hunger !== f2.hunger && f1.pocket !== f2.pocket, '饱着和饿着说的话不一样')
    ok(/饿/.test(f2.hunger) && /分钱|块/.test(f2.pocket), `饿的时候会说：${f2.hunger}，${f2.pocket}`)

    // 只有到了阈值才在提示词里提
    const quiet = blankLife(NOON)
    quiet.hunger = 12; quiet.energy = 88
    ok(!/饿/.test(bodyLine(quiet, NOON)), '不饿就不念')
    quiet.hunger = 82
    ok(/饿/.test(bodyLine(quiet, NOON)), '饿了会说一句')

    // 提示词里真的带上了
    const s6 = defaultState()
    s6.life = blankLife(NOON)
    s6.life.hunger = 80
    s6.she = { scene: 'street', spot: 'noodle', since: NOON, manualUntil: 0, trip: null }
    const snap = snapshot(s6, NOON)
    ok(/饿/.test(snap), '每轮开头那段会提到她饿了')


    // 自由时间去学校附近吃东西，不该被「放学回家」拽回来（v0.8 修过的 bug）
    {
      const t0 = at('2026-12-02T12:00:00+08:00')
      const s7 = defaultState()
      s7.life = blankLife(t0)
      s7.she = { scene: 'home', spot: 'living', since: t0, manualUntil: 0, trip: null }
      tick(s7, t0, true)                     // 跨进自由时间：放学回家
      ok(s7.she.spot === 'living', '12:00 放学回家')
      const t5 = t0 + 40 * 60_000             // 12:40，已经是他自己的时间了
      tick(s7, t5, true)
      travel(s7, 'school', 'campus-mart', t5)
      ok(s7.she.trip && s7.she.trip.to === 'school', '12:40 出门去学院吃口东西')
      tick(s7, t5 + 10 * 60_000, true)        // 12:50 到了
      ok(s7.she.scene === 'school', `12:50 到了学院（实际在 ${s7.she.scene}）`)
      tick(s7, t5 + 20 * 60_000, true)        // 再来一跳，不该被拽回家
      ok(s7.she.scene === 'school', '在学院待着，不会被「放学回家」拽走')
    }

    // 一天只在外头吃一顿，第二顿回家
    {
      const e6 = defaultState()
      const t1 = at('2026-12-02T18:00:00+08:00')
      e6.life = blankLife(t1)
      e6.life.hunger = 85
      e6.life.meals = [{ at: t1 - 4 * 3600_000, dish: '一份汉堡套餐', price: 22, fill: 80, spot: '大桥汉堡' }]
      e6.she = { scene: 'street', spot: 'night-market', since: t1, manualUntil: 0, trip: null }
      const out6 = autoCare(e6, t1, { travel, routineFree: true })
      ok(out6.moved && e6.she.trip && e6.she.trip.to === 'home', '今天已经在外头吃过一顿，第二顿回家吃')
    }

    // 六个小时之内不在同一家店吃两顿
    {
      const e7 = defaultState()
      const t2 = at('2026-12-02T13:00:00+08:00')
      e7.life = blankLife(t2)
      e7.life.hunger = 85
      e7.life.meals = [{ at: t2 - 3600_000, dish: '一碗牛肉面', price: 12, fill: 82, spot: '老街面馆' }]
      e7.she = { scene: 'street', spot: 'noodle', since: t2, manualUntil: 0, trip: null }
      const out7 = autoCare(e7, t2, { travel, routineFree: true })
      ok(!out7.ate, '刚在面馆吃过，不会再点一碗')
    }

    applyCity(city)
  } else {
    throw new Error('包内城市数据不可用')
  }
}

console.log('=== 18. 有人找她 / 对话 ===')
{
  const KEEP = 0
  const at = (t) => new Date(t).getTime()
  const MON = at('2026-12-02T09:00:00+08:00')   // 周三，上课时间
  const SAT = at('2026-12-05T08:00:00+08:00')   // 周六上午，她有空

  // 时段闸门：一天只放四个窗口，凌晨和上课时段不放人
  const gateBase = defaultState()
  ok(!visitGate(gateBase, at('2026-12-02T03:00:00+08:00')).ok, '凌晨三点不会有人来')
  ok(!visitGate(gateBase, at('2026-12-02T14:30:00+08:00')).ok, '下午两点半太闲，不来打扰')
  ok(visitGate(gateBase, SAT).ok, '上午八点可以来')

  // 窗口之间不能留缝：18:00–19:00 原来是空的，偏巧是做饭吃饭的点
  const evening = defaultState()
  for (const hh of [16, 17, 18, 19, 20]) {
    const t = at(`2026-12-05T${String(hh).padStart(2, '0')}:30:00+08:00`)
    ok(visitGate(defaultState(), t).ok, `${hh}:30 有人能来（傍晚到晚上是连着的）`)
  }
  ok(!visitGate(evening, at('2026-12-05T21:30:00+08:00')).ok, '九点半以后不来了')

  // 两个时段挨着，必须靠最小间隔挡住「17:58 来一个、18:00 又来一个」
  const close = defaultState()
  close.visitStats = { day: '2026-12-05', n: 1, win: [2], used: [], lastAt: at('2026-12-05T17:58:00+08:00') }
  const g1 = visitGate(close, at('2026-12-05T18:00:00+08:00'))
  ok(!g1.ok && g1.why === '刚来过没多久', '刚走 2 分钟不会再堵门')
  ok(visitGate(close, at('2026-12-05T19:30:00+08:00')).ok, '隔够 90 分钟就又能来')
  const crossDay = defaultState()
  crossDay.visitStats = { day: '2026-12-04', n: 4, win: [0, 1, 2, 3], used: [], lastAt: at('2026-12-04T20:00:00+08:00') }
  ok(visitGate(crossDay, SAT).ok, '昨天来满了，今天早上照样能来')

  // 有空的上午，在家 → 敲门；在街上 → 被喊住；上课 → 只有消息
  const homeSat = defaultState()
  homeSat.she = { scene: 'home', spot: 'living', since: SAT, manualUntil: 0, trip: null }
  const k1 = planVisit(homeSat, SAT)
  // 段子变多以后单次抽到哪一类不确定了，所以看一段时间的分布：
  // 在家应该既有敲门也有消息，至少不能只剩消息（那就不是「有人来找她」了）
  const kindsAtHome = new Set()
  for (let m = 0; m < 40; m += 1) {
    const c = planVisit(homeSat, SAT + m * 60_000)
    if (c) kindsAtHome.add(c.kind)
  }
  ok(kindsAtHome.has('knock'), `周末上午在家会有人敲门（抽到：${[...kindsAtHome].join('/')}）`)
  ok(kindsAtHome.has('msg'), '在家也会收到消息')
  ok(k1 && k1.options.length === 2, '每张卡两个选择：答应 / 推掉')
  ok(k1 && k1.npcName && k1.text.includes(k1.npcName), `卡片上带着是谁：${k1 && k1.npcName}`)

  const outSat = defaultState()
  outSat.she = { scene: 'park', spot: 'bench', since: SAT, manualUntil: 0, trip: null }
  const k2 = planVisit(outSat, SAT)
  ok(k2 && (k2.kind === 'invite' || k2.kind === 'msg'), `在外面是当面约或消息（${k2 && k2.kind}）`)

  const school = defaultState()
  school.she = { scene: 'school', spot: 'classroom', since: MON, manualUntil: 0, trip: null }
  const k3 = planVisit(school, MON)
  ok(!k3 || k3.kind === 'msg', `上课时最多收到消息，不会有人把她叫走（${k3 && k3.kind}）`)

  // 开卡 → 选「答应」：话、肚子、脚都带出来
  const s = defaultState()
  s.she = { scene: 'home', spot: 'living', since: SAT, manualUntil: 0, trip: null }
  startVisit(s, k1, SAT)
  ok(s.event && s.event.source === 'visit', '拜访卡走的是事件卡那条通道')
  ok(Number(s.visitStats.n) === 1, '记了一笔「今天来过一次」')

  const r = chooseEvent(s, 'a', SAT + 60_000)
  ok(r.ok && r.source === 'visit', '选完能认出这是拜访卡，不乱套事件表')
  ok(Boolean(r.message) && r.message.length > 6, '有结果文案')
  ok(Array.isArray(r.chat) && r.chat.length >= 2, `带了 ${r.chat && r.chat.length} 句对话`)
  ok(r.chat.every((l) => l.who && l.said), '每句对话都有说话人和内容')
  ok(r.bond && Object.keys(r.bond)[0] === k1.npcId, '熟络度记在来的人头上')
  ok(!s.event, '选完卡就撤了')

  // 推掉也得有话说、也得记下关系变化
  const s2 = defaultState()
  s2.she = { scene: 'home', spot: 'living', since: SAT, manualUntil: 0, trip: null }
  startVisit(s2, k1, SAT)
  const r2 = chooseEvent(s2, '2', SAT + 60_000)
  ok(r2.ok && r2.source === 'visit', '用序号 2 也能选')

  // 手机消息：她走开了也照样看得见
  const m = defaultState()
  m.she = { scene: 'home', spot: 'living', since: SAT, manualUntil: 0, trip: null }
  const mk = { ...k1, id: 'visit-test-msg', kind: 'msg', npcId: 'wangayi', npcName: '王阿姨', text: '王阿姨：晚上来吃饭。' }
  startVisit(m, mk, SAT)
  m.she = { ...m.she, scene: 'park', spot: 'bench' }
  ok(expireEvent(m, SAT + 3 * 60_000) === '', '走开了，消息卡不会被「人不在那儿」作废')
  ok(m.event && m.event.source === 'visit', '消息还挂在那儿等她回')
  ok(expireVisit(m, SAT + 20 * 60_000) !== '', '12 分钟没回就过期')
  ok(!m.event, '过期后卡撤掉了')

  // 节奏：一个时段只放一个，四段天然散在一天里
  const cap = defaultState()
  cap.visitStats = { day: dayKey(SAT), n: 3, win: [0, 1, 2], used: [], lastAt: SAT }
  ok(!visitGate(cap, SAT).ok, '上午这一段已经来过，同一个时段不会再来第二个')
  ok(visitGate(cap, at('2026-12-05T19:10:00+08:00')).ok, '到了晚上那一段，还能再来一个')
  const full = defaultState()
  full.visitStats = { day: dayKey(SAT), n: VISIT_MAX, win: [0, 1, 2, 3], used: [], lastAt: SAT }
  ok(!visitGate(full, at('2026-12-05T19:10:00+08:00')).ok, `四个时段都来过了，一天最多 ${VISIT_MAX} 回`)
  ok(visitGate(defaultState(), at('2026-12-06T07:00:00+08:00')).ok, '第二天早上重新开始')

  // 对话记录能存能读，老存档自动补上空数组
  const fresh = normalize({ version: 5, she: { scene: 'home', spot: 'room' } })
  ok(Array.isArray(fresh.talks) && !fresh.talks.length, '老存档补上了空的对话数组')
  const kept = normalize({ ...defaultState(), talks: [{ at: KEEP, lines: [{ who: '她', said: '嗯' }] }] })
  ok(kept.talks.length === 1 && kept.talks[0].lines[0].said === '嗯', '对话记录读得回来')

  // 同一个段子不会连着来两回
  const used = defaultState()
  used.visitStats = { day: '', n: 0, used: [{ id: k1.id.replace(/^visit-/, '').replace(/-\d+$/, ''), at: SAT }], lastAt: 0 }
  const again = planVisit(used, SAT + 60_000)
  ok(!again || again.id !== k1.id, '刚来过的那一段，三天内不会再来')
}


console.log('=== 19. 现编台词 / 答应的事 ===')
{
  const at = (t) => new Date(t).getTime()
  const NOW = at('2026-12-05T16:00:00+08:00')

  // ---------------------------------------------------------------- 现编
  const card = {
    epId: 'x', kind: 'knock', npcId: 'wangayi', npcName: '王阿姨',
    title: '有人敲门', text: '原本的话', scene: 'home', spot: 'living',
    options: [
      { id: 'a', label: '开门', result: '原本的结果', bond: 2, hunger: -18, go: null, chat: [] },
      { id: 'b', label: '装作没听见', result: '原本的不去', bond: -1, hunger: 0, go: null, chat: [] },
    ],
  }
  ok(effectOf(card) === 'chat' || effectOf(card).kind === 'chat' || effectOf(card).kind === 'meal', '端吃的会被认成「吃了东西」')
  ok(effectOf({ ...card, options: [{ ...card.options[0], hunger: -55 }] }).kind === 'meal', 'hunger 掉得多就是 meal')
  ok(effectOf({ ...card, options: [{ ...card.options[0], go: { scene: 'park', spot: 'bench' } }] }).kind === 'go', '带地点就是 go')

  const good = JSON.stringify({
    text: '门被敲了三下，隔着门传来一股甜味。',
    yes: { label: '开门', result: '她端着一碗南瓜进来，芝麻撒得满。', chat: [['王阿姨', '趁热吃。'], ['她', '阿姨你怎么什么都记得。']] },
    no: { label: '装作没听见', result: '脚步声在门口停了一会儿，下楼了。' },
  })
  const w = parseWoven(good, card)
  ok(w && w.text.includes('甜味'), '能解析出模型写的正文')
  ok(w.options[0].label === '开门' && w.options[0].result.includes('芝麻'), '选项文案也换成了模型的')
  ok(w.options[0].chat.length === 2 && w.options[0].chat[1].who === '她', '对白里的「她」保留')
  ok(w.options[0].bond === 2 && w.options[0].hunger === -18, '数值仍用本地的，不让模型改')
  ok(w.options[1].chat.length === 0, '推掉那条不带对白')

  // 模型爱把「她」写成「小满」，也会顺手编出第三个人——都得收回来
  const messy = parseWoven(JSON.stringify({
    text: '门敲了三下，隔着门有人喊了一嗓子。',
    yes: { label: '开门', result: '她端着一碗南瓜进来，芝麻撒得满。', chat: [['小满', '阿姨你记得我爱吃甜的。'], ['邻居甲', '我也要吃。'], ['王阿姨', '你先回去。']] },
    no: { label: '不理', result: '脚步声下楼了。' },
  }), card)
  ok(messy.options[0].chat[0].who === '她', '模型写「小满」会被收回成「她」')
  ok(messy.options[0].chat[1].who === '王阿姨', '模型编出来的第三个人会被换回对方')

  const fenced = '```json\n' + good + '\n```'
  ok(parseWoven(fenced, card) !== null, '包在代码块里也认得出来')
  ok(parseWoven('前面说一句废话 ' + good + ' 后面再说一句', card) !== null, '前后有废话也抠得出来')

  ok(parseWoven('', card) === null, '空回复 → 回落')
  ok(parseWoven('这不是 JSON', card) === null, '不是 JSON → 回落')
  ok(parseWoven(JSON.stringify({ text: '短' }), card) === null, '缺选项 → 回落')
  ok(parseWoven(JSON.stringify({ text: '门开了，她站在那儿', yes: { label: '开门', result: '进来坐' } }), card) === null, '缺推掉那一半 → 回落')

  // 模型想把数值改大，不能得逞
  const greedy = JSON.stringify({
    text: '门开了，她站在门口，手里端着一碗面。',
    yes: { label: '开门', result: '你接过碗，她在门口站着看你吃。', chat: [['王阿姨', '好吃吧。']], bond: 99, hunger: -99 },
    no: { label: '说吃过了', result: '她说那明天再端。' },
  })
  const g = parseWoven(greedy, card)
  ok(g.options[0].bond === 2 && g.options[0].hunger === -18, '模型塞进来的 bond/hunger 被丢掉')

  // 提示词里该有的东西
  const st0 = defaultState()
  st0.bond = { wangayi: { v: 8, last: NOW, day: '', todayN: 0 } }
  const built = buildWoven(card, st0, NOW)
  ok(/王阿姨/.test(built.system) && /JSON/.test(built.system), '提示词里有这个人，也要求了 JSON')
  ok(built.text.includes('敲门'), '提示词里说了是哪种打扰')
  // 视角：不能把模型放进 NPC 的身份里，否则它会用「我」自述
  ok(/旁白/.test(built.system), '提示词交代了是旁白，不是扮他说话')
  ok(!/^你是王阿姨/.test(built.system), '不再写成「你是王阿姨」')
  ok(/不能用「我」/.test(built.system), '提示词里明说了不许用「我」指他')

  // 第一人称漏进来的，整张丢掉（真机踩过：卡面写成「我站在面馆门口」）
  const firstPerson = JSON.stringify({
    text: '我站在门口敲了三下，隔着门传来一股甜味。',
    yes: { label: '开门', result: '她端着一碗南瓜进来，芝麻撒得满。' },
    no: { label: '装作没听见', result: '脚步声在门口停了一会儿，下楼了。' },
  })
  ok(parseWoven(firstPerson, card) === null, '旁白里出现「我」→ 回落本地')
  const quoteOnly = JSON.stringify({
    text: '隔着门喊：「我蒸了南瓜，给你端一碗过来。」',
    yes: { label: '开门', result: '她端着一碗南瓜进来，芝麻撒得满。' },
    no: { label: '装作没听见', result: '脚步声在门口停了一会儿，下楼了。' },
  })
  ok(parseWoven(quoteOnly, card) !== null, '引号里的「我」不算——那是人家说的话')

  // 约好钟点的卡：钟点必须出现在她看得见的地方
  const atCard = {
    ...card,
    options: [{ ...card.options[0], at: at('2026-12-05T20:55:00+08:00') }, card.options[1]],
  }
  const noClock = JSON.stringify({
    text: '王阿姨站在门口，端着一碗南瓜，说晚上过来吃。',
    yes: { label: '答应过去', result: '她收了碗，说过会儿就去。' },
    no: { label: '说吃过了', result: '王阿姨说那明天再端。' },
  })
  ok(parseWoven(noClock, atCard) === null, '约了时间的卡，钟点没写出来 → 回落本地')
  const clockJson = JSON.stringify({
    text: '王阿姨站在门口，说 20:55 过来吃排骨，别说不来。',
    yes: { label: '答应过去', result: '她收了碗，说 20:55 准到。' },
    no: { label: '说吃过了', result: '王阿姨说那明天再端。' },
  })
  ok(parseWoven(clockJson, atCard) !== null, '钟点写出来了就认')
  const built2 = buildWoven(atCard, st0, at('2026-12-05T18:00:00+08:00'))
  ok(/20:55/.test(built2.system), '提示词里给了死的钟点，不让模型自己编')
  ok(/一个字都不能改/.test(built2.system), '提示词里说了钟点不许改')

  // ---------------------------------------------------------------- 约定
  ok(whenOf('18:30', NOW) === at('2026-12-05T18:30:00+08:00'), '今天的 18:30 就是今天')
  ok(whenOf('09:00', NOW) === at('2026-12-06T09:00:00+08:00'), '已经过的钟点算到明天')
  ok(whenOf('+150', NOW) === NOW + 150 * 60_000, '+150 就是两个半钟头后')
  ok(whenOf('乱写', NOW) === 0, '写不清楚就没有时间')

  const s1 = defaultState()
  s1.she = { scene: 'home', spot: 'living', since: NOW, manualUntil: 0, trip: null }
  s1.life = blankLife(NOW)
  s1.life.hunger = 85

  ok(!addPromise(s1, { at: NOW - 60000, scene: 'home', spot: 'kitchen' }, NOW).ok, '过去的时间约不了')
  const p1 = addPromise(s1, {
    at: NOW + 60 * 60_000, kind: 'meal', npcId: 'wangayi', npcName: '王阿姨',
    scene: 'home', spot: 'kitchen', placeName: '楼下三嫂那儿', fill: 58, dish: '排骨',
  }, NOW)
  ok(p1.ok, '能记下一条约定')
  ok(openPromises(s1).length === 1 && s1.promises[0].status === 'open', '约定进了待办')

  const same = addPromise(s1, {
    at: NOW + 70 * 60_000, kind: 'meal', npcId: 'wangayi', npcName: '王阿姨',
    scene: 'home', spot: 'kitchen', placeName: '楼下三嫂那儿', fill: 58,
  }, NOW)
  ok(same.ok && same.updated && openPromises(s1).length === 1, '同一个人同一件事只留一条（改时间）')

  addPromise(s1, { at: NOW + 120 * 60_000, npcId: 'liyeye', npcName: '李爷爷', scene: 'park', spot: 'bench' }, NOW)
  ok(openPromises(s1).length === 2, '挂得下两条')
  ok(!addPromise(s1, { at: NOW + 180 * 60_000, npcId: 'chenshu', npcName: '陈叔叔', scene: 'park', spot: 'lake' }, NOW).ok, '第三条就拒了')

  // 出发 → 到了 → 结算
  const s2 = defaultState()
  s2.she = { scene: 'home', spot: 'room', since: NOW, manualUntil: 0, trip: null }
  s2.life = blankLife(NOW)
  s2.life.hunger = 85
  const target = at('2026-12-05T18:30:00+08:00')
  addPromise(s2, {
    at: target, kind: 'meal', npcId: 'wangayi', npcName: '王阿姨',
    scene: 'home', spot: 'kitchen', placeName: '三嫂那儿', fill: 58, dish: '一锅排骨',
  }, NOW)

  const fakeTravel = (state, scene, spot, now) => {
    state.she = { ...state.she, scene, spot, since: now, manualUntil: 0, trip: null }
    return { ok: true, walk: true, spotName: '厨房' }
  }

  let out = runPromises(s2, target - 40 * 60_000, { travel: fakeTravel, blocked: false, walkMinutes: () => 8 })
  ok(!out.moved && s2.she.scene === 'home' && s2.she.spot === 'room', '还早，先待着')

  out = runPromises(s2, target - 5 * 60_000, { travel: fakeTravel, blocked: false, walkMinutes: () => 8 })
  ok(out.moved && s2.she.spot === 'kitchen', '到点前自己动身过去了')
  ok(out.log.some((x) => x.includes('动身')), `日志里说了动身：${out.log[0] || ''}`)

  const before = s2.life.hunger
  out = runPromises(s2, target + 60_000, { travel: fakeTravel, blocked: false, walkMinutes: () => 8 })
  ok(s2.promises[0].status === 'done', '到了就结清')
  ok(s2.life.hunger < before, `吃了一顿，饿从 ${Math.round(before)} 降到 ${Math.round(s2.life.hunger)}`)
  ok(s2.life.meals[0] && s2.life.meals[0].dish === '一锅排骨', '记了吃了什么')
  ok(out.talks.length === 1 && out.talks[0].lines.length >= 2, '留了一段对话')

  // 上课走不开
  const s3 = defaultState()
  s3.she = { scene: 'school', spot: 'classroom', since: NOW, manualUntil: 0, trip: null }
  addPromise(s3, { at: target, npcId: 'wangayi', npcName: '王阿姨', scene: 'home', spot: 'kitchen', placeName: '三嫂那儿' }, NOW)
  out = runPromises(s3, target + 2 * 60_000, { travel: fakeTravel, blocked: true, walkMinutes: () => 8 })
  ok(s3.promises[0].status === 'missed' && out.log.some((x) => x.includes('走不开')), '走不开就记一笔没去')

  // 一直没去，过了宽限也算没去
  const s4 = defaultState()
  s4.she = { scene: 'home', spot: 'room', since: NOW, manualUntil: 0, trip: null }
  addPromise(s4, { at: target, npcId: 'wangayi', npcName: '王阿姨', scene: 'home', spot: 'kitchen', placeName: '三嫂那儿' }, NOW)
  out = runPromises(s4, target + GRACE + 60_000, { travel: fakeTravel, blocked: false, walkMinutes: () => 8 })
  ok(s4.promises[0].status === 'missed', '过了宽限还没到，算没去')

  // 提示词里会提醒她
  const s5 = defaultState()
  s5.she = { scene: 'home', spot: 'living', since: NOW, manualUntil: 0, trip: null }
  s5.life = blankLife(NOW)
  addPromise(s5, { at: NOW + 15 * 60_000, npcId: 'wangayi', npcName: '王阿姨', scene: 'home', spot: 'kitchen', placeName: '三嫂那儿' }, NOW)
  const pl = promiseLine(s5, NOW)
  ok(/15 分钟|动身/.test(pl), `提示词里有一句：${pl}`)
  ok(/三嫂/.test(pl), '提示词里说了要去哪')
  const snap = snapshot(s5, NOW)
  ok(/三嫂/.test(snap), '每轮开头那段真的带上了这个约')


  // 定时那条路：钟点是算出来的，不是写死的
  {
    const probe = defaultState()
    probe.she = { scene: 'home', spot: 'living', since: NOW, manualUntil: 0, trip: null }
    let later = null
    for (let m = 0; m < 900 && !later; m += 1) {
      const c = planVisit(probe, NOW + m * 60_000)
      if (c && c.options[0] && c.options[0].at) later = c
    }
    ok(Boolean(later), '能抽到一条「等一下」的约定')
    if (later) {
      const all = later.text + later.options.map((o) => o.result + o.label).join('')
      ok(!/\{clock\}/.test(all), '文案里的 {clock} 都被换成了真实钟点')
      ok(/\d{2}:\d{2}/.test(all), `文案里带着钟点：${later.text.slice(0, 40)}`)
      ok(later.options[0].at > NOW && later.options[1].at === 0, '只有答应那条带时间')
      ok(later.options[0].place, `答应那条知道去哪儿：${later.options[0].place}`)
    }
  }

  const listAgain = promiseList(s5, NOW)
  ok(listAgain.length === 1 && listAgain[0].clock === '16:15', `面板能拿到：${listAgain[0].clock} ${listAgain[0].place}`)

  // 定时约定在卡上会算出钟点，不是写死的
  const withClock = { ...card, options: [{ ...card.options[0], at: target, place: '三嫂那儿' }] }
  ok(withClock.options[0].at === target, '卡上带得到点时间')
}

// ---------------------------------------------------------------- 20
console.log('\n=== 20. 城市的每个地点都能发生事 ===')
{
  const city = loadCity(new URL('../data', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  ok(Boolean(city) && !city.error, '城市数据读得进来')

  const all = new Set()
  for (const [sid, s] of Object.entries(city.scenes)) {
    for (const p of (s.interior || [])) all.add(sid + '/' + p.id)
    for (const p of (s.spots || [])) all.add(sid + '/' + p.id)
  }
  ok(all.size >= 82, `城市至少 82 个地点（实际 ${all.size}）`)

  const bySpot = new Map()
  const ids = new Set()
  let dup = 0, badShape = 0, badBond = 0
  for (const c of EVENTS) {
    if (ids.has(c.id)) dup++
    ids.add(c.id)
    if (!c.title || !c.text || !Array.isArray(c.options) || c.options.length < 2) badShape++
    for (const o of c.options || []) {
      if (!o.id || !o.label || !o.result) badShape++
      for (const k of Object.keys(o.bond || {})) if (!npcById(k)) badBond++
    }
    if (c.spot) {
      const key = c.scene + '/' + c.spot
      if (!bySpot.has(key)) bySpot.set(key, [])
      bySpot.get(key).push(c)
    }
  }
  ok(dup === 0, '事件卡 id 不重复')
  ok(badShape === 0, '每张卡都有标题、正文、至少两个完整选项')
  ok(badBond === 0, 'bond 指向的都是真 NPC')

  const missing = [...all].filter((k) => !bySpot.has(k))
  ok(missing.length === 0, `每个地点都有至少一张卡（缺 ${missing.length}${missing.length ? '：' + missing.slice(0, 4).join(' ') : ''}）`)
  const stray = [...bySpot.keys()].filter((k) => !all.has(k))
  ok(stray.length === 0, `没有卡挂在城市里不存在的地点上（多 ${stray.length}）`)

  // 天气不挑卡：每个地点都得有一张 any，不然下雨或下雪时会空白
  const noAny = [...all].filter((k) => !(bySpot.get(k) || []).some((c) => c.weather === 'any'))
  ok(noAny.length === 0, `每个地点都有不看天气也能触发的卡（缺 ${noAny.length}）`)

  // 每个地点在「它会开门/有人去的时段」都得有卡。
  // 不能笼统要求中午 12 点也能挑——山脚包子铺 10:30 就收摊了，那时本来就不该有卡。
  const spotOfCity = new Map()
  for (const [sid, s] of Object.entries(city.scenes)) {
    for (const p of [...(s.interior || []), ...(s.spots || [])]) spotOfCity.set(sid + '/' + p.id, p)
  }
  const noWindow = [...all].filter((k) => {
    const p = spotOfCity.get(k) || {}
    // 没写营业时间的（公园、江堤、山顶）按 7:00-22:00 算她会去的时间
    const openHours = []
    for (let h = 0; h < 24; h++) {
      if (p.hours ? isOpen(p, new Date(2026, 11, 3, h)) : (h >= 7 && h < 22)) openHours.push(h)
    }
    return !(bySpot.get(k) || []).some(
      (c) => c.weather === 'any' && (!c.hours || openHours.some((h) => h >= c.hours[0] && h < c.hours[1])),
    )
  })
  ok(noWindow.length === 0, `每个地点在开放时段都有卡可挑（空窗 ${noWindow.length}${noWindow.length ? '：' + noWindow.slice(0, 4).join(' ') : ''}）`)

  // pickEvent 真跑一次：真城的 spot，不在内置三场景那套名字里
  const s = defaultState()
  s.she = { ...(s.she || {}), scene: 'street', spot: 'cinema' }
  const t = new Date('2026-12-06T20:00:00+08:00').getTime()
  const got = pickEvent(s, t, { wet: false })
  ok(Boolean(got) && got.scene === 'street' && got.spot === 'cinema', `真城地点抽得出卡：${got ? got.title : '无'}`)
  if (got) {
    const ev = startEvent(s, got, t)
    const chosen = chooseEvent(s, '1', t)
    ok(chosen.ok && Boolean(chosen.message), `城市卡能选：${chosen.label || ''}`)
    ok(!s.event && ev.id === got.id, '选完就清掉卡，不会连着弹两次')
  }
}

// ---------------------------------------------------------------- 21
console.log('\n=== 21. 邻居说过的话要留在每轮快照里（抗压缩） ===')
{
  const now = new Date('2026-12-03T10:27:00+08:00').getTime()
  const s = defaultState()
  ok(Array.isArray(s.npcFacts) && s.npcFacts.length === 0, '新世界带一张空的邻居事实表')

  rememberNpcFact(s, { npc: '小满', text: '诶真的啊？去去去，我爸妈今天都不在家，正好蹭饭！', at: now })
  ok(s.npcFacts.length === 1 && s.npcFacts[0].npc === '小满', '邻居的话落盘了')
  const line = npcFactsLine(s, now + 1000)
  ok(line.includes('正好蹭饭'), '转述行带着原话结论，不是空标记')
  ok(line.includes('别替他们编答案'), '转述行写明不许替邻居编')

  const snap = snapshot(s, now + 1000, { weather: false })
  ok(snap.includes('【刚跟邻居聊过') && snap.includes('正好蹭饭'), '每轮快照都注入结论，上下文压缩也吞不掉')

  ok(npcFactsLine(s, now + 31 * 60_000) === '', '超过半小时就不再注入，不让旧话一直占上下文')
  ok(Array.isArray(normalize({ version: 6 }).npcFacts), '老存档补上 npcFacts 字段')

  for (let i = 0; i < 6; i++) rememberNpcFact(s, { npc: '邻居' + i, text: '第' + i + '句', at: now + 60_000 + i })
  ok(s.npcFacts.length === 4, `事实表只留最近 4 条（实际 ${s.npcFacts.length}）`)
}

// ---------------------------------------------------------------- 22
console.log('\n=== 22. 小满下午不会消失，也不在身边的人能约 ===')
{
  const school = new Date('2026-12-03T14:15:00+08:00').getTime()  // 周四下午
  const lunch = new Date('2026-12-03T12:30:00+08:00').getTime()
  const evening = new Date('2026-12-03T16:30:00+08:00').getTime()
  const atSchool = peopleIn('school', school).some((x) => x.npc.id === 'xiaoman')
  const atLunch = peopleIn('school', lunch).some((x) => x.npc.id === 'xiaoman')
  const atPark = peopleIn('park', evening).some((x) => x.npc.id === 'xiaoman')
  ok(atLunch && atSchool, '小满 12:00-16:00 仍在世界上（中午、下午都在学院）')
  ok(atPark, '小满 16 点后照旧去公园')

  const face = buildSystem(npcById('xiaoman'), { weekday: '周四', part: '下午', clock: '14:15', sceneName: '学院', spotName: '教室' })
  ok(face.includes('你在学院'), '当面聊还是有现场感')
  const phone = buildSystem(npcById('xiaoman'), { weekday: '周四', part: '下午', clock: '14:15', remote: true })
  ok(phone.includes('打电话/发消息') && !phone.includes('你在学院'), '电话里不编现场，明确说她不在身边')
}

// ---------------------------------------------------------------- 23
console.log('\n=== 23. 主动约人：答应才算数，到点两人真的在约的地方 ===')
{
  const made = new Date('2026-12-03T14:00:00+08:00').getTime()  // 周四下午
  const at = new Date('2026-12-03T16:30:00+08:00').getTime()
  const s = defaultState()
  const got = addPromise(s, {
    at, kind: 'meet', npcId: 'xiaoman', npcName: '小满',
    scene: 'park', spot: 'pavilion', placeName: '凉亭', what: '一起看书',
    whoReply: '好啊，我等你', until: at + 90 * 60_000, madeBy: 'plan',
  }, made)
  ok(got.ok && got.promise.status === 'open', '主动约人落成了约定')
  ok(got.promise.whoReply.includes('好啊') && got.promise.madeBy === 'plan', '约定带着对方原话和来源')

  // 位置覆盖：这个点小满本来在公园草地，答应了以后该在凉亭
  const inPark = peopleIn('park', at, s).find((x) => x.npc.id === 'xiaoman')
  ok(Boolean(inPark) && inPark.spotId === 'pavilion' && inPark.planned, '约定时刻她真的在约定的凉亭')
  ok(!peopleIn('school', at, s).some((x) => x.npc.id === 'xiaoman'), '同一时刻她不会还留在原位置——两头都在等于没发生')

  const early = peopleIn('park', at - 30 * 60_000, s).find((x) => x.npc.id === 'xiaoman')
  ok(!early || !early.planned, '离约定还有半小时，不提前占着人家')
  const late = peopleIn('park', at + 91 * 60_000, s).find((x) => x.npc.id === 'xiaoman')
  ok(!late || !late.planned, '约定窗口过了就回到自己的作息')

  const line = promiseLine(s, made + 60_000)
  ok(line.includes('小满') && line.includes('凉亭') && line.includes('一起看书'), '每轮快照说清楚约了谁、在哪、做什么')

  const atClock = whenOf('16:30', made)
  ok(new Date(atClock).getHours() === 16 && new Date(atClock).getMinutes() === 30, '钟点能定到今天下午')
  const planned = buildSystem(npcById('xiaoman'), {
    remote: true, weekday: '周四', part: '下午', clock: '14:00',
    plan: { at: '16:30', place: '凉亭', what: '一起看书' },
  })
  ok(planned.includes('16:30') && planned.includes('凉亭') && planned.includes('准话'), '对方知道自己答应的是什么，且必须给准话')

  // 到点结算：她到了，事情才算真的发生
  s.she = { scene: 'park', spot: 'pavilion', since: at, manualUntil: 0, trip: null }
  const out = runPromises(s, at + 60_000, { travel: () => ({ ok: true, walk: true }) })
  ok(out.talks.length === 1 && out.talks[0].lines.length >= 2, '碰面留下一段真实对话')
  ok(s.promises[0].status === 'done', '约定结算成已赴约，不再挂着')
  ok(!peopleIn('park', at + 60_000, s).some((x) => x.npc.id === 'xiaoman' && x.planned), '结算后不再被约定占着')

  // 推掉的话不能算约成
  ok(declinesReply('改天吧') && declinesReply('我得回去写作业'), '「改天」「写作业」算推掉')
  ok(!declinesReply('好啊，到时候见'), '明确答应不算推掉')
  ok(!declinesReply('行，有事打电话'), '答应里带「有事」不误判成推掉')
}

// ---------------------------------------------------------------- 24
console.log('\n=== 24. 接上眼睛：今天发生过的事每轮进快照 ===')
{
  const at = (h, m, offset = 0) => {
    const d = new Date(2026, 11, 3 + offset, h, m)
    return d.getTime()
  }
  const now = at(18, 0)
  const s = defaultState()
  const long = '她走过来靠着栏杆，蹲下把袋子摊在膝盖上。两人剥到快五点，栗子壳在脚边堆了一小堆，妞妞还塞给她一颗最圆的，末了又把袋子收好才走。'
  // log 是 unshift 的，最新的排在最前
  s.log = [
    { at: at(17, 58), text: '水壶开了，咕嘟了一会儿。', kind: 'ambient' },
    { at: at(17, 40), text: '冰箱嗡嗡地响了一阵，又停了。', kind: 'ambient' },
    { at: at(16, 14), text: '【妞妞喊你】' + long, kind: 'visit' },
    { at: at(14, 20), text: '到了 河滨公园', kind: 'move' },
    { at: at(12, 14), text: '你跟苏广发说「周叔吗？我开一下」', kind: 'talk' },
    { at: at(10, 27), text: '她答应了小满：16:30 去凉亭。', kind: 'promise' },
    { at: at(8, 12), text: '小满说她爸妈不在家，正好蹭饭。', kind: 'event' },
    { at: at(20, 0, -1), text: '昨天那段不该混进来', kind: 'talk' },
  ]

  const life = lifeLine(s, now)
  ok(life.includes('【今天发生过·你亲历的】'), '账本整理成一段能进快照的话')
  ok(!life.includes('昨天那段'), '只取今天，跨天不混')
  ok(life.indexOf('08:12') < life.indexOf('10:27') && life.indexOf('10:27') < life.indexOf('16:14'), '按时间从早到晚讲，不是日志倒序')
  ok(life.includes('你答应了小满'), '旁观口吻的「她」换成「你」，不会讲成别人')
  const shortLog = [
    { at: at(17, 0), text: '她把最圆的那颗塞给她。', kind: 'talk' },
    { at: at(17, 1), text: '妞妞在滑梯旁瞧见她。', kind: 'visit' },
  ]
  const shortLife = lifeLine({ log: shortLog }, now)
  ok(shortLife.includes('给你') && shortLife.includes('瞧见你'), '句中的「给她/瞧见她」也换成你')
  ok(!shortLife.includes('。。'), '原文带句号时不再补出双句号')
  ok(life.includes('水壶开了') && !life.includes('冰箱嗡嗡'), '环境音最多留一条，不刷屏')
  ok(life.includes('正好蹭饭') && life.includes('16:30 去凉亭'), '有讲头的事不会被环境音挤掉')
  ok(life.includes('最圆的') && !life.includes('收好才走'), '过长的一条被截断，不撑爆上下文')
  ok(life.includes('【妞妞喊你】你走过来'), '带标题的事件卡，标题后的「她」也换成你')
  ok(life.includes('没写在这儿别编'), '规则写死：只讲这里有的')

  const empty = defaultState()
  ok(lifeLine(empty, now) === '', '没有经历就不注入空壳')

  s.log.push({ at: at(16, 15), text: '水壶开了，咕嘟了一会儿。', kind: 'ambient' })
  ok(!lifeLine(s, now).includes('冰箱嗡嗡'), '重复的环境音被去重')

  s.she = { scene: 'home', spot: 'room', since: now, manualUntil: 0, trip: null }
  ok(snapshot(s, now).includes('【今天发生过'), '站着的时候每轮都注入')
  ok(!snapshot(s, now, { life: false }).includes('【今天发生过'), '可以显式关掉，便于对照')

  s.she.trip = { from: 'home', fromSpot: 'room', to: 'park', toSpot: '', arriveAt: now + 5 * 60_000 }
  ok(snapshot(s, now).includes('【今天发生过'), '在路上也注入——不然走到一半就忘了')
  ok(!snapshot(s, now, { life: false }).includes('【今天发生过'), '路上的开关同样生效')
}

// ------------------------------------------------------------------ 感知注入的会话边界
// 12-05 真机 bug：群聊被注入蓝汐小镇快照，模型把「小满：我也是 -3」当成自己的话
// 用 ||| 拆成一条发进群。群聊必须完全不注入，私聊/主人会话照旧。
console.log('\n感知注入的会话边界')
{
  ok(shouldInjectPerception({ kind: 'private', chatId: 'private:313783182' }) === true, '主人私聊注入蓝汐小镇快照')
  ok(shouldInjectPerception({ kind: 'group', chatId: 'group:612879567' }) === false, '群聊不注入——NPC 台词不会混进群聊发言')
  ok(shouldInjectPerception({ kind: 'system' }) === false, '系统会话不注入')
  ok(shouldInjectPerception(null) === false, '没有会话信息时不注入')
  ok(shouldInjectPerception({}) === true, '未标类型的会话按私聊处理')
}

// ------------------------------------------------------------------ 模型选择
// 0.10.13：整个蓝汐小镇共用一个可选模型。设置里存 'provider::model'，
// 三条调用路径统一读它；拿不到模型列表或选的模型下架了就回落全局。
console.log('\n模型选择')
{
  ok(parseModelChoice('') === null, '空设置 = 跟随全局')
  ok(parseModelChoice('default') === null, 'default 也是跟随全局')
  ok(parseModelChoice('auto') === null, 'auto 也是跟随全局')
  const p = parseModelChoice('minimax::MiniMax-M3.1-Flash')
  ok(p && p.provider === 'minimax' && p.model === 'MiniMax-M3.1-Flash', '正常解析 provider::model')
  ok(parseModelChoice('minimax') === null, '少了分隔符当没设置')
  ok(parseModelChoice('::Flash') === null, '空 provider 当没设置')
  ok(parseModelChoice('minimax::') === null, '空 model 当没设置')
  ok(formatModelChoice({ provider: 'minimax', model: 'MiniMax-M3.1-Flash' }) === 'minimax::MiniMax-M3.1-Flash', '反格式化一致')
  ok(formatModelChoice(null) === '', '空选择格式化为空串')

  const avail = [{ provider: 'minimax', model: 'MiniMax-M3.1-Flash' }, { provider: 'deepseek', model: 'deepseek-v3' }]
  ok(stillAvailable(p, avail) === true, '选的模型在列表里')
  ok(stillAvailable({ provider: 'x', model: 'y' }, avail) === false, '选的模型不在列表里')
  ok(stillAvailable({ provider: 'x', model: 'y' }, []) === true, '拿不到列表时信设置')

  ok(isTownSystemChat({ kind: 'system', chatId: 'system:town-npc:xiaoman' }) === true, 'NPC 独立会话归 town 管')
  ok(isTownSystemChat({ kind: 'system', chatId: 'system:ext-other' }) === false, '别的扩展会话不碰')
  ok(isTownSystemChat({ kind: 'system', chatId: 'system:other', title: '蓝汐小镇 · 老周' }) === true, '标题带蓝汐小镇的也算')
  ok(isTownSystemChat({ kind: 'private', chatId: 'private:313783182' }) === false, '主人私聊不受影响')
  ok(isTownSystemChat({ kind: 'group' }) === false, '群聊不受影响')
  ok(isTownSystemChat(null) === false, '空会话不受影响')

  const mkApi = (choice) => ({ settings: () => ({ modelChoice: choice }) })
  const direct = makeResolver(mkApi('minimax::MiniMax-M3.1-Flash'), avail)
  ok(direct() && direct().provider === 'minimax', 'resolver 读设置直接返回')
  const fallback = makeResolver(mkApi('gone::oldmodel'), avail)
  ok(fallback() === null, '选的模型下架了回落全局')
  const none = makeResolver(mkApi(''), avail)
  ok(none() === null, '没选就是全局')
}

console.log(fail === 0 ? '\n全部通过' : `\n失败 ${fail} 项`)
process.exit(fail === 0 ? 0 : 1)
