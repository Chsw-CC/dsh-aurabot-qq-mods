/**
 * 蓝汐小镇 —— 家、公园、学校。
 *
 * 设计取舍：
 * - 状态全部落在 api.dataDir()，绝不写模块目录（Aurabot 每 3 秒扫模块目录，写一次就重载一次）。
 * - 时间跟真实时钟走，不另起世界时钟：省电、不跑偏、不需要补偿。
 * - 只有一个 60 秒定时器。天气是纯函数推的，不占定时器也不写盘。
 * - NPC 回话、写日记才调模型，其余零网络、零模型。
 *
 * v0.3.0：
 * - 天气：按日期推，影响公园里有没有人（下雨下雪只有老周在，还得躲凉亭）。
 * - 熟络度：跟每个邻居的关系值，聊得多会涨，久不见会淡；带进提示词，影响说话调子。
 * - 事件卡：走到某处会撞上一件小事，两三个选择，选完有结果、记进日志，成为日记的素材。
 * - 日记：每天 22 点她自己写一段，模型不可用就退回本地模板。
 *
 * v0.4.0：
 * - 居民：世界可以长人。她自己或主人往世界里加一个新面孔，落地就是真的——能说话、有熟络度、会进日记。
 *   上限 12 人、一天最多 1 个、家里不许加。见 lib/residents.js。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SCENES, SCENE_ALIAS, findScene, findSpot, findSpotAnywhere, spotOf, spotList, placesOf, isRoom, applyCity, activeCity } from './lib/scenes.js'
import { loadCity, ensureBundledCity, homeLabel, walkMinutes, walkRoad } from './lib/city.js'
import { NPCS, npcById, lineOf } from './lib/npcs.js'
import { npcReply } from './lib/talk.js'
import { weatherAt, dayKey } from './lib/weather.js'
import { bondOf, bumpBond, bondList } from './lib/bond.js'
import { pickEvent, startEvent, chooseEvent, expireEvent } from './lib/events.js'
import { planVisit, startVisit, expireVisit, visitGate } from './lib/visits.js'
import { weaveVisit } from './lib/weave.js'
import {
  add as addPromise, run as runPromises, line as promiseLine, list as promiseList, clockOf, whenOf, declinesReply, doingOf,
} from './lib/promises.js'
import { writeDiary, hasDiaryToday, pushDiary } from './lib/diary.js'
import {
  LIMIT as RESIDENT_LIMIT, makeResident, register as registerResidents, extrasOf, toStore,
  canAddToday, bumpStats,
} from './lib/residents.js'
import {
  TARGET as CROWD_TARGET, build as buildCrowd, attach as attachCrowd, stats as crowdStats,
} from './lib/population.js'
import {
  defaultState, normalize, tick, moveShe, travel, tripInfo, snapshot, lookAround, npcsHere, peopleIn, describeTime, routineAt, ambient,
  rememberNpcFact,
} from './lib/world.js'
import {
  autoCare, eat, feel, menuOf, canEat, advance, grantMoney, ALLOWANCE, START_MONEY,
} from './lib/life.js'
import { hash, rollAt } from './lib/util.js'
import {
  parseModelChoice, formatModelChoice, isTownSystemChat, makeResolver, stillAvailable,
} from './lib/model.js'

const VERSION = '0.10.23'
const HOUR_LIMIT = 80      // 每小时最多让 NPC 说这么多句；超了就用本地台词

/**
 * 小镇的默认玩法是模块特色，不是可选项：位置感知、作息、搭话、独立会话、
 * 身体需求、天气、小事、有人来找她、新面孔，一律恒定开启。
 * 面板只暴露 3 个真正消耗模型的开关（npcModel / visitModel / diary）。
 * 老存档里可能留着以前关掉的 false，这里直接绕开，避免移除入口后功能却悄悄没了。
 */
const LOCKED_ON = new Set([
  'perception', 'followRoutine', 'npcTalk', 'npcIsolated',
  'needs', 'weather', 'events', 'visits', 'residents',
])

/**
 * 哪类会话允许注入蓝汐小镇快照。群聊不注入：群里是跟一群人闲聊，快照里的
 * 「刚跟邻居聊过」「今天发生过」会把 NPC 台词塞进上下文，被模型当成自己
 * 的话复述进群（12-05 真机踩过）。私聊、主人会话才注入。
 * 抽成纯函数，selftest 能直接回归这个边界。
 */
export function shouldInjectPerception(chat) {
  if (!chat) return false
  if (chat.kind === 'system') return false
  if (chat.kind === 'group') return false
  return true
}
const EVENT_COOLDOWN = 100 * 60 * 1000
const EVENT_DAY_MAX = 3

const defModule = {
  id: 'town',
  name: '蓝汐小镇',
  version: VERSION,
  api: 1,
  description: "给她一座有几百个居民的城：七个分区、92 个地点，居民各有作息。她会饿会累，邻居会来敲门、发消息、约她几点见面——答应了就真的会去；主人也能主动约人在某处碰面，给的零用钱真进钱包，她会讲今天真实发生过的事。自带城市，装上即完整；面板可选模型，世界每 10 秒刷新。",
  panel: 'panel.js',
  defaults: {
    npcModel: true,
    visitModel: true,
    diary: true,
    modelChoice: '',   // 'provider::model'；空 = 跟随全局默认模型
  },
  // 面板只显示 3 个会消耗模型的开关（见 panel.js）；其余玩法由 LOCKED_ON 恒定开启。
  // 通用 settings 留空，避免同一批开关在两个地方重复显示。
  settings: [],

  setup(api) {
    const stateDir = api.dataDir()
    const stateFile = join(stateDir, 'world.json')
    const residentFile = join(stateDir, 'residents.json')
    let state = null
    let residentStats = null
    let diaryBusy = false
    let visitBusy = false   // 正在让模型现编一段「有人找她」

    /**
     * 城市：蓝汐小镇是唯一正式城市，包内自带 data/city.json。
     * 首次安装复制到 dataDir（已有城市绝不覆盖），之后以 dataDir 那份为准。
     * 场景模块加载时已用包内城市填好；这里只在 dataDir 有有效城市时覆盖。
     */
    const bundleDir = fileURLToPath(new URL('./data', import.meta.url))
    const seeded = ensureBundledCity(stateDir, bundleDir)
    if (seeded === 'seeded') api.log.info('蓝汐小镇：首次安装，已放入自带的蓝汐小镇')
    const found = loadCity(stateDir)
    if (found && found.error) {
      api.log.warn('蓝汐小镇：dataDir 里的 city.json 有问题，继续用包内自带的蓝汐小镇 —— ' + found.error)
    } else if (found) {
      applyCity(found)
      const spots = Object.values(found.scenes).reduce((n, s) => n + s.spots.length, 0)
      api.log.info(`蓝汐小镇：城市「${found.name}」，${Object.keys(found.scenes).length} 个分区、${spots} 个地点`)
    }

    function load() {
      try {
        state = normalize(JSON.parse(readFileSync(stateFile, 'utf8')))
      } catch {
        state = defaultState()
      }
      return state
    }

    function save() {
      try {
        writeFileSync(stateFile, JSON.stringify(state))
      } catch (error) {
        api.log.warn('蓝汐小镇：状态写不进去 ' + (error && error.message ? error.message : error))
      }
    }

    /**
     * 把存档里的「后来搬来的人」接回 NPCS。
     * 模块每次热重载都会重新走一遍 setup，所以 register 必须幂等（按 id 跳过，见 residents.js）。
     */
    function loadResidents() {
      try {
        const raw = JSON.parse(readFileSync(residentFile, 'utf8'))
        const list = Array.isArray(raw.list) ? raw.list : []
        registerResidents(list, NPCS)
        residentStats = raw.stats || null
        if (list.length) api.log.info(`蓝汐小镇：接回 ${list.length} 个后来搬来的人`)
      } catch {
        /* 没有就是还没有，不用管 */
      }
    }

    function saveResidents() {
      try {
        const list = extrasOf(NPCS).map(toStore)
        writeFileSync(residentFile, JSON.stringify({ list, stats: residentStats }))
      } catch (error) {
        api.log.warn('蓝汐小镇：居民写不进去 ' + (error && error.message ? error.message : error))
      }
    }

    loadResidents()

    // ------------------------------------------------------------ 城里的人
    const crowdFile = join(stateDir, 'population.json')
    let crowd = []
    let crowdSeed = 'hedong-1'

    function savePopulation() {
      try {
        writeFileSync(crowdFile, JSON.stringify({ version: 1, seed: crowdSeed, builtAt: Date.now(), people: crowd }))
      } catch (error) {
        api.log.warn('蓝汐小镇：人口写不进去 ' + (error && error.message ? error.message : error))
      }
    }

    /**
     * 城里的人：第一次启动生一批，以后只接回。
     *
     * 生成是纯本地的（姓名库 × 职业 × 性格模板，见 lib/population.js）：
     * 毫秒级、零 token、不依赖模型可用性。模型只在 talk_to 那一句才介入。
     * 蓝汐小镇才铺路人（约 320 位），居民区外也按作息有人。
     */
    function loadPopulation() {
      try {
        const raw = JSON.parse(readFileSync(crowdFile, 'utf8'))
        crowd = Array.isArray(raw.people) ? raw.people : []
        if (raw.seed) crowdSeed = String(raw.seed)
      } catch {
        crowd = []
      }
      if (!crowd.length) {
        const city = activeCity()
        if (!city) return
        crowd = buildCrowd(city, { seed: crowdSeed, target: CROWD_TARGET, reserved: NPCS.map((n) => n.name) })
        savePopulation()
      }
      // 城区后来加了新分区时，只给这些分区补路人，不重排已经生成的那些人
      // （他们身上还挂着熟络度和聊天记录，重排等于抹掉）。
      const cityNow = activeCity()
      if (cityNow && crowd.length) {
        const seen = new Set()
        for (const p of crowd) {
          for (const seg of (p.schedule || [])) if (seg && seg.scene) seen.add(seg.scene)
        }
        const missing = Object.keys(cityNow.scenes).filter((id) => id !== 'home' && !seen.has(id))
        if (missing.length) {
          const target = Math.min(CROWD_TARGET, missing.reduce((n, id) =>
            n + (cityNow.scenes[id].spots || []).filter((sp) => !sp.private && sp.kind !== 'room').length * 4, 0))
          const extra = buildCrowd(cityNow, {
            seed: crowdSeed + '-new-' + missing.join(','),
            target,
            only: new Set(missing),
            reserved: [...NPCS.map((n) => n.name), ...crowd.map((p) => p.name)],
          })
          crowd.push(...extra)
          savePopulation()
          api.log.info(`蓝汐小镇：给新分区 ${missing.join('、')} 补了 ${extra.length} 个人`)
        }
      }
      const added = attachCrowd(crowd, NPCS)
      if (crowd.length) api.log.info(`蓝汐小镇：城里 ${crowd.length} 个人${added ? `（接回 ${added} 个）` : ''}`)
    }

    /** 换一批人：清掉旧的（连同熟络度和聊天记录），重新生成 */
    function rebuildCrowd(seed) {
      const s = live()
      for (const p of crowd) {
        if (s.bond) delete s.bond[p.id]
        if (s.talk) delete s.talk[p.id]
      }
      for (let i = NPCS.length - 1; i >= 0; i--) if (NPCS[i].crowd) NPCS.splice(i, 1)
      crowdSeed = String(seed || 'hedong-' + Date.now().toString(36)).slice(0, 32)
      const city = activeCity()
      crowd = city ? buildCrowd(city, { seed: crowdSeed, target: CROWD_TARGET, reserved: NPCS.map((n) => n.name) }) : []
      attachCrowd(crowd, NPCS)
      savePopulation()
      save()
      return crowd.length
    }

    loadPopulation()

    const get = () => state || load()
    const setting = (key, fallback = true) => {
      if (LOCKED_ON.has(key)) return true
      try {
        const s = api.settings() || {}
        return s[key] === undefined ? fallback : Boolean(s[key])
      } catch {
        return fallback
      }
    }

    // ------------------------------------------------------------ 模型选择
    // 整个蓝汐小镇共用一个模型：邻居回话 / 日记 / 拜访现编都读 modelChoice。
    // 列表缓存给下拉框和「选的模型还在不在」校验用；拿不到列表时信设置。
    let availableModels = null
    const resolveModel = makeResolver(api, () => availableModels)

    const refreshModels = async () => {
      const listCore = api && api.core && typeof api.core.listModels === 'function'
        ? api.core.listModels
        : null
      if (!listCore) return []
      try {
        const list = await listCore()
        availableModels = Array.isArray(list) ? list : []
      } catch {
        return []
      }
      return availableModels
    }
    // 启动时拉一次；列表慢慢来，不挡世界启动
    refreshModels()

    // 让 town 的独立会话（system:town-npc:*）用选中的模型。
    // 只认自己的 system 会话，别的情况返回 undefined = 不改动主对话。
    if (api && typeof api.on === 'function') {
      api.on('model', (sel, chat) => {
        if (!isTownSystemChat(chat)) return undefined
        const picked = resolveModel()
        if (!picked) return undefined
        return { provider: picked.provider, model: picked.model, reasoningEffort: '' }
      })
    }

    /**
     * 每次取状态都顺手推进一次（幂等：没变化就不写盘）。
     *
     * 顺序：先按作息/路上推进位置，再让身体自己照料自己——饿了出门吃、困了回家睡。
     * 这一层纯本地判断，不调模型，所以她半夜饿醒不会产生任何费用。
     *
     * 最后还要敲一次心跳（beat）：这样即使定时器被平台掐了、或者整晚没人跟她说话，
     * 只要有人打开面板看一眼，世界就往前走一分钟——不会出现「静了一下午」。
     */
    function live() {
      const s = get()
      const now = Date.now()
      const changed = tick(s, now, setting('followRoutine'))

      // 先赴约：答应人家的事优先于「我饿了想出门吃点」
      let promised = { log: [], moved: false, talks: [], ate: 0 }
      if (setting('visits')) promised = followPromises(s, now)

      let cared = { log: [], moved: false }
      if (setting('needs')) {
        const slot = routineAt(new Date(now))
        // 一个半小时内有约，就别让她这时候跑出去找吃的——不然人刚到饭馆又被拽走
        const busy = promiseList(s, now).some((p) => p.mins <= 90)
        cared = autoCare(s, now, { travel, routineFree: Boolean(slot && slot.free), busy })
        for (const line of cared.log) pushLog(s, line, 'need', now)
      }

      if (changed.length || cared.moved || promised.moved || promised.ate
        || promised.log.length || promised.talks.length || (cared.log && cared.log.length)) save()
      beat(s, now)
      return s
    }

    /**
     * 一分钟心跳：出不出事、有没有人来找她。同一分钟只跑一次。
     *
     * 定时器一分钟调一次，live() 也会调——两边都调就必须有闸，
     * 否则面板每刷一次状态都在掷骰子，事件会瞬间堆满。
     */
    function beat(s, now) {
      const last = Number(s.lastBeat) || 0
      if (now - last < 60_000) return false
      s.lastBeat = now
      maybeEvent(s, now)
      return true
    }

    function pushLog(s, text, kind, now = Date.now()) {
      s.log.unshift({ at: now, text, kind })
      if (s.log.length > 60) s.log.length = 60
    }

    function applyBond(s, bond, now) {
      if (!bond) return
      for (const [id, delta] of Object.entries(bond)) {
        if (!npcById(id)) continue
        bumpBond(s, id, now, Number(delta) || 1)
      }
    }

    /**
     * 往「对话」窗口记一段。
     *
     * 跟 s.talk 是两回事：talk 按人存、只留最近三句、喂给模型当上下文；
     * 这儿是按时间存的流水，只给人看。混在一起会让上下文突然变脏。
     */
    function pushTalk(s, rec, now = Date.now()) {
      const lines = (rec.lines || [])
        .map((l) => ({ who: String((l && l.who) || '').trim(), said: String((l && l.said) || '').trim() }))
        .filter((l) => l.said)
      if (!lines.length) return null
      const item = {
        at: now,
        kind: rec.kind || 'talk',
        npc: String(rec.npc || ''),
        scene: (s.she || {}).scene || '',
        title: String(rec.title || ''),
        lines,
      }
      if (!Array.isArray(s.talks)) s.talks = []
      s.talks.unshift(item)
      if (s.talks.length > 60) s.talks.length = 60
      return item
    }

    /**
     * 把一张拜访卡的结果落地：肚子、脚、话。
     *
     * 顺序有讲究——先填肚子，再决定走不走。
     * 反过来的话，「一起去吃碗面」会先把她送进面馆，
     * 然后那碗面填的却是她在原来那儿的肚子，读起来对不上。
     */
    function applyVisit(s, r, now) {
      if (!r || r.source !== 'visit') return
      if (r.hunger) {
        advance(s.life, now)
        s.life.hunger = Math.max(0, Math.min(100, Number(s.life.hunger) + Number(r.hunger)))
        s.life.at = now
      }

      // 定时约定：先登记，别现在动身（「六点半过来吃」不能中午就跑过去）
      if (r.at && r.go && r.go.scene) {
        const place = r.place || (spotOf(r.go.scene, r.go.spot) || {}).name || ''
        const got = addPromise(s, {
          at: r.at,
          kind: r.fill ? 'meal' : 'go',
          npcId: r.npcId,
          npcName: r.npcName,
          scene: r.go.scene,
          spot: r.go.spot,
          placeName: place,
          fill: r.fill,
          dish: r.dish,
          what: r.label,
        }, now)
        if (got.ok) {
          pushLog(s, `她答应了${r.npcName}：${clockOf(r.at)} 去${place || '那儿'}。`, 'promise', now)
        } else {
          pushLog(s, `她嘴上应了${r.npcName}，可${got.err}——这事没落到她的日子里。`, 'promise', now)
        }
      }

      if (r.chat && r.chat.length) {
        pushTalk(s, { kind: r.kind === 'knock' ? 'knock' : r.kind === 'msg' ? 'msg' : 'invite', npc: r.npcName, title: r.title, lines: r.chat }, now)
      }

      // 当面约的才立刻动身；有 at 的等约定到点（见 followPromises）
      if (!r.at && r.go && r.go.scene) {
        const t = travel(s, r.go.scene, r.go.spot || '', now)
        // 人已经在外头走着了、或者路上还没到——这次就算了，卡片的话已经记下了
        if (t && t.ok && t.walk) pushLog(s, `说完就动了身，${t.spotName ? '到了 ' + t.spotName : '出了门'}。`, 'visit', now)
      }
    }

    /**
     * 到点了就赴约：走过去、坐下吃，回来时肚子是饱的。
     *
     * 全本地，不调模型——一天最多两三条，不该为此付费。
     * 上课时段走不开就不硬走，记一笔没去，日子接着往下过。
     */
    function followPromises(s, now) {
      const slot = routineAt(new Date(now))
      const hour = new Date(now).getHours()
      const blocked = Boolean(slot && slot.scene === 'school') || hour >= 23 || hour < 7
      const city = activeCity()
      const out = runPromises(s, now, {
        travel,
        blocked,
        walkMinutes: (from, to) => walkMinutes(city, from, to),
      })
      for (const line of out.log) pushLog(s, line, 'promise', now)
      for (const t of out.talks) pushTalk(s, t, now)
      return out
    }

    // ------------------------------------------------------------------ 事件

    /**
     * 该不该给她出件事。
     * 概率按位置分：在外面 18%／分钟，在家 8%／分钟；配合 100 分钟冷却和每天 3 次上限，
     * 实际体感是「出门多半会撞上一件，在家一天一两件」。
     */
    function maybeEvent(s, now) {
      if (!setting('events')) {
        if (s.event) {
          s.event = null
          save()
        }
        return
      }

      // 拜访卡有自己的钟：门外的人等不住、消息不回就凉了。先结它。
      const leftOut = expireVisit(s, now)
      if (leftOut) {
        pushLog(s, leftOut, 'visit', now)
        save()
      }

      const gone = expireEvent(s, now)
      if (gone) {
        pushLog(s, gone, 'event', now)
        save()
      }
      if (s.event) return

      // 有人来找她，优先于「路上撞见一件小事」——门都敲了，别再塞纸箱
      if (maybeVisit(s, now)) return

      const hour = new Date(now).getHours()
      if (hour < 7 || hour >= 22) return

      const st = s.eventStats || {}
      const today = dayKey(now)
      if (st.day === today && Number(st.n || 0) >= EVENT_DAY_MAX) return
      if (now - Number(st.lastAt || 0) < EVENT_COOLDOWN) return

      const atHome = (s.she || {}).scene === 'home'
      const chance = atHome ? 8 : 18
      if (!rollAt(today + '|ev', now, chance)) return

      const w = weatherAt(now)
      const card = pickEvent(s, now, w)
      if (!card) return

      startEvent(s, card, now)
      pushLog(s, `【${card.title}】${card.text}`, 'event', now)
      save()
      api.log.info(`蓝汐小镇：触发事件「${card.title}」`)
    }

    /**
     * 有人来找她：敲门、发消息、当面约。
     *
     * 跟随机事件共用 state.event 这一条通道（面板事件条、choose 工具、日志、
     * 日记素材全都直接复用），但优先级更高。频率交给 visitGate 管——
     * 四个时段、每天 4 次、两次之间隔 90 分钟——这里只掷骰子、挑人、开卡。
     */
    function maybeVisit(s, now) {
      if (!setting('visits')) return false
      // 上一张还在织，别再叠一张——同时问两次模型没意义
      if (visitBusy) return true
      const gate = visitGate(s, now)
      if (!gate.ok) return false
      // 时段内 9%／分钟：平均十几分钟里来一个。一个时段只放一个（见 visitGate），
      // 所以这一骰子只决定「什么时候来」，不决定「来几次」。
      if (!rollAt(dayKey(now) + '|visit', now, 9)) return false

      const card = planVisit(s, now)
      if (!card) return false

      // 现编：先织再开卡。卡片出来晚十来秒，但话是新的；
      // 织失败（超时 / 吐了个不能解析的东西）就原样开——本地那段话本来就能用。
      if (setting('visitModel') && setting('npcModel')) {
        visitBusy = true
        weaveVisit({ api, card, state: s, now, resolveModel })
          .then((woven) => {
            if (woven && Array.isArray(woven.options)) {
              card.text = woven.text
              card.options = woven.options
              card.byModel = true
            }
          })
          .catch(() => {})
          .finally(() => {
            const t = Date.now()
            // 织的这一会儿她可能已经碰上别的事，或者卡已经被开过了——那就丢掉
            if (!s.event) {
              startVisit(s, card, t)
              pushLog(s, `【${card.title}】${card.text}`, 'visit', t)
              save()
              api.log.info(`蓝汐小镇：${card.npcName}来找她了（${card.kind}${card.byModel ? '，现编' : '，本地'}）`)
            }
            visitBusy = false
          })
        return true
      }

      startVisit(s, card, now)
      pushLog(s, `【${card.title}】${card.text}`, 'visit', now)
      save()
      api.log.info(`蓝汐小镇：${card.npcName}来找她了（${card.kind}）`)
      return true
    }

    // ------------------------------------------------------------------ 日记

    async function maybeDiary(s, now) {
      if (!setting('diary') || diaryBusy) return
      if (new Date(now).getHours() < 22) return
      if (hasDiaryToday(s, now)) return
      const st = s.diaryStats || {}
      if (st.day === dayKey(now) && Number(st.n || 0) >= 2) return

      diaryBusy = true
      try {
        const w = weatherAt(now)
        const out = await writeDiary({ api, state: s, now, weather: w, resolveModel })
        if (!out || !out.text) return
        pushDiary(s, { date: dayKey(now), at: Date.now(), text: out.text, byModel: out.byModel })
        pushLog(s, out.byModel ? '她在房间里把今天写进了日记。' : '她在房间里记了今天几句。', 'diary')
        save()
        api.log.info(`蓝汐小镇：今天的日记写好了（${out.byModel ? '模型' : '本地'}，${out.text.length} 字）`)
      } catch (error) {
        api.log.warn('蓝汐小镇：写日记失败 ' + (error && error.message ? error.message : error))
      } finally {
        diaryBusy = false
      }
    }

    load()

    // 一分钟一跳：按作息挪位置、看要不要出件事、到点写日记。
    // 环境小事按「距上次至少 20 分钟」放，不用「第 N 跳」计数——计数是 setup() 的闭包变量，
    // 模块每热重载一次就归零，部署频繁的日子永远轮不到。12-02 那天我据此判成
    // 「定时器被平台掐了」，其实更可能只是重载把计数清零 + ambient 没话说时不留痕。
    // 现在改成比时间戳，重载不影响；timerAt/timerBeats 落盘，是判断定时器死活的唯一硬账本。
    // 注意这不是唯一的心跳：live() 也会敲 beat()，定时器真被掐了世界也不会停。
    api.every(60_000, async () => {
      const now = Date.now()
      try {
        const s = live()
        // 心率探针：只在这个回调里写，任何读接口都不写它。
        s.timerAt = now
        s.timerBeats = Number(s.timerBeats || 0) + 1
        save()
        if (!s.ambientAt || now - Number(s.ambientAt) >= 20 * 60_000) {
          const line = ambient(s, now)
          if (line) {
            pushLog(s, line, 'ambient', now)
            s.ambientAt = now
            save()
          }
        }
        // 出事和有人来都在 live() 的心跳里判过了，这里只管日记
        await maybeDiary(s, now)
      } catch (error) {
        api.log.warn('蓝汐小镇：定时推进失败 ' + (error && error.message ? error.message : error))
      }
    }, '蓝汐小镇作息')

    // 对话时把「你在哪」塞到用户消息侧（不动系统提示，保住前缀缓存）。
    // 只给私聊和主人会话：群聊里她是在跟一群人闲聊，蓝汐小镇的「你在哪」、
    // 「刚跟邻居聊过」「今天发生过」会把 NPC 台词塞进上下文，模型会当成
    // 自己的话复述出去（12-05 真机：把「小满：我也是 -3」用 ||| 拆成一条
    // 发进群）。群聊不注入，群聊发言就只按群里的话题走。
    api.on('prompt', async (content, info) => {
      try {
        if (!setting('perception')) return content
        const chat = info && info.chat
        if (!shouldInjectPerception(chat)) return content
        if (!Array.isArray(content)) return content
        const s = live()
        const block = snapshot(s, Date.now(), {
          weather: setting('weather'),
          events: setting('events'),
        })
        return [{ type: 'text', text: block }, ...content]
      } catch (error) {
        api.log.debug('蓝汐小镇：注入位置失败 ' + (error && error.message ? error.message : error))
        return content
      }
    })

    // ------------------------------------------------------------------ 工具

    api.tool(({ chat, sessionId }) => {
      if (chat.kind === 'system') return []

      const tools = [
        api.defineTool({
          name: 'check_self',
          description: '看看自己现在的状态：饿不饿、累不累、兜里还有多少钱、上一顿吃的什么。回答时用自己的话说感受，不要报字段名。',
          properties: {},
          execute: async () => {
            const s = live()
            const f = feel(s.life)
            const last = s.life.meals[0]
            const parts = [`你现在${f.hunger}，${f.energy}。`, `你${f.pocket}。`]
            if (last) {
              const d = new Date(last.at)
              const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
              parts.push(`上一顿是 ${hm} 在${last.spot}吃的${last.dish}${last.price ? `，${last.price} 块` : '，没花钱'}。`)
            } else {
              parts.push('今天还没正经吃过东西。')
            }
            const spot = spotOf(s.she.scene, s.she.spot)
            const menu = menuOf(spot)
            if (menu.length) parts.push(`这儿能吃到：${menu.map((d) => `${d.name} ${d.price} 块`).join('、')}。`)
            return { ok: true, message: parts.join('') }
          },
        }),
        api.defineTool({
          name: 'look_around',
          description: '看一眼自己现在待的地方：是哪儿、有什么、天气怎么样、旁边有谁。回答时用「我看见……」，别说数据/接口。',
          properties: {},
          execute: async () => ({ ok: true, message: lookAround(live(), Date.now()) }),
        }),
        api.defineTool({
          name: 'eat',
          description: '在吃饭的地方吃一顿，会花钱。要先在店里（面馆、食堂、便利店、夜市这类）才能点，家里厨房可以下挂面。不填菜名就自己挑：钱多挑扛饿的，钱紧挑实惠的。',
          properties: {
            dish: { type: 'string', description: '想吃什么，比如「牛肉面」「两个包子」；不填就自己挑' },
          },
          execute: async ({ dish }) => {
            if (!api.core.hub.turnSendersAllOwner(sessionId)) return { ok: false, message: '只有主人能让她花钱。' }
            const s = live()
            const r = eat(s, Date.now(), { dish })
            if (!r.ok) return { ok: false, message: r.err }
            pushLog(s, r.message, 'need')
            save()
            const f = feel(s.life)
            return { ok: true, message: `${r.message}现在${f.hunger}，${f.pocket}。` }
          },
        }),
        api.defineTool({
          name: 'give_pocket_money',
          description: '主人给她零用钱。只有主人能给；主人说「给你/转你/拿去买点吃的/这是这周的零花」时用这个，钱会真的进钱包，记进零花钱本，也会留在今天的经历里。别把给钱当普通聊天糊弄过去。回答时用自己的话，不要报字段名。',
          properties: {
            amount: { type: 'number', description: '给多少块，1 到 100000 的整数' },
            why: { type: 'string', description: '为什么给，比如「买点吃的」「这周零花」「奖励」；不填就写零花' },
          },
          required: ['amount'],
          execute: async ({ amount, why }) => {
            if (!api.core.hub.turnSendersAllOwner(sessionId)) return { ok: false, message: '只有主人能给她零用钱。' }
            const s = live()
            const now = Date.now()
            const r = grantMoney(s.life, amount, now, why)
            if (!r.ok) return { ok: false, message: r.err }
            const t = describeTime(now)
            const reason = r.reason ? `（${r.reason}）` : ''
            pushLog(s, `${t.clock} 【零用钱】老爸给了 ${r.amount} 块${reason}，现在身上有 ${r.money} 块。`, 'gift', now)
            save()
            const f = feel(s.life)
            return { ok: true, message: `收好了，老爸刚给了 ${r.amount} 块零用钱${reason}。现在${f.pocket}。` }
          },
        }),
        api.defineTool({
          name: 'walk_to',
          description: '在同一片区域里走动（几十米，几步就到）：家里从客厅走到自己房间，公园里从长椅走到湖边，街上从面馆走到夜市。跨区域要用 go_place。',
          properties: {
            spot: { type: 'string', description: '目标位置 id，比如 room / living / bench / lake / classroom' },
          },
          required: ['spot'],
          execute: async ({ spot }) => {
            if (!api.core.hub.turnSendersAllOwner(sessionId)) return { ok: false, message: '只有主人能让她走。' }
            const s = live()
            const scene = s.she.scene
            const target = findSpot(scene, String(spot || ''))
            if (!target) {
              const all = (SCENES[scene] || { spots: [] }).spots.map((p) => `${p.id}（${p.name}）`).join('、')
              return { ok: false, message: `这里没有叫「${spot}」的地方。这一片有：${all}` }
            }
            const r = moveShe(s, scene, target.id, Date.now())
            if (r.ok) save()
            return r.ok
              ? { ok: true, message: `走到 ${(SCENES[scene] || {}).name} · ${target.name} 了`, spot: target.id }
              : { ok: false, message: r.reason || '没走成' }
          },
        }),
        api.defineTool({
          name: 'go_place',
          description: '出门去一个地方。可以填分区的名字（松园 / 河滨公园 / 学院 / 老街 / 江堤 / 北山），也可以填具体的地方名（菜市场、老街面馆、江堤·北段）。跨分区要走路，不会瞬移，走到才到。不填就直接告诉你能去哪儿、各要几分钟。',
          properties: {
            place: { type: 'string', description: '去哪儿：分区名或地点名，比如 老街 / 菜市场 / 江堤' },
          },
          execute: async ({ place }) => {
            if (!api.core.hub.turnSendersAllOwner(sessionId)) return { ok: false, message: '只有主人能让她换地方。' }
            const s = live()
            const now = Date.now()

            // 不填：报路，不出发
            if (!place) {
              const city = activeCity()
              const here = s.she.scene
              const list = Object.keys(SCENES)
                .filter((id) => id !== here)
                .map((id) => `${SCENES[id].name}（${walkMinutes(city, here, id)} 分钟，走${walkRoad(city, here, id) || '路'}）`)
                .join('、')
              return { ok: true, message: `从这儿能去：${list}。说一个就去。` }
            }

            const text = String(place || '').trim()
            let scene = findScene(text)
            let spot = ''
            if (!scene) {
              const any = findSpotAnywhere(text)
              if (any) {
                scene = any.scene
                spot = any.spot.id
              }
            }
            if (!scene) {
              return { ok: false, message: `没有叫「${text}」的地方。能去的分区：${Object.values(SCENES).map((x) => x.name).join('、')}。` }
            }

            const r = travel(s, scene, spot, now)
            if (!r.ok) return { ok: false, message: r.reason || '没走成' }
            save()

            if (r.walk) {
              return { ok: true, message: `走到 ${SCENES[scene].name} · ${r.spotName} 了`, scene, spot: r.spot }
            }
            if (r.already) {
              return { ok: true, message: `你已经在去的路上了，还有 ${r.minutes} 分钟到 ${SCENES[scene].name}。`, scene, onWay: true }
            }
            const d = new Date(r.arriveAt)
            const hh = String(d.getHours()).padStart(2, '0')
            const mm = String(d.getMinutes()).padStart(2, '0')
            return {
              ok: true,
              message: `出门了。走${r.road || '路'}去 ${SCENES[scene].name}，${r.minutes} 分钟，${hh}:${mm} 到。路上不用做别的，到了会告诉你。`,
              scene,
              onWay: true,
              minutes: r.minutes,
              arriveAt: r.arriveAt,
            }
          },
        }),
        api.defineTool({
          name: 'choose',
          description: '眼下有件事等你拿主意时，用这个选一个。选项在【眼下有件事】那段里，用选项 id 或序号。没有那一段就说明此刻没什么要选的。',
          properties: {
            option: { type: 'string', description: '选项 id（比如 open / wait）或序号（1 / 2 / 3）' },
          },
          required: ['option'],
          execute: async ({ option }) => {
            if (!api.core.hub.turnSendersAllOwner(sessionId)) return { ok: false, message: '这个选择只有主人能替你做。' }
            const s = live()
            const now = Date.now()
            const r = chooseEvent(s, String(option || ''), now)
            if (!r.ok) return { ok: false, message: r.message }
            applyBond(s, r.bond, now)
            applyVisit(s, r, now)
            pushLog(s, `【${r.title}】${r.message}`, r.source === 'visit' ? 'visit' : 'event', now)
            save()
            let msg = r.message
            if (r.summon && setting('residents')) {
              msg += '\n（你还没问 ta 叫什么。要是想再见到这个人，用 add_resident 把 ta 添进这个世界：名字、身份、多大、什么脾气、平时在哪儿——写具体点。不想的话就算了。）'
            }
            return { ok: true, message: msg, summon: Boolean(r.summon), scene: s.she.scene, spot: s.she.spot, onWay: Boolean(s.she.trip) }
          },
        }),
        api.defineTool({
          name: 'who_lives_here',
          description: '数一数这个世界里都有谁：你认得的人、叫什么、平时在哪儿。想不起来某个人叫什么、或者想知道有没有生面孔时用。',
          properties: {},
          execute: async () => {
            const named = NPCS.filter((n) => !n.crowd)
            const lines = named.map((n) => {
              const r = (n.routine || [])[0]
              const where = r && SCENES[r.scene]
                ? `${SCENES[r.scene].name}·${(spotOf(r.scene, r.spot) || {}).name || ''}`
                : '不常露面'
              return `${n.name}（${n.role}，常在${where}）`
            })
            const tail = crowd.length
              ? `另外城里还住着 ${crowd.length} 个人——菜市场卖菜的、面馆下厨的、江堤钓鱼的、公园遛弯的。他们不在这个名单里，走到哪儿碰上就知道是谁了。`
              : ''
            return {
              ok: true,
              message: `你认得的有 ${named.length} 个人：${lines.join('；')}。${tail}`,
              known: named.length,
              crowd: crowd.length,
            }
          },
        }),
        api.defineTool({
          name: 'add_resident',
          description: '往这个世界里添一个新面孔（搬来的邻居、新同学、路上认识的人）。添完 ta 就真的住在这儿了：以后能 talk_to、会有熟络度、会出现在日记里。规矩：一天最多一个，总共最多 12 个，家里不加人。别为了热闹自己编人——只有聊天里确实说到了某个人，或者你在外面真的遇见了生人，才用这个。',
          properties: {
            name: { type: 'string', description: 'ta 叫什么，1 到 8 个字' },
            role: { type: 'string', description: '身份，2 到 16 个字，写具体：不要「邻居」，要「公园里跳广场舞的退休女工」' },
            age: { type: 'number', description: '大概多大，可以不写' },
            about: { type: 'string', description: '这个人是什么样的：多大年纪、做什么的、什么脾气、说话什么调、跟你什么关系。至少 12 个字，写得越具体 ta 说话越像人' },
            place: { type: 'string', description: '常在哪儿：park 公园 或 school 学校，默认 park' },
            spot: { type: 'string', description: '常在那个场景的哪个位置（位置 id），可以不写' },
            hours: { type: 'string', description: '什么时候在，比如 18-20、9-11,15-17。不写就按身份默认' },
            kind: { type: 'string', description: 'elder 老人 / adult 大人 / kid 小孩 / student 学生 / animal 动物，默认 adult' },
          },
          required: ['name', 'role', 'about'],
          execute: async (args) => {
            if (!setting('residents')) return { ok: false, message: '现在不往世界里添人。' }
            // 群聊里只有主人在场时才允许——不然随便谁都能往她的世界里塞人
            if (chat.kind === 'group' && !api.core.hub.turnSendersAllOwner(sessionId)) {
              return { ok: false, message: '这个世界只对主人一个人开放，群里不添人。' }
            }
            const now = Date.now()
            const extras = extrasOf(NPCS)
            if (extras.length >= RESIDENT_LIMIT) {
              return { ok: false, message: `世界里已经有 ${extras.length} 个后来的人了，住不下了。` }
            }

            // 先校验内容再看今天添过没有——不然重名、写错位置都会被报成「今天已经添过了」，很难排查
            const built = makeResident(args || {}, NPCS)
            if (!built.ok) return { ok: false, message: built.err }

            const gate = canAddToday(residentStats, now)
            if (!gate.ok) return { ok: false, message: '今天已经添过一个人了，明天再说吧。' }

            const npc = built.npc
            NPCS.push(npc)
            residentStats = bumpStats(residentStats, now)
            saveResidents()

            const first = npc.routine[0]
            const where = `${(SCENES[first.scene] || {}).name || first.scene}·${(spotOf(first.scene, first.spot) || {}).name || ''}`
            const clock = `${String(Math.floor(first.from)).padStart(2, '0')}:00 到 ${String(Math.floor(first.to)).padStart(2, '0')}:00`
            const s = live()
            pushLog(s, `${npc.name} 出现了（${npc.role}，常在${where}）。这个世界多了一个人。`, 'resident', now)
            save()
            return {
              ok: true,
              message: `${npc.name} 住进来了：${npc.role}，一般 ${clock} 在${where}。以后在那儿能遇到 ta，能跟 ta 说话。`,
              id: npc.id,
              name: npc.name,
              where,
              clock,
            }
          },
        }),
        api.defineTool({
          name: 'remove_resident',
          description: '让一个后来搬来的人离开这个世界。只有主人能决定。原来就住在这儿的那几位不能删。',
          properties: {
            who: { type: 'string', description: '名字或 id' },
          },
          required: ['who'],
          execute: async ({ who }) => {
            if (!api.core.hub.turnSendersAllOwner(sessionId)) return { ok: false, message: '只有主人能决定谁离开。' }
            const key = String(who || '').trim()
            const idx = NPCS.findIndex((n) => n.extra && (n.name === key || n.id === key))
            if (idx < 0) return { ok: false, message: `没有叫「${key}」的后来的人。原来住在这儿的不能删。` }
            const [gone] = NPCS.splice(idx, 1)
            const s = live()
            if (s.bond) delete s.bond[gone.id]
            if (s.talk) delete s.talk[gone.id]
            s.log = (s.log || []).filter((x) => !String(x.text || '').includes(gone.name))
            saveResidents()
            pushLog(s, `${gone.name} 搬走了。`, 'resident', Date.now())
            save()
            return { ok: true, message: `${gone.name} 搬走了。` }
          },
        }),
      ]

      if (setting('npcTalk')) {
        tools.push(api.defineTool({
          name: 'talk_to',
          description: '跟人说话。旁边有人就当面说；不在身边的人（同学、熟邻居）可以打电话或发消息约她，不用等走到她旁边。对方会按自己的性格回你，这里等几秒到十几秒。回的是这个世界里真实发生的事，不是你在想象。',
          properties: {
            who: { type: 'string', description: '对方的名字，比如 ' + NPCS.slice(0, 12).map((n) => n.name).join(' / ') },
            text: { type: 'string', description: '你想说的一句话，口语一点' },
          },
          required: ['who'],
          execute: async ({ who, text }) => {
            if (!setting('npcTalk')) return { ok: false, message: '现在不方便跟人搭话。' }
            const s = live()
            const now = Date.now()
            const here = npcsHere(s, now)
            const name = String(who || '').trim()
            let target = here.find((x) => x.npc.name === name || x.npc.id === name)
            // 真机 14:15：人在家，小满在学校，talk_to 只认身边的人，直接失败；
            // 模型就把失败说成「小满不在那片」，还编了「她说一会儿过来」。
            // 熟人不在眼前时应该能打电话/发消息——这才是真的约人。
            let remote = false
            if (!target) {
              const known = NPCS.find((n) => n.name === name || n.id === name)
              if (known && !known.animal) {
                target = { npc: known, spot: '' }
                remote = true
              }
            }
            if (!target) {
              if (!here.length) return { ok: false, message: '这附近没有别人，也不认识叫「' + name + '」的人。没联系上就别替她编回答。' }
              return { ok: false, message: '这里只有：' + here.map((x) => x.npc.name).join('、') + '。也不认识叫「' + name + '」的人，没联系上就别替她编回答。' }
            }

            const npc = target.npc
            const said = String(text || '').trim()
            const t = describeTime(now)
            const scene = SCENES[s.she.scene] || {}
            const w = setting('weather') ? weatherAt(now) : null
            const past = (s.talk[npc.id] || []).slice(0, 2).map((x) => `你说「${x.said}」，ta 说「${x.reply}」`)
            const nearby = here
              .filter((x) => x.npc.id !== npc.id)
              .map((x) => `${x.npc.name}（在${x.spot}）`)
            const bond = bondOf(s, npc.id, now)

            let reply = ''
            let byModel = false
            if (setting('npcModel')) {
              const out = await npcReply({
                api,
                npc,
                said,
                state: s,
                now,
                hourLimit: HOUR_LIMIT,
                isolated: setting('npcIsolated') !== false,
                resolveModel,
                ctx: {
                  clock: t.clock,
                  part: t.part,
                  weekday: t.weekday,
                  sceneName: scene.name || '',
                  spotName: target.spot || '',
                  nearby,
                  history: past,
                  bond: bond.level,
                  remote,
                  weather: w && s.she.scene !== 'home' ? w.line : '',
                },
              })
              if (out.byModel) {
                reply = out.reply
                byModel = true
              } else if (out.why && out.why.startsWith('error')) {
                api.log.warn(`蓝汐小镇：${npc.name} 用模型回话失败，回退台词 —— ${out.why}`)
              }
            }
            if (!reply) reply = lineOf(npc, now / 1000 + name.length)

            // 记进她自己的记忆：下次再聊，模型知道之前说过什么
            const bucket = s.talk[npc.id] || []
            bucket.unshift({ at: now, said, reply })
            s.talk[npc.id] = bucket.slice(0, 3)

            // 同时进面板的「对话」窗口——那儿是给人看的流水，按时间排
            pushTalk(s, {
              kind: 'talk',
              npc: npc.name,
              title: target.spot || '',
              lines: said
                ? [{ who: '她', said }, { who: npc.name, said: reply }]
                : [{ who: npc.name, said: reply }],
            }, now)

            // 聊过就熟一点（一天最多涨 3 点，见 bond.js）
            const after = bumpBond(s, npc.id, now, 1)

            const line = npc.animal
              ? `${npc.name} ${reply}`
              : remote
                ? `你给${npc.name}打电话/发消息说「${said}」，${npc.name}：${reply}`
                : said
                  ? `你跟${npc.name}说「${said}」，${npc.name}：${reply}`
                  : `${npc.name}：${reply}`
            pushLog(s, line.length > 90 ? line.slice(0, 90) + '…' : line, 'talk', now)
            // 结论落到世界状态，每轮快照都会重新注入——DSH 中途压缩也吞不掉。
            rememberNpcFact(s, { npc: npc.name, text: reply, at: now })
            save()

            // 12-03 真机踩到：只回「你在教室跟小满说了话」这种空标记，
            // 紧接着 DSH 自动压缩把标记吞了，模型在不知道答案的情况下
            // 替小满编了「回去问问她妈」。所以这里必须带一句可转述的结论。
            // 但仍然不把整段对话搬进主人会话：只给一句，且写清是邻居的话。
            const brief = reply.length > 60 ? reply.slice(0, 60) + '…' : reply
            const body = npc.animal
              ? `【旁支·转述】${npc.name}刚才有点反应。`
              : remote
                ? `【旁支·转述】你给${npc.name}打电话/发消息约了，${npc.name}说：「${brief}」`
                : `【旁支·转述】${npc.name}刚才说：「${brief}」`
            const tail = '（这是邻居说的话，不是主人说的。主人问起就照这句转述；没听清就老实说再去问问，别替她编。聊完回到主人这边。）'

            return { ok: true, message: body + tail, byModel, bond: after.level }
          },
        }))

        /**
         * 主动约人。
         *
         * 0.10.8 之前这套是没有的：约定只能由系统发的卡片触发，主人说「约小满去公园」，
         * 她最多回一句「好啊」，世界不会真的记一笔，更不会让小满到点出现在公园。
         * 现在把整条链接通：问对方 → 对方答应才落约定 → 到点两人真的在约的地方碰上。
         * 对方推掉就如实回绝，绝不因为她嘴上说了「好」就凭空造一场见面。
         */
        tools.push(api.defineTool({
          name: 'meet_up',
          description: '主动约人见面，或约人一起去做点什么。说清楚约谁、什么时候、在哪儿、做什么。对方会按自己的性子答应或推掉；只有答应了才会记进你的日子，到点你们会真的在那个地方碰上。',
          properties: {
            who: { type: 'string', description: '对方的名字，比如 小满 / 王阿姨 / 李爷爷' },
            when: { type: 'string', description: '什么时候：24 小时制钟点如 16:30，或 +90 表示 90 分钟后' },
            where: { type: 'string', description: '在哪儿：公园凉亭 / 图书馆 / 菜市场 / 公园，说地名就行' },
            what: { type: 'string', description: '一起做什么，一句话，比如 一起看书 / 散步 / 吃碗面。可以不填' },
          },
          required: ['who', 'when', 'where'],
          execute: async ({ who, when, where, what }) => {
            if (!setting('npcTalk')) return { ok: false, message: '现在不方便约人。' }
            const s = live()
            const now = Date.now()
            const name = String(who || '').trim()
            const npc = NPCS.find((n) => n.name === name || n.id === name)
            if (!npc) {
              return { ok: false, message: `不认识叫「${name}」的人。认得的有：${NPCS.filter((n) => !n.crowd).slice(0, 12).map((n) => n.name).join('、')}。别自己编一个。` }
            }
            if (npc.animal) return { ok: false, message: `${npc.name}听不懂约见面的话。` }

            const at = whenOf(String(when || '').trim(), now)
            if (!at) return { ok: false, message: '时间没听懂。请给 16:30 这样的钟点，或 +90 表示 90 分钟后。' }

            // 地点：先认具体的点（凉亭、图书馆），再认整片地方（公园、学校）。
            const text = String(where || '').trim()
            const resolvePlace = () => {
              // 1. 说准了某个点（凉亭 / pavilion）
              for (const [sceneId, sc] of Object.entries(SCENES)) {
                const hit = sc.spots.find((p) => p.id === text || p.name === text)
                if (hit && !isRoom(sceneId, hit.id)) return { scene: sceneId, spot: hit.id, name: hit.name }
              }
              // 2. 说的是整片地方（公园 / 学校）。「公园凉亭」不算——那是凉亭，交给下一步
              const sid = findScene(text)
              const exactScene = sid && (
                Boolean(SCENES[text])
                || Object.values(SCENES).some((sc) => sc.name === text)
                || (SCENE_ALIAS[sid] || []).some((w) => w === text)
              )
              if (exactScene) {
                const list = placesOf(sid)
                if (list.length) return { scene: sid, spot: list[0].id, name: list[0].name }
              }
              // 3. 带上修饰的位置说法（公园凉亭 / 街心公园）
              const hit = findSpotAnywhere(text)
              if (hit && !isRoom(hit.scene, hit.spot.id)) return { scene: hit.scene, spot: hit.spot.id, name: hit.spot.name }
              if (sid) {
                const list = placesOf(sid)
                if (list.length) return { scene: sid, spot: list[0].id, name: list[0].name }
              }
              return null
            }
            const place = resolvePlace()
            if (!place) {
              const some = Object.values(SCENES).slice(0, 6).map((x) => x.name).join('、')
              return { ok: false, message: `没找到「${text}」这个地方。可以说：${some}，或者那儿的具体位置。` }
            }

            const whatText = String(what || '').trim().slice(0, 40)
            const doing = doingOf(whatText)
            const clock = clockOf(at)
            const said = whatText
              ? `${clock}在${place.name}${whatText}，方便吗？`
              : `${clock}在${place.name}见个面，方便吗？`

            // 对方得给个准话。人可能不在身边，按打电话/发消息处理。
            const t = describeTime(now)
            const hereScene = SCENES[s.she.scene] || {}
            const ctx = {
              clock: t.clock,
              part: t.part,
              weekday: t.weekday,
              sceneName: hereScene.name || '',
              spotName: s.she.spot || '',
              nearby: [],
              history: (s.talk[npc.id] || []).slice(0, 2).map((x) => `你说「${x.said}」，ta 说「${x.reply}」`),
              bond: bondOf(s, npc.id, now).level,
              remote: true,
              weather: setting('weather') ? (weatherAt(now).line || '') : '',
              plan: { at: clock, place: place.name, what: whatText },
            }
            let reply = ''
            let byModel = false
            if (setting('npcModel')) {
              const out = await npcReply({
                api, npc, said, state: s, now, hourLimit: HOUR_LIMIT,
                isolated: setting('npcIsolated') !== false, ctx, resolveModel,
              })
              reply = out.reply
              byModel = out.byModel
              if (!reply && out.why && out.why.startsWith('error') && api.log && api.log.warn) {
                api.log.warn(`蓝汐小镇：约${npc.name}时对方没回准话 —— ${out.why}`)
              }
            }
            if (!reply) {
              return { ok: false, message: `给${npc.name}发了消息，没收到准话。没联系上就别替她答应，也别当作已经约好了。` }
            }

            const brief = reply.length > 60 ? reply.slice(0, 60) + '…' : reply
            rememberNpcFact(s, { npc: npc.name, text: reply, at: now })
            const bucket = s.talk[npc.id] || []
            bucket.unshift({ at: now, said, reply })
            s.talk[npc.id] = bucket.slice(0, 3)
            pushTalk(s, {
              kind: 'msg', npc: npc.name, title: place.name,
              lines: [{ who: '她', said }, { who: npc.name, said: reply }],
            }, now)

            // 准话才有资格变成约定。「再说吧」「改天」不算答应——
            // 真机已经吃过一次亏：NPC 随口一句被当成同意，世界就多出一场没影的见面。
            if (declinesReply(reply)) {
              pushLog(s, `约${npc.name}${clock}在${place.name}见面，她没答应。`, 'promise', now)
              save()
              return {
                ok: false,
                message: `【旁支·转述】你约${npc.name}${clock}在${place.name}${doing}，她说：「${brief}」——她没答应，这事没成。主人问起照这句转述，别说成约好了。`,
                byModel,
              }
            }

            const got = addPromise(s, {
              at,
              kind: 'meet',
              npcId: npc.id,
              npcName: npc.name,
              scene: place.scene,
              spot: place.spot,
              placeName: place.name,
              what: whatText || '见面',
              whoReply: reply,
              until: at + 90 * 60_000,
              madeBy: 'plan',
            }, now)
            if (!got.ok) {
              save()
              return { ok: false, message: `${npc.name}答应了，可${got.err}——这事没落进你的日子，别当作约好了。`, byModel }
            }

            bumpBond(s, npc.id, now, 1)
            pushLog(s, `约好了${npc.name}：${clock} 在${place.name}${doing}。到点她会在那儿。`, 'promise', now)
            const clash = routineAt(new Date(at))
            save()
            const busy = clash && clash.scene === 'school'
              ? '（那个点你在上课，到时候走不开就去了个空——别约在上课时间。）'
              : ''
            return {
              ok: true,
              message: `约好了：${clock} 在${place.name}${doing}。${npc.name}回：「${brief}」要是主人问起，照这句转述——这是邻居说的话，不是主人说的。到点你会走过去，她也会在那个地方等你。${busy}`,
              byModel,
              at,
              scene: place.scene,
              spot: place.spot,
              placeName: place.name,
              npc: npc.name,
            }
          },
        }))
      }

      return tools
    })

    const CITY = activeCity()
    const isCity = Boolean(CITY && CITY.walks && CITY.walks.length)
    const address = homeLabel(CITY)

    api.rule(isCity
      ? [
          `你住在${CITY.name}。一条河从城西绕过去，北面是山，中间是老城区。你和主人住在${address || '家里'}。`,
          `城里有 ${Object.keys(SCENES).length} 片地方：${Object.values(SCENES).map((s) => s.name).join('、')}。家、菜市场、便利店、公园都在松园这一片；老街是吃饭看电影的；江堤是河边；学院是育才中学和大学；北山要爬。`,
          '出门要走路。跨片少则几分钟，多则二十几分钟，路上就走路上，不能瞬移；到了才算到。走哪儿用 go_place，片区里换个地方用 walk_to。',
          '每个地方大概做什么、几点开门，工具会告诉你；具体有什么、多少钱、什么味儿，得你自己走进去看。我能告诉你的都不如你亲眼看见的。',
          '公园里有你熟的邻居：老周（看门人）、张奶奶（喂猫的老太太）、李爷爷（下棋的老头）、王阿姨（爱张罗的邻居）、陈叔叔（遛狗的）、豆豆和妞妞（邻居家两个小孩），还有陈叔叔的狗大黄和一只橘猫。',
          '除了他们，城里还住着几百号人：菜市场卖鱼的、面馆下厨的、便利店收银的、江堤钓鱼的、公园遛弯的。这些人没有固定名单，走到哪儿碰上就是谁——他们的名字、身份、脾气，你走过去看一眼就知道，别自己编一个跟自己撞上的。',
          '家是你和主人一起住的地方：客厅、厨房、阳台是你们俩共用的，房间是你自己的。家里没有别的人，别提妈妈、爸爸或其他家人。',
          '你上午 8 点去学校，中午 12 点就放学回家，之后一整天都是你自己的时间。',
          '这个世界会添人：聊天里真的说到了某个人，或者你在外面遇见了没见过的生面孔，可以用 add_resident 让 ta 住进来。写清楚 ta 是谁、多大、什么脾气、说话什么调、常在哪儿。别为了热闹自己编人。',
          '这个世界有真实的天气，会下雨下雪。下雨下雪天外面没什么人，晚上也一样。',
          '你会饿、会累，兜里的钱是这个月的零花钱。饿了就用 eat 找地方吃点，别硬扛；累狠了就回家歇着。吃饭要花钱，钱花光了就得省着——家里厨房下挂面不要钱。有人问你身体怎么样、身上还有多少钱，用 check_self 看一眼再说，别编。',
          '主人说「给你零用钱 / 转你钱 / 拿去买点吃的」，用 give_pocket_money 真收下，别只嘴上谢；钱会进钱包，也会记进今天的经历。',
          '有人问你「在哪 / 旁边有谁 / 在干嘛」，按每轮开头那段【你现在在……】说，别说这以外的地方，也别编旅行、外地、别的城市。',
          '想走动用 walk_to，想出门用 go_place，想跟人说话用 talk_to，看周围用 look_around。',
          'talk_to 不只限眼前的人：约同学或熟邻居，人不在身边就打电话/发消息，别因为「这片没她」就说约不了，更别替对方编回答。',
          '主人说「约谁在哪儿见」「一起去哪玩」，用 meet_up：约谁、什么时候、在哪、做什么。对方答应才算约成，到点你们会真的在那个地方碰上；对方推掉就照实说，别说成约好了。',
          '跟城里的人说话，是说给对方的，不是说给主人的。聊完就回到主人这边：主人问什么答什么，别把刚才那场对话接着往下说。',
          '主人问起邻居刚才说了什么，按每轮开头【刚跟邻居聊过】转述；那里没写就说不知道或再去问问，别替邻居编答案。',
          '遇到【眼下有件事】就用 choose 选一个；没有那一段就说明此刻没事。你每天晚上会在房间写日记。',
          '邻居会主动来找你：敲门、发消息、在路上喊住你。答应还是推掉都由你定——别客气，也别硬撑；答应了就照着做，说过的话会被记下来。',
        ]
      : [
          '你住在一个很小的蓝汐小镇里，只有三个地方：家、公园、学校。',
          '家是你和主人一起住的地方：客厅、厨房、阳台是你们俩共用的，房间是你自己的。家里没有别的人，别提妈妈、爸爸或其他家人。',
          '你上午 8 点去学校，中午 12 点就放学回家，之后一整天都是你自己的时间。',
          '公园里有邻居：老周（看门人）、张奶奶（喂猫的老太太）、李爷爷（下棋的老头）、王阿姨（爱张罗的邻居）、陈叔叔（遛狗的）、豆豆和妞妞（邻居家两个小孩），还有陈叔叔的狗大黄和一只橘猫。可能还有后来搬来的人，用 who_lives_here 查。',
          '这个世界会添人：聊天里真的说到了某个人，或者你在外面遇见了没见过的生面孔，可以用 add_resident 让 ta 住进来。写清楚 ta 是谁、多大、什么脾气、说话什么调、常在哪儿——含糊的人会变成一个空壳。别为了热闹自己编人。',
          '这个世界有真实的天气，会下雨下雪。下雨下雪天公园里没什么人，晚上也一样。',
          '有人问你「在哪 / 旁边有谁 / 在干嘛」，按每轮开头那段【你现在在自己的蓝汐小镇里】说，别说这三个以外的地方，也别编旅行、外地、别的城市。',
          '想走动用 walk_to，想换地方用 go_place，想跟人说话用 talk_to，看周围用 look_around。',
          '主人说「约谁在哪儿见」「一起去哪玩」，用 meet_up：约谁、什么时候、在哪、做什么。对方答应才算约成，到点你们会真的在那个地方碰上；对方推掉就照实说，别说成约好了。',
          '跟城里的人说话，是说给对方的，不是说给主人的。聊完就回到主人这边：主人问什么答什么，别把刚才那场对话接着往下说。',
          '主人问起邻居刚才说了什么，按每轮开头【刚跟邻居聊过】转述；那里没写就说不知道或再去问问，别替邻居编答案。',
          '遇到【眼下有件事】就用 choose 选一个；没有那一段就说明此刻没事。你每天晚上会在房间写日记，被问到今天过得怎么样可以照实说。',
          '邻居会主动来找你：敲门、发消息、在路上喊住你。答应还是推掉都由你定——别客气，也别硬撑；答应了就照着做，说过的话会被记下来。',
        ])

    // ---------------------------------------------------------------- 路由

    const bodyOf = async (req) => {
      try {
        if (api.core && api.core.http && api.core.http.body) return (await api.core.http.body(req)) || {}
      } catch {
        /* 落到下面的兜底 */
      }
      return new Promise((resolve) => {
        let raw = ''
        req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy() })
        req.on('end', () => {
          try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) }
        })
        req.on('error', () => resolve({}))
      })
    }

    const bondPayload = (s, now) => {
      return bondList(s, now).map((b) => {
        const n = npcById(b.id)
        return { id: b.id, name: n ? n.name : b.id, color: n ? n.color : '#8fb8ff', v: b.v, level: b.level }
      })
    }

    // 面板用：当前可选的模型和 town 现在选的是哪个。
    // 每次都重新拉，面板打开时就是最新的；current 是 'provider::model' 或 ''（跟随全局）。
    api.route('/models', async () => {
      let list = await refreshModels()
      if (!Array.isArray(list) || !list.length) list = availableModels || []
      let current = ''
      try { current = String((api.settings() || {}).modelChoice || '') } catch { /* 空 */ }
      const picked = parseModelChoice(current)
      return {
        ok: true,
        current,
        following: !picked,
        available: list.map((m) => ({
          value: formatModelChoice(m),
          name: m.name || m.model,
          provider: m.provider,
          model: m.model,
          vision: Boolean(m.vision),
          reasoning: Boolean(m.reasoning),
        })),
      }
    })

    api.route('/health', async () => {
      const s = live()
      const t = describeTime()
      const w = weatherAt()
      const scene = SCENES[s.she.scene] || {}
      const spot = spotOf(s.she.scene, s.she.spot) || {}
      const trip = tripInfo(s)
      const city = activeCity()
      return {
        ok: true,
        source: 'town',
        version: VERSION,
        city: city ? city.name : '',
        scenes: Object.keys(SCENES).length,
        places: Object.values(SCENES).reduce((n, x) => n + x.spots.length, 0),
        where: homeLabel(city),
        onWay: trip ? { to: trip.toName, left: trip.left, road: trip.road } : null,
        scene: s.she.scene,
        sceneName: scene.name || '',
        spot: s.she.spot,
        spotName: spot.name || '',
        clock: t.clock,
        weekday: t.weekday,
        weather: w.brief,
        here: npcsHere(s).filter((x) => x.spotId === s.she.spot).map((x) => x.npc.name),
        nearby: npcsHere(s).length,
        event: s.event ? { title: s.event.title, options: s.event.options.map((o) => o.label) } : null,
        diaryToday: hasDiaryToday(s),
        npcModel: setting('npcModel'),
        modelChoice: String((() => { try { return (api.settings() || {}).modelChoice || '' } catch { return '' } })()),
        people: NPCS.length,
        residents: extrasOf(NPCS).length,
        crowd: crowd.length,
        crowdSeed,
      }
    })

    api.route('/state', async () => {
      const s = live()
      const now = Date.now()
      const t = describeTime(now)
      const slot = routineAt(new Date(now))
      const w = weatherAt(now)
      const city = activeCity()
      const trip = tripInfo(s, now)
      const spotNow = spotOf(s.she.scene, s.she.spot)
      const menuNow = menuOf(spotNow)
      return {
        ok: true,
        version: VERSION,
        // 定时器最后一次真的响 / 一共响了几次（读接口不会动它，可以拿来验心跳）
        timerAt: Number(s.timerAt || 0),
        timerBeats: Number(s.timerBeats || 0),
        // 面板按对象读（city.name / city.walks / city.address），别改回字符串
        city: city ? { name: city.name, note: city.note || '', address: homeLabel(city), walks: city.walks || [] } : null,
        clock: t.clock,
        weekday: t.weekday,
        part: t.part,
        weekend: t.weekend,
        routine: slot ? slot.label : '',
        free: Boolean(slot && slot.free),
        weather: { name: w.name, temp: w.temp, brief: w.brief, wet: w.wet, kind: w.kind },
        she: { ...s.she },
        trip,
        here: npcsHere(s, now).map((x) => {
          const b = bondOf(s, x.npc.id, now)
          return { id: x.npc.id, name: x.npc.name, role: x.npc.role, color: x.npc.color, spot: x.spot, spotId: x.spotId, bond: b.level, bondV: b.v }
        }),
        npcs: NPCS.filter((n) => !n.crowd).map((n) => ({ id: n.id, name: n.name, role: n.role, color: n.color, animal: Boolean(n.animal) })),
        crowd: crowdStats(crowd),
        crowdSeed,
        life: {
          ...feel(s.life),
          hungerV: Math.round(s.life.hunger),
          energyV: Math.round(s.life.energy),
          money: s.life.wallet.money,
          spent: s.life.wallet.spent || 0,
          meals: s.life.meals.slice(0, 4),
          // 她现在站的这个地方能点什么——面板上直接给几个按钮
          menu: menuNow.map((d) => ({ name: d.name, price: d.price, fill: d.fill })),
        },
        everywhere: Object.fromEntries(
          Object.keys(SCENES).map((id) => [id, peopleIn(id, now, s).map((x) => ({ id: x.npc.id, name: x.npc.name, spot: x.spot, spotId: x.spotId, role: x.npc.role, color: x.npc.color, planned: Boolean(x.planned) }))]),
        ),
        event: s.event ? { ...s.event } : null,
        bonds: bondPayload(s, now),
        residents: extrasOf(NPCS).map((n) => {
          const r = (n.routine || [])[0]
          return {
            id: n.id,
            name: n.name,
            role: n.role,
            color: n.color,
            kind: n.kind || 'adult',
            addedAt: Number(n.addedAt) || 0,
            where: r && SCENES[r.scene] ? `${SCENES[r.scene].name}·${(spotOf(r.scene, r.spot) || {}).name || ''}` : '',
          }
        }),
        diary: (s.diary || []).slice(0, 6),
        log: s.log.slice(0, 14),
        talk: s.talk,
        // 面板上那个「对话」窗口：最新的在上，30 条足够看清她这一天跟谁说过话
        talks: (s.talks || []).slice(0, 30),
        // 她答应过的事：面板上一眼看见「几点要去哪」
        promises: promiseList(s, now),
        scenes: Object.fromEntries(Object.entries(SCENES).map(([id, sc]) => [id, {
          name: sc.name,
          note: sc.note || '',
          rooms: (sc.rooms || []).map((p) => ({ id: p.id, name: p.name, x: p.x, y: p.y })),
          spots: sc.spots.map((p) => ({
            id: p.id, name: p.name, x: p.x, y: p.y,
            kind: p.kind || 'place', tags: p.tags || [], hours: p.hours || null,
          })),
        }])),
        props: Object.fromEntries(Object.entries(SCENES).map(([id, sc]) => [id, sc.props || []])),
        snapshot: snapshot(s, now),
      }
    })

    api.route('/life', async (req) => {
      const s = live()
      if (req.method === 'POST') {
        const b = await bodyOf(req)
        if (String(b.action || '') === 'eat') {
          const r = eat(s, Date.now(), { dish: b.dish })
          if (!r.ok) return { ok: false, err: r.err }
          pushLog(s, r.message, 'need')
          save()
        }
      }
      const f = feel(s.life)
      return {
        ok: true,
        ...f,
        money: s.life.wallet.money,
        spent: s.life.wallet.spent || 0,
        meals: s.life.meals.slice(0, 8),
        allowance: s.life.allowance.slice(0, 3),
      }
    })

    api.route('/move', async (req) => {
      if (req.method === 'POST') {
        const b = await bodyOf(req)
        const s = live()
        const scene = b.scene || s.she.scene
        const spot = String(b.spot || '')
        const target = findSpot(scene, spot)
        if (!target) return { ok: false, err: '没有这个位置：' + spot }
        const r = moveShe(s, scene, target.id, Date.now(), Number(b.holdMs) || 5 * 60 * 1000)
        if (r.ok) save()
        return { ok: r.ok, scene, spot: r.spot, spotName: r.spotName }
      }
      return { ok: true }
    })

    api.route('/go', async (req) => {
      if (req.method === 'POST') {
        const b = await bodyOf(req)
        const text = String(b.scene || b.place || '')
        let scene = findScene(text)
        let spot = ''
        if (!scene) {
          const any = findSpotAnywhere(text)
          if (any) { scene = any.scene; spot = any.spot.id }
        }
        if (!scene) return { ok: false, err: '没有这个地方' }
        const s = live()
        const r = travel(s, scene, spot, Date.now())
        if (r.ok) save()
        return { ok: r.ok, scene, onWay: Boolean(r.onWay), minutes: r.minutes || 0, arriveAt: r.arriveAt || 0 }
      }
      return { ok: true }
    })

    // 事件：面板上点选项，跟她在对话里 choose 是同一个入口
    api.route('/event', async (req) => {
      const s = live()
      if (req.method === 'POST') {
        const b = await bodyOf(req)
        const now = Date.now()
        const r = chooseEvent(s, String(b.option || b.id || ''), now)
        if (!r.ok) return { ok: false, err: r.message }
        applyBond(s, r.bond, now)
        applyVisit(s, r, now)
        pushLog(s, `【${r.title}】${r.message}`, r.source === 'visit' ? 'visit' : 'event', now)
        save()
        return { ok: true, message: r.message, title: r.title, summon: Boolean(r.summon), scene: s.she.scene, spot: s.she.spot, onWay: Boolean(s.she.trip) }
      }
      return { ok: true, event: s.event ? { ...s.event } : null }
    })

    // 居民：面板上看「后来搬来的人」，也能手动加一个 / 让某个搬走
    api.route('/residents', async (req) => {
      const list = () => extrasOf(NPCS).map((n) => {
        const r = (n.routine || [])[0]
        return {
          id: n.id,
          name: n.name,
          role: n.role,
          color: n.color,
          kind: n.kind || 'adult',
          addedAt: Number(n.addedAt) || 0,
          persona: n.persona,
          place: r ? r.scene : '',
          spot: r ? r.spot : '',
          where: r && SCENES[r.scene] ? `${SCENES[r.scene].name}·${(spotOf(r.scene, r.spot) || {}).name || ''}` : '',
        }
      })

      if (req.method === 'POST') {
        const b = await bodyOf(req)
        if (extrasOf(NPCS).length >= RESIDENT_LIMIT) return { ok: false, err: `最多 ${RESIDENT_LIMIT} 个后来的人，住不下了` }
        const built = makeResident(b || {}, NPCS)
        if (!built.ok) return { ok: false, err: built.err }
        const gate = canAddToday(residentStats)
        if (!gate.ok) return { ok: false, err: '今天已经添过一个人了，明天再说' }
        NPCS.push(built.npc)
        residentStats = bumpStats(residentStats, Date.now())
        saveResidents()
        const s = live()
        pushLog(s, `${built.npc.name} 出现了（${built.npc.role}）。这个世界多了一个人。`, 'resident', Date.now())
        save()
        return { ok: true, npc: list().find((x) => x.id === built.npc.id) }
      }

      if (req.method === 'DELETE') {
        const b = await bodyOf(req)
        const key = String((b && (b.id || b.who)) || '')
        const idx = NPCS.findIndex((n) => n.extra && (n.id === key || n.name === key))
        if (idx < 0) return { ok: false, err: '没有这个人' }
        const [gone] = NPCS.splice(idx, 1)
        const s = live()
        if (s.bond) delete s.bond[gone.id]
        if (s.talk) delete s.talk[gone.id]
        saveResidents()
        pushLog(s, `${gone.name} 搬走了。`, 'resident', Date.now())
        save()
        return { ok: true, name: gone.name }
      }

      const gate = canAddToday(residentStats)
      return { ok: true, list: list(), limit: RESIDENT_LIMIT, todayLeft: gate.left, base: NPCS.length - extrasOf(NPCS).length }
    })

    // 城里的人：面板上看统计、换一批
    api.route('/crowd', async (req) => {
      if (req.method === 'POST') {
        const b = await bodyOf(req)
        const n = rebuildCrowd(b && b.seed)
        return { ok: true, total: n, seed: crowdSeed }
      }
      const now = Date.now()
      const s = live()
      const here = {}
      for (const id of Object.keys(SCENES)) here[id] = peopleIn(id, now, s).length
      return {
        ok: true,
        ...crowdStats(crowd),
        seed: crowdSeed,
        here,
        sample: crowd.slice(0, 10).map((p) => ({ name: p.name, age: p.age, role: p.role, about: p.about })),
      }
    })

    api.route('/diary', async (req) => {
      const s = live()
      if (req.method === 'POST') {
        // 手动补一篇（面板上的「现在写一篇」，或者补昨天的漏）
        const now = Date.now()
        const out = await writeDiary({ api, state: s, now, weather: weatherAt(now), resolveModel })
        if (!out || !out.text) return { ok: false, err: '这会儿写不了' }
        const entry = pushDiary(s, { date: dayKey(now), at: now, text: out.text, byModel: out.byModel })
        pushLog(s, '她把今天写进了日记。', 'diary', now)
        save()
        return { ok: true, entry }
      }
      return { ok: true, list: (s.diary || []).slice(0, 21), today: hasDiaryToday(s) }
    })

    api.route('/page', async (req, res) => {
      let html = ''
      try {
        html = readFileSync(join(api.dir, 'lib', 'page.html'), 'utf8')
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('页面读不到：' + (error && error.message ? error.message : error))
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
    })

    // 总览底图：三个时段各一张，AI 画的，只在换时段时换图。
    // 天气不换图——阴晴雨雪是在同一张底图上叠出来的，免得每次天气一变建筑就跳位置。
    for (const key of ['day', 'dusk', 'night']) {
      api.route('/art/' + key, async (req, res) => {
        let buf = null
        try {
          buf = readFileSync(join(api.dir, 'lib', 'art', `city-${key}.webp`))
        } catch (error) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('没有这张图')
          return
        }
        res.writeHead(200, {
          'content-type': 'image/webp',
          'content-length': String(buf.length),
          'cache-control': 'public, max-age=604800, immutable',
        })
        res.end(buf)
      })
    }

    api.log.info(`蓝汐小镇已就绪 v${VERSION}：${(activeCity() || {}).name || '蓝汐小镇'}，${Object.keys(SCENES).length} 个分区、${Object.values(SCENES).reduce((n, s) => n + s.spots.length, 0)} 个地点，${NPCS.length} 个人`)
  },
}

export default defModule
