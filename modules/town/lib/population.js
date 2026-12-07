/**
 * 城里的人。
 *
 * 为什么需要这一层：
 * 0.5.0 把城连起来了，82 个地点，但只有 12 个人。抄了大城反而放大了空旷——
 * 一个地点平均 0.15 个人，走进去永远是空的。城市要有密度才像城市。
 *
 * 做法：
 * - 一次性生成一批人（约 200 个），存 api.dataDir()/population.json，之后只做「谁在场」的调度。
 *   生成是纯本地的（姓名库 × 职业 × 性格模板），零 token、秒出、不依赖模型可用性。
 * - 每个人有稳定的名字、年龄、身份、脾气、作息，还有固定的「一周哪几天来」。
 *   所以同一个菜市场，周一和周四站的是不同的人，但都是同几个人里的——世界不会散。
 * - 约四分之一的人有第二段日程（上午菜市场、傍晚公园），她会在不同地方撞见同一张脸。
 *
 * 边界：
 * - 这些人不进「后来搬来的人」那 12 个名额，也不算「新面孔」。他们是常住人口。
 * - 家里不加人：松园的四个房间是她和主人的，规划阶段就排除。
 * - 模型只在 talk_to 时才介入（每人一句），平时完全零成本。
 *
 * 想换一批人：删 population.json 再重载，或者面板上点「换一批人」。
 */

import { SCENES } from './scenes.js'
import { hash } from './util.js'

export const VERSION = 1
export const TARGET = 320

const COLORS = [
  '#c9a0a0', '#a0b8d8', '#cbb894', '#a8c4a8', '#b8a8cc', '#d0b0a0',
  '#96c0c0', '#c8a8b8', '#b0b8a0', '#a8a8c8', '#c4b0c8', '#9cb8a8',
]

const SURNAME = [
  '陈', '李', '王', '张', '刘', '周', '吴', '徐', '孙', '胡',
  '何', '郭', '林', '罗', '高', '马', '梁', '宋', '郑', '谢',
  '韩', '唐', '冯', '于', '董', '萧', '程', '曹', '袁', '邓',
  '许', '傅', '沈', '曾', '彭', '吕', '苏', '卢', '蒋', '蔡',
]

const GIVEN_F = [
  '桂英', '秀兰', '玉梅', '春花', '小琴', '丽娟', '美华', '凤霞', '淑珍', '亚芬',
  '慧敏', '文静', '小燕', '冬梅', '月娥', '巧云', '红梅', '翠兰', '金花', '海燕',
  '静怡', '思雨', '佳琪', '欣然', '若男', '招娣', '带弟', '秀珍', '兰英', '菊英',
]

const GIVEN_M = [
  '建国', '志强', '永平', '立新', '建华', '国庆', '小军', '文斌', '德胜', '长根',
  '守义', '树林', '水生', '广发', '有福', '金宝', '大勇', '卫东', '跃进', '红兵',
  '子豪', '浩然', '宇航', '嘉伟', '俊杰', '天佑', '家明', '志远', '铭轩', '子涵',
]

const GIVEN_KID = [
  '豆豆', '乐乐', '圆圆', '阳阳', '小雨', '阿宝', '果果', '多多', '安安', '糖糖',
  '宝宝', '小虎', '苗苗', '星星', '年年', '皮皮',
]

const FACTORY = [
  '纺织厂', '机械厂', '供销社', '粮站', '印刷厂', '运输队', '第三小学', '卫生院',
  '邮局', '电厂', '罐头厂', '五金厂', '陶瓷厂', '自来水厂',
]

const SPEECH = [
  '说话慢，一句一句往外挤',
  '嗓门大，隔半条街都听得见',
  '话不多，问一句答一句',
  '爱笑，先笑再说话',
  '带本地口音，句子短',
  '说话爱绕，先说别的再说到正题',
  '客气，句尾爱带「啊」「哦」',
  '说话直，不拐弯',
  '一边忙一边答，句子都是半截',
  '爱反问，你问一句他问回来一句',
]

/** 按地点性质决定「这儿的人是干什么的」 */
const TRADE = [
  { k: ['游乐园', '游乐场', '木马', '摩天轮', '过山车', '碰碰车', '套圈', '售票'], roles: ['售票的', '检票的', '看机器的', '看摊的', '陪孩子来的'] },
  { k: ['买菜', '菜市场', '早市', '食材'], roles: ['卖菜的', '卖豆腐的', '卖活鱼的', '收摊的', '挑菜的'] },
  { k: ['吃饭', '面', '米粉', '包子', '麻辣烫', '火锅', '烧烤', '快餐', '小吃', '食堂', '炒菜', '卤'], roles: ['老板', '厨子', '老板娘', '端盘子的', '下面条的'] },
  { k: ['超市', '小卖部', '便利店', '买东西', '零食', '喝的'], roles: ['老板', '收银的', '理货的', '看店的'] },
  { k: ['药', '看病'], roles: ['药师', '坐堂大夫', '抓药的'] },
  { k: ['修车', '补胎', '自行车', '车锁'], roles: ['修车的', '看摊的'] },
  { k: ['健身', '撸铁', '器械', '跑步机'], roles: ['教练', '前台', '练腿的'] },
  { k: ['咖啡', '看书'], roles: ['咖啡师', '老板', '常来的'] },
  { k: ['电影'], roles: ['检票的', '放映员', '卖爆米花的'] },
  { k: ['书', '旧书', '淘书'], roles: ['摊主', '看摊的', '翻书的'] },
  { k: ['打牌', '下棋', '麻将'], roles: ['老板', '常来的', '看牌的'] },
  { k: ['宠物', '兽医', '猫', '领养'], roles: ['兽医', '店员', '来撸猫的'] },
  { k: ['衣服', '汉服', '试穿', '租衣服'], roles: ['店员', '老板娘', '导购'] },
  { k: ['家具', '家电', '沙发'], roles: ['导购', '送货的'] },
  { k: ['驾校', '学车', '教练'], roles: ['教练', '学员'] },
  { k: ['工地', '在建', '围挡'], roles: ['工头', '工人', '看门的'] },
  { k: ['旅馆', '住宿'], roles: ['前台', '打扫的'] },
  { k: ['存钱', '取钱', '办事'], roles: ['柜员', '办业务的'] },
  { k: ['花', '买花', '鲜花'], roles: ['店主', '包花的'] },
  { k: ['彩票', '刮刮乐'], roles: ['老板', '刮彩票的'] },
  { k: ['洗澡', '泡澡', '搓背'], roles: ['搓背的', '烧锅炉的', '常来的'] },
  { k: ['废品', '回收', '纸箱'], roles: ['收废品的'] },
  { k: ['钓鱼', '鱼饵', '渔具'], roles: ['店主', '钓鱼的'] },
  { k: ['登山', '步道', '山顶', '观景'], roles: ['爬山的', '歇脚的'] },
  { k: ['庙', '上香', '求签', '石碑'], roles: ['看庙的', '上香的', '看碑的'] },
]

/** 没人守着的露天地方：下雨下雪就不去了 */
const OPEN_AIR = new Set(['park', 'river', 'mountain', 'amusement'])

const LINES = {
  elder: [
    '（慢慢点了点头）',
    '人老了，腿脚不利索。',
    '这天儿，说变就变。',
    '你吃了吗？',
    '现在的年轻人啊。',
  ],
  adult: [
    '哎，你好。',
    '（手上还忙着，抬眼看了你一下）',
    '这天儿真够呛。',
    '忙着呢，回头说。',
    '你也是这片的？',
  ],
  student: [
    '（抱着书）嗯……你好。',
    '下节课什么来着？',
    '（笑了一下，没说话）',
    '作业写完了吗你就出来。',
  ],
  kid: [
    '你是谁呀？',
    '（跑开了）',
    '我知道一个秘密，不告诉你。',
    '（蹲在地上看蚂蚁）',
  ],
}

/**
 * 每个地点的目标人数 = 她要「走进去有人」的地方要做厚。
 *
 * 口径：这是人数，不是同时在场人数。一个人一天只在营业时段里待两三个钟头，
 * 所以 10 个人大概撑起同时 3 个人。热门地点给 10-14，冷门给 1-2，剩下归零——
 * 真实的城也不是每个门脸后面都有人。
 */
const HEAT = {
  // 吃的地方：最挤
  'res-market': 13, 'lushui-market': 9, noodle: 11, 'night-market': 12, flea: 7,
  'snack-street': 0, 'rongxia-rice': 7, 'zaochun-buns': 5, 'res-kitchen': 6,
  canteen: 8, 'hongtang-mlt': 5, 'milk-tea': 8, 'beipo-buns': 4, 'fengling-rice': 4,
  tonglu: 5, seafood: 5, burger: 4, bbq: 6,
  // 买东西
  'res-mart': 9, 'tide-mart': 5, 'campus-mart': 6, 'poqian-shop': 4,
  pharmacy: 4, 'xingan-pharmacy': 2, 'beishan-pharmacy': 2, lottery: 4,
  'nanzhi-flowers': 2, clothes: 3, 'books-old': 3, 'bike-shop': 2, 'tiema-bike': 2,
  'wankou-vet': 2, 'nuanzhao-shelter': 3, 'maohaizi-sea': 2, tackle: 3,
  'podong-home': 2, 'meiwu-hanfu': 2,
  // 待着的地方
  lawn: 10, bench: 9, lake: 7, plaza: 8, pavilion: 5, garden: 5, slide: 4,
  'res-park': 7, 'coral-garden': 3, 'yuji-garden': 4,
  library: 7, 'ginkgo-avenue': 6, 'east-field': 6, playground: 6,
  'cafe-corner': 6, cinema: 4, 'fulai-cards': 5, 'stock-exchange': 3,
  'area-pine': 7, 'area-bay': 4, 'area-ginkgo': 4, 'area-maple': 4,
  bathhouse: 5, 'shili-res': 3, 'shili-campus': 3, 'shili-sea': 2,
  // 江和山：散得开，人不会扎堆
  'beach-n': 6, 'beach-s': 5, 'lw-gate': 5, 'lw-temple': 4, 'lw-peak': 2,
  'lw-valley': 1, 'lw-corridor': 1, 'beipo-garden': 3, lighthouse: 2,
  'wenxi-hotel': 2, recycle: 2,
  // 学校：只有上午有人，给太多是浪费
  classroom: 6, corridor: 4, 'campus-mart': 6,
  'newtown-site': 4, 'wentu-driving': 2,
  // 游乐园：开门就热闹，湖边看台和长椅冷清一点
  'park-gate': 10, carousel: 9, ferris: 8, coaster: 8, bumper: 8,
  candy: 6, ringtoss: 7, fountain: 5, 'rest-bench': 4, 'lake-deck': 3,
}

/** 种子随机：同一个 seed 永远得到同一批人（换一批就换 seed） */
function rng(seed) {
  let s = hash(String(seed)) % 2147483647
  if (s <= 0) s += 2147483646
  return () => {
    s = (s * 16807) % 2147483647
    return (s - 1) / 2147483646
  }
}

function pick(list, r) {
  return list[Math.floor(r() * list.length) % list.length]
}

function pad(n) {
  return String(n).padStart(2, '0')
}

/** '06:00' → 6；'02:00' 配 from 17 时当成 26（跨夜） */
function hourOf(text, base) {
  const m = String(text || '').match(/^(\d{1,2})(?::(\d{2}))?$/)
  if (!m) return null
  let h = Number(m[1]) + Number(m[2] || 0) / 60
  if (base !== undefined && h < base && base - h > 12) h += 24
  return h
}

/**
 * 把营业时间拆成不跨夜的段：['17:00','02:00'] → [{from:17,to:24},{from:0,to:2}]
 * placeOf 只比较 0-24，不拆的话凌晨那段永远匹配不上。
 */
function openSegs(spot) {
  const h = spot && spot.hours
  if (!Array.isArray(h) || h.length !== 2) return null
  const a = hourOf(h[0])
  const b = hourOf(h[1], a)
  if (a === null || b === null) return null
  if (b <= a) return null
  if (b <= 24) return [{ from: a, to: b }]
  return [{ from: a, to: 24 }, { from: 0, to: b - 24 }]
}

/** 一个地点上的人是干什么的 */
function rolesFor(spot) {
  const text = `${spot.name} ${(spot.tags || []).join(' ')}`
  for (const t of TRADE) {
    if (t.k.some((k) => text.includes(k))) return t.roles
  }
  if (spot.kind === 'area') return ['楼下坐着的', '等人的', '刚回来的']
  return []
}

/** 规划：哪些地点该有多少人 */
export function planSpots(city, only = null) {
  const out = []
  for (const [sceneId, scene] of Object.entries(SCENES)) {
    // only 用来给后来新增的分区补人：只规划这批分区，不动已经生成的其他人。
    if (only && !only.has(sceneId)) continue
    for (const spot of scene.spots || []) {
      if (!spot || !spot.id) continue
      // 家里那四个房间（卧室/客厅/厨房/阳台）是她和主人的，不放人。
      // 松园这一片的其他地方（菜市场、便利店、奶茶店）是城里，正常有人。
      if (spot.kind === 'room' || spot.private) continue
      out.push({
        scene: sceneId,
        spot: spot.id,
        name: spot.name,
        tags: spot.tags || [],
        hours: spot.hours || null,
        kind: spot.kind || 'place',
        target: Math.max(0, Number(HEAT[spot.id]) || 2),
        segs: openSegs(spot),
        roles: rolesFor(spot),
        open: OPEN_AIR.has(sceneId),
      })
    }
  }
  return out
}

/** 挑一个年龄和身份 */
function personOf(plan, slot, r) {
  const hasShop = Boolean(plan.hours)
  const isWorker = hasShop && plan.roles.length > 0 && slot < 2
  const roll = r()

  if (isWorker) {
    const age = 22 + Math.floor(r() * 34)
    return { kind: 'adult', age, role: pick(plan.roles, r), worker: true, gender: r() < 0.5 ? 'f' : 'm' }
  }
  if (plan.scene === 'school' && roll < 0.45) {
    return { kind: 'student', age: 12 + Math.floor(r() * 7), role: pick(['育才中学的学生', '学院的学生', '来上自习的'], r), worker: false, gender: r() < 0.5 ? 'f' : 'm' }
  }
  if (roll < 0.26) {
    return { kind: 'elder', age: 60 + Math.floor(r() * 20), role: pick([`${plan.name}的常客`, '住附近的老人', '退休在家的'], r), worker: false, gender: r() < 0.55 ? 'f' : 'm' }
  }
  if (roll < 0.42) {
    return { kind: 'kid', age: 5 + Math.floor(r() * 7), role: pick(['住附近的小孩', '跟着大人来的', '放学在玩的'], r), worker: false, gender: r() < 0.5 ? 'f' : 'm' }
  }
  return {
    kind: 'adult',
    age: 22 + Math.floor(r() * 36),
    role: pick([`来${plan.name}的`, '下班路过的', '在附近上班的', '住这一片的'], r),
    worker: false,
    gender: r() < 0.52 ? 'f' : 'm',
  }
}

/** 人设。三段：身份 + 脾气 + 日子过得怎么样。 */
function aboutOf(plan, person, r) {
  const fact = pick(FACTORY, r)
  if (person.worker) {
    return pick([
      `在${plan.name}做了${3 + Math.floor(r() * 14)}年，手上有茧，算账快。对熟客抹零，对生人不多话。`,
      `${plan.name}是自家的，早上${4 + Math.floor(r() * 3)}点就起来备货，一天站到晚，腰不好。`,
      `替人看${plan.name}，一个月${2000 + Math.floor(r() * 15) * 100}块，管一顿饭。人老实，不会推销。`,
      `在${plan.name}帮忙，嘴甜，见谁都叫得上，就是记不住账。`,
    ], r)
  }
  if (person.kind === 'elder') {
    return pick([
      `退休前在${fact}上班，一个人住，每天这个点来${plan.name}转一圈。`,
      `老伴走了几年，孩子在外地，白天没事就到${plan.name}坐着，见着熟人能聊一下午。`,
      `在${fact}干了一辈子，退休金不高，日子过得仔细，买菜要挑半天。`,
      `腿脚还行，就是耳朵背，说话得大声点。爱管闲事，也爱帮人。`,
    ], r)
  }
  if (person.kind === 'kid') {
    return pick([
      `住附近，放学就往${plan.name}跑，坐不住，问什么都答，答得离谱。`,
      `跟着奶奶过，皮实，摔了不哭，就是不肯回家吃饭。`,
      `在附近上小学，书包比人还大，见了生人先躲，躲一会儿又凑过来。`,
    ], r)
  }
  if (person.kind === 'student') {
    return pick([
      `育才中学的，成绩中不溜，爱看闲书，说话有点冲但没坏心。`,
      `学院的学生，家在下面县里，一个月回一次，平时在${plan.name}消磨时间。`,
      `高三，压力大，来${plan.name}是为了躲教室里那股味儿。`,
    ], r)
  }
  return pick([
    `在附近上班，${plan.name}是顺路，来去都急，说话短。`,
    `刚搬来这片不久，路还不熟，见人就问。`,
    `打零工，活儿不固定，闲的时候就来${plan.name}待着。`,
    `本地人，从小在这片长大，${plan.name}有什么变化他都知道。`,
  ], r)
}

/**
 * 日程：在营业时间内取一段。
 * 店主守在开门到关门；客人取一个 2-4 小时的窗口。
 */
function scheduleOf(plan, person, r) {
  let segs = plan.segs || [{ from: 8, to: 21 }]
  // 学校只在她上学那段有人：8 点前、12 点后校园是空的。
  // 先钳再抽——反过来的话，抽到下午那一次钳完不足半小时，这个名额就静默蒸发了。
  if (plan.scene === 'school') {
    segs = segs
      .map((s) => ({ from: Math.max(7.5, s.from), to: Math.min(12.5, s.to) }))
      .filter((s) => s.to - s.from >= 0.5)
    if (!segs.length) return null
  }
  const seg = segs[0]
  const span = Math.max(0.5, seg.to - seg.from)

  let from
  let to
  if (person.worker) {
    from = Math.min(seg.to - 0.5, seg.from + 0.3)
    to = Math.max(from + 0.5, seg.to - 0.3)
  } else {
    const len = Math.min(span, 2 + r() * 2.5)
    const latest = Math.max(seg.from, seg.to - len)
    from = seg.from + r() * Math.max(0, latest - seg.from)
    to = from + len
  }
  from = Math.round(from * 4) / 4
  to = Math.round(to * 4) / 4
  if (to - from < 0.5) to = from + 1

  return { scene: plan.scene, spot: plan.spot, from, to }
}

/** 一周来哪几天。店主天天来，客人两三天来一次。 */
function daysOf(person, r) {
  if (person.worker) return ''
  if (r() < 0.7) return ''
  const pool = [0, 1, 2, 3, 4, 5, 6]
  const n = 3 + Math.floor(r() * 3) // 3-5 天
  const picked = []
  for (let i = 0; i < n; i++) {
    const idx = Math.floor(r() * pool.length)
    picked.push(pool.splice(idx, 1)[0])
  }
  return picked.sort().join('')
}

function nameOf(r, gender, kind, used) {
  for (let i = 0; i < 60; i++) {
    const sur = pick(SURNAME, r)
    let given
    if (kind === 'kid') given = pick(GIVEN_KID, r)
    else if (gender === 'f') given = pick(GIVEN_F, r)
    else given = pick(GIVEN_M, r)
    const name = sur + given
    if (!used.has(name)) {
      used.add(name)
      return name
    }
  }
  // 名字库撞满了就加个字，保证唯一
  let n = 0
  while (used.has('小' + n)) n++
  used.add('小' + n)
  return '小' + n
}

function linesOf(plan, person, r) {
  const base = (LINES[person.kind] || LINES.adult).slice()
  const own = []
  if (person.worker) own.push(`（在${plan.name}忙着，抬了下头）`)
  else own.push(`（在${plan.name}待着）`)
  if (person.kind === 'elder') own.push(`这${plan.name}啊，我来了十几年了。`)
  if (plan.open) own.push('今天风不大，还行。')
  const out = []
  for (let i = 0; i < 3; i++) {
    out.push(i === 0 ? pick(own, r) : pick(base, r))
  }
  return out
}

/**
 * 生成一批人。
 * @param city  当前城市（可以不用，地点从 SCENES 里读）
 * @param opts  { seed, target, reserved: [已存在的名字] }
 */
export function build(city, opts = {}) {
  const seed = opts.seed || 'hedong-1'
  const target = Math.max(20, Number(opts.target) || TARGET)
  const plans = planSpots(city, opts.only).filter((p) => p.target > 0)
  const r = rng(seed)
  const used = new Set(opts.reserved || [])
  const usedIds = new Set()

  // 按热度把名额摊到地点上，超出 target 就按比例削
  const total = plans.reduce((n, p) => n + p.target, 0)
  const scale = total > target ? target / total : 1

  const people = []
  for (const plan of plans) {
    const want = Math.max(1, Math.round(plan.target * scale))
    for (let i = 0; i < want; i++) {
      const person = personOf(plan, i, r)
      const first = scheduleOf(plan, person, r)
      if (!first) continue
      const name = nameOf(r, person.gender, person.kind, used)
      // id 撞了就加后缀。纯哈希碰撞概率不高但不为零，撞上会让 attach 悄悄少一个人，
      // 而且两个人的熟络度共用一个 key——不报错，只是数字对不上。
      let id = 'c' + (hash(name + plan.spot) % 1679616).toString(36)
      if (usedIds.has(id)) {
        let k = 2
        while (usedIds.has(`${id}-${k}`)) k++
        id = `${id}-${k}`
      }
      usedIds.add(id)
      const schedule = [first]

      // 四分之一的人有第二段：换个地方，让她在别处也能撞见同一张脸。
      // 学校不排第二段——那儿的设定是「只上半天」，下午该空。
      if (!person.worker && plan.scene !== 'school' && r() < 0.26) {
        // 第二段同样不许落到家里的房间——那是她和主人的地方
        const others = (SCENES[plan.scene] || { spots: [] }).spots.filter(
          (s) => s.id !== plan.spot && !s.private && s.kind !== 'room',
        )
        if (others.length) {
          const second = pick(others, r)
          const segs = openSegs(second) || [{ from: 15, to: 20 }]
          const s0 = segs[0]
          const len = Math.min(2.5, Math.max(1, s0.to - s0.from))
          const from = Math.round((s0.from + r() * Math.max(0, s0.to - s0.from - len)) * 4) / 4
          schedule.push({ scene: plan.scene, spot: second.id, from, to: Math.round((from + len) * 4) / 4 })
        }
      }

      const days = daysOf(person, r)
      for (const seg of schedule) if (days) seg.days = days

      people.push({
        id,
        name,
        age: person.age,
        kind: person.kind,
        gender: person.gender,
        role: person.role,
        about: aboutOf(plan, person, r),
        speech: pick(SPEECH, r),
        color: COLORS[Math.abs(hash(id)) % COLORS.length],
        worker: Boolean(person.worker),
        lines: linesOf(plan, person, r),
        schedule,
      })
    }
  }
  return people
}

/** 存盘结构 → 运行时 NPC（world.js / talk.js / bond.js 都按这个形状读） */
export function toNpc(p) {
  const schedule = Array.isArray(p.schedule) ? p.schedule : []
  const outdoorScenes = [...new Set(schedule.map((s) => s.scene))].filter((s) => OPEN_AIR.has(s))
  return {
    id: p.id,
    name: p.name,
    role: p.role,
    color: p.color,
    kind: p.kind || 'adult',
    tone: p.speech || '',
    persona: `你叫${p.name}，${p.age || 30} 岁，${p.role}。${p.about}${p.speech ? p.speech + '。' : ''}`,
    likes: '',
    crowd: true,
    lines: Array.isArray(p.lines) && p.lines.length ? p.lines : (LINES[p.kind] || LINES.adult).slice(),
    routine: schedule.map((s) => ({
      from: Number(s.from) || 0,
      to: Number(s.to) || 24,
      scene: s.scene,
      spot: s.spot,
      days: s.days || '',
    })),
    awayInRain: outdoorScenes,
  }
}

/**
 * 塞进 NPCS。幂等：同一个 id 已经在里面就跳过（热重载会重复调）。
 * 返回接进去的人数。
 */
export function attach(list, NPCS) {
  let n = 0
  for (const p of list || []) {
    if (!p || !p.id || !p.name) continue
    if (NPCS.some((x) => x.id === p.id)) continue
    NPCS.push(toNpc(p))
    n++
  }
  return n
}

/** 统计（给 /state 和面板用） */
export function stats(list) {
  // 存档是明文 JSON，手工改坏、写一半断电都可能留下残缺项。
  // 这里把不成立的行滤掉，宁可少统计一个人，也不让 /state 整个 500。
  const all = (Array.isArray(list) ? list : []).filter((p) => p && typeof p === 'object' && p.id && p.name)
  const byScene = {}
  for (const p of all) {
    for (const s of p.schedule || []) byScene[s.scene] = (byScene[s.scene] || 0) + 1
  }
  return {
    total: all.length,
    workers: all.filter((p) => p.worker).length,
    kinds: all.reduce((m, p) => ((m[p.kind] = (m[p.kind] || 0) + 1), m), {}),
    byScene,
    ageMin: all.length ? Math.min(...all.map((p) => Number(p.age) || 0)) : 0,
    ageMax: all.length ? Math.max(...all.map((p) => Number(p.age) || 0)) : 0,
  }
}
