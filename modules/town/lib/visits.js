/**
 * 有人找她。
 *
 * 之前的世界只有她在动：她走过去，人正好在，就聊两句；人不在，就算了。
 * 这一版反过来——世界会来找她：门外有人、手机响一声、路上有人喊住她。
 *
 * 三种：
 *   knock  在家时，有人敲门
 *   msg    手机震一下，有人发消息（在哪儿都能收到）
 *   invite 在外面碰上，当面问她要不要一起去做点什么
 *
 * 全部不用模型：每一段都是写好的，选哪个、结果是什么、关系涨落多少，
 * 都是定好的。为什么会这样——因为这些事本身不需要生成，需要的是「具体」。
 * 王阿姨端来的一碗南瓜，比模型现编十句「关心你」都有用。
 *
 * 卡片走的是跟事件卡同一个通道（state.event），面板上的事件条、choose 工具、
 * 日志、日记素材全都直接复用，不用再造一套。
 */

import { placesOf, spotOf } from './scenes.js'
import { NPCS, npcById } from './npcs.js'
import { npcsHere, routineAt } from './world.js'
import { bondOf } from './bond.js'
import { whenOf, clockOf } from './promises.js'
import { hash, dayKey } from './util.js'

/** 每天最多来找几次、卡片多久不理就过期 */
export const DAY_MAX = 4
export const EXPIRE = 12 * 60_000

/**
 * 两次来访之间至少隔这么久。
 *
 * 「每个时段最多一回」只保证总量，不保证间隔：[16,18) 和 [18,21) 是挨着的，
 * 17:58 来一个、18:00 又来一个，看面板就是被人堵在门口连着问。
 */
export const MIN_GAP = 90 * 60_000

/**
 * 一天里她可能被打扰的四段：早饭前、午饭、傍晚、晚上。
 *
 * 为什么不用「每 N 分钟掷一次骰子」：那样骰子一早就会连着中，
 * 四件事全挤在上午，下午到夜里一个人都没有——面板上看就是一潭死水。
 * 而且只按总量封顶的话，中午前就把四次用完了，晚上永远轮不上。
 * 所以这里改成「每个时段最多一回」：总量天然是四，节奏天然是散开的。
 *
 * 窗口之间必须首尾相接，不能留缝：原来傍晚收在 18 点、晚上 19 点才开，
 * 18:00–19:00 整整一小时没人能来——偏巧那是做饭吃饭的点，最该有人喊她。
 * 现在 18 点整直接交给「晚上」，和 world.js 里「18 点起算晚上」对齐。
 */
export const WINDOWS = [[7, 9], [12, 14], [16, 18], [18, 21]]

/** 现在落在第几个时段，不在任何时段返回 -1 */
export function windowOf(now = Date.now()) {
  const h = new Date(now).getHours()
  return WINDOWS.findIndex(([a, b]) => h >= a && h < b)
}

/** 现在该不该有人来找她 */
export function visitGate(state, now = Date.now()) {
  const wi = windowOf(now)
  if (wi < 0) return { ok: false, why: '这个点没人来', win: -1 }
  const st = state.visitStats || {}
  const today = dayKey(now)
  const used = st.day === today && Array.isArray(st.win) ? st.win : []
  if (used.includes(wi)) return { ok: false, why: '这一时段已经有人来过了', win: wi }
  if (used.length >= DAY_MAX) return { ok: false, why: '今天已经来过几次了', win: wi }
  // lastAt 跨天也算数：昨天 23:50 来过，今天 7:30 再来一次是合理的（睡了一夜），
  // 所以这里只在同一天里比，隔天清零。
  if (st.day === today && Number(st.lastAt || 0) && now - Number(st.lastAt) < MIN_GAP) {
    return { ok: false, why: '刚来过没多久', win: wi }
  }
  return { ok: true, why: '', win: wi }
}

/**
 * 一段一段写好的「找她」。
 *
 * who 为空表示谁都能用（按人物类型挑），有 who 就是那个人专属。
 * hunger 是顺带的效果：邻居端来的东西真的能填肚子。
 */
const EPISODES = [
  // ---------------------------------------------------------- 敲门（在家）
  {
    id: 'wang-nangua',
    who: 'wangayi',
    kind: 'knock',
    title: '有人敲门',
    text: '隔着门喊：「小满！我蒸了南瓜，甜得很，给你端一碗过来。」',
    yes: {
      label: '开门',
      result: '王阿姨端着一碗南瓜进来，还热着，上面撒了芝麻。她站在门口说了会儿话才走。',
      bond: 2,
      hunger: -18,
      chat: [
        ['王阿姨', '趁热吃，我放了点冰糖，你上回说爱吃甜的。'],
        ['她', '阿姨你怎么什么都记得。'],
        ['王阿姨', '记性好有什么用，你妈又不在家，我多看两眼。'],
      ],
    },
    no: { label: '装作没听见', result: '你没出声。脚步声在门口停了一会儿，慢慢下楼了。', bond: -1 },
  },
  {
    id: 'zhang-huntun',
    who: 'zhangnainai',
    kind: 'knock',
    title: '有人敲门',
    text: '声音不大：「丫头，在家吗？我刚煮了馄饨，你尝尝咸淡。」',
    yes: {
      label: '开门',
      result: '张奶奶端来一小锅馄饨，皮薄得能看见里头的肉。她说一个人包多了。',
      bond: 2,
      hunger: -22,
      chat: [
        ['张奶奶', '我一个人包多了，你帮我吃几个。'],
        ['她', '奶奶你这馄饨比外头卖的好吃。'],
        ['张奶奶', '那当然。外头的皮是机器压的。'],
      ],
    },
    no: { label: '说已经吃过了', result: '你隔着门说吃过了。她「哦」了一声，脚步慢慢远了。', bond: 0 },
  },
  {
    id: 'li-chess',
    who: 'liyeye',
    kind: 'knock',
    title: '有人敲门',
    text: '在门口：「小满，楼下摆了棋盘，差一个人。下来杀一盘？」',
    yes: {
      label: '下楼',
      result: '李爷爷在树底下摆好了棋盘。你输了两盘，第三盘他自己走错一步，让你赢了。',
      bond: 2,
      chat: [
        ['李爷爷', '来来来，让你一个马。'],
        ['她', '爷爷你不用让我。'],
        ['李爷爷', '谁让谁还不一定呢。'],
      ],
    },
    no: { label: '说还有作业', result: '你说还有作业没写完。李爷爷说「那算了」，棋盘自己收了。', bond: 0 },
  },
  {
    id: 'laozhou-baoguo',
    who: 'laozhou',
    kind: 'knock',
    title: '有人敲门',
    text: '「楼上的，有你的包裹，我顺路捎上来了。」',
    yes: {
      label: '开门',
      result: '老周把一个纸箱子递进来，说是快递放在门房三天了。',
      bond: 1,
      chat: [
        ['老周', '放我那儿三天了，再不拿我怕丢。'],
        ['她', '谢谢周叔，我都忘了。'],
      ],
    },
    no: { label: '让他先放门口', result: '你说放门口就行。老周把箱子靠着墙放好，走了。', bond: 0 },
  },
  {
    id: 'doudou-secret',
    who: 'doudou',
    kind: 'knock',
    title: '有人敲门',
    text: '拍门，很急：「快出来快出来！我们发现了一个秘密基地！」',
    yes: {
      label: '跟着下楼',
      result: '所谓秘密基地是车棚后头一小块空地，堆着几个纸箱。豆豆说这是他们的城堡，让你当守门的。',
      bond: 2,
      chat: [
        ['豆豆', '你是守门的，坏人来了你就喊！'],
        ['她', '那要是坏人比你高呢。'],
        ['豆豆', '那就跑。'],
      ],
    },
    no: { label: '说在忙', result: '你说在忙。豆豆在门口站了一会儿，跑掉了。', bond: -1 },
  },
  {
    id: 'chen-dog',
    who: 'chenshu',
    kind: 'knock',
    title: '有人敲门',
    text: '「不好意思——大黄非要往你家门口走，我拉都拉不住。」',
    yes: {
      label: '摸摸大黄',
      result: '大黄一进门就往你腿上蹭。陈叔叔站在门口笑，说这狗认人。',
      bond: 2,
      chat: [
        ['陈叔叔', '它每天都想往你这层走。'],
        ['她', '大黄，你是不是闻见我昨天吃鸡腿了。'],
      ],
    },
    no: { label: '说等下要出门', result: '你说等下要出门。陈叔叔拽着大黄走了，大黄还回头看了一眼。', bond: 0 },
  },
  {
    id: 'li-tea',
    who: 'liyeye',
    kind: 'knock',
    title: '有人敲门',
    text: '手里拎着个保温杯：「我泡了茶，一个人喝没意思，下来坐坐？」',
    yes: {
      label: '下楼坐一会儿',
      result: '李爷爷在石桌上摆开两个杯子，茶有点涩，他喝得很慢。他说这是他儿子去年带回来的。',
      bond: 2,
      chat: [
        ['李爷爷', '这茶涩，你不一定爱喝。'],
        ['她', '还行，有点香。'],
        ['李爷爷', '你嘴甜。'],
      ],
    },
    no: { label: '说还有作业', result: '你说作业还没动。他说「那你写你的」，自己拎着杯子下楼了。', bond: 0 },
  },
  {
    id: 'zhang-pickle',
    who: 'zhangnainai',
    kind: 'knock',
    title: '有人敲门',
    text: '捧着个玻璃罐：「腌了点萝卜，脆得很。你拿去配粥吃。」',
    yes: {
      label: '接下来',
      result: '罐子是温的——她一路捧着上来。你把它放进冰箱，她说要放冷藏，别放门格里。',
      bond: 2,
      hunger: -10,
      chat: [
        ['张奶奶', '放冷藏，别放门格子上。'],
        ['她', '知道了，奶奶。'],
        ['张奶奶', '你妈以前也爱这么放。'],
      ],
    },
    no: { label: '说家里还有', result: '你说家里还有半罐没吃完。她把罐子往回抱了抱，说那下次。', bond: 0 },
  },
  {
    id: 'wang-ticket',
    who: 'wangayi',
    kind: 'knock',
    title: '有人敲门',
    text: '手里晃着两张票：「社区活动室今晚放电影，我多领了一张，你去不去？」',
    yes: {
      label: '去',
      result: '活动室里摆着塑料椅，投影歪着，字幕有一半在墙外。王阿姨带了一把瓜子，分你一半。',
      bond: 2,
      chat: [
        ['王阿姨', '这机器老是歪的，等下我去调。'],
        ['她', '能看清，不用调了。'],
      ],
    },
    no: { label: '说不太想去', result: '你说不太想去。她说「那我叫老张家的」，把票塞回兜里。', bond: 0 },
  },
  {
    id: 'laozhou-umbrella',
    who: 'laozhou',
    kind: 'knock',
    title: '有人敲门',
    text: '「楼下有你的快递，我看天要下，给你搬上来了。」',
    yes: {
      label: '接下来',
      result: '纸箱子不小，边角被压塌了一点。老周说在三轮车底下垫了块塑料布，没淋着。',
      bond: 2,
      chat: [
        ['老周', '放门房两天了，怕你着急。'],
        ['她', '谢谢周叔，我都忘了。'],
        ['老周', '下次地址写清楚点，别只写楼栋。'],
      ],
    },
    no: { label: '说先放他那儿', result: '你说先放门房吧。他点点头，说「那你记得拿」，下楼去了。', bond: 0 },
  },
  {
    id: 'niuniu-ruler',
    who: 'niuniu',
    kind: 'knock',
    title: '有人敲门',
    text: '小声地：「姐姐，你家有尺子吗？我的找不着了，明天要画图。」',
    yes: {
      label: '找一把给她',
      result: '你在抽屉里翻出一把三角板递给她。她说了声谢谢，跑了两步又回头，说豆豆把她的尺子拿去当船了。',
      bond: 2,
      chat: [
        ['妞妞', '豆豆拿我的尺子去当船了。'],
        ['她', '明天你让他还回来。'],
        ['妞妞', '他不听我的。'],
      ],
    },
    no: { label: '说没有', result: '你说家里没有。她「哦」了一声，转身下楼，脚步声很轻。', bond: -1 },
  },
  {
    id: 'chen-light',
    who: 'chenshu',
    kind: 'knock',
    title: '有人敲门',
    text: '「楼道的灯不亮了，我看看电闸，顺便问一句你家跳没跳。」',
    yes: {
      label: '说没有，跟他去看看',
      result: '电闸在楼梯拐角，陈叔叔举着手机照，把保险推上去，灯闪了两下亮了。他说是老毛病。',
      bond: 2,
      chat: [
        ['陈叔叔', '老楼就这样，一下雨就跳。'],
        ['她', '那晚上回来不就没灯了。'],
        ['陈叔叔', '我明天买个应急的。'],
      ],
    },
    no: { label: '说家里没跳，让他自己看', result: '你说家里没跳。他说「那就不是你家的事」，拎着工具箱上楼去了。', bond: 0 },
  },

  // ---------------------------------------------------------- 手机（在哪儿都能收）
  {
    id: 'wang-msg-dinner',
    who: 'wangayi',
    kind: 'msg',
    title: '手机响了',
    text: '王阿姨：「晚上来阿姨家吃，我烧了排骨。你一个人在家别老吃面。」',
    yes: {
      label: '回「好，我一会儿过去」',
      result: '你去了一趟，阿姨给你装了一盒排骨，还有半盒米饭，非让你端回来。她说一个人吃饭没意思，但也没多留你。',
      bond: 2,
      hunger: -45,
      chat: [
        ['王阿姨', '六点半，别迟到啊。'],
        ['她', '知道了阿姨。'],
      ],
    },
    no: { label: '回「今天有点事」', result: '你回了句有事。王阿姨说「那改天」，后面跟了三个叹号。', bond: 0 },
  },
  {
    id: 'xiaoman-homework',
    who: 'xiaoman',
    kind: 'msg',
    title: '手机响了',
    text: '小满：「数学最后一题你算出来多少？我算是 -3 但感觉不对。」',
    yes: {
      label: '回她解题过程',
      result: '你把草稿拍过去。小满回了一串问号，然后说「哦——我符号弄反了」。',
      bond: 2,
      chat: [
        ['小满', '啊我符号弄反了！！'],
        ['她', '你每次都这样。'],
        ['小满', '下次不会了。'],
      ],
    },
    no: { label: '先不回', result: '你把手机扣在桌上。过了十分钟，她又发来一句「算了我会了」。', bond: 0 },
  },
  {
    id: 'zhang-msg-cat',
    who: 'zhangnainai',
    kind: 'msg',
    title: '手机响了',
    text: '张奶奶（语音转文字，断句有点乱）：「丫头 那只橘猫 今天没来 你路过公园 帮我看一眼」',
    yes: {
      label: '回「我一会儿去看看」',
      result: '你回了好。她立刻又发来一条：「它爱吃的那种鱼干，我放长椅底下了。」',
      bond: 1,
      go: { scene: 'park', spot: 'bench' },
      chat: [
        ['张奶奶', '鱼干在长椅底下，用袋子装的。'],
        ['她', '好，我这就去。'],
      ],
    },
    no: { label: '回「今天可能过不去」', result: '你回了句过不去。她回「没事没事」，字打得很慢。', bond: 0 },
  },
  {
    id: 'liz-msg-market',
    who: 'liyeye',
    kind: 'msg',
    title: '手机响了',
    text: '李爷爷（他只会发语音）：「菜市场今天有野生的鲫鱼，你要不要，我帮你留两条。」',
    yes: {
      label: '回「要！谢谢爷爷」',
      result: '李爷爷回了条 12 秒的语音，大半是风声，最后一句听清了：「那我给你留着。」',
      bond: 2,
      chat: [
        ['李爷爷', '（语音 12 秒，风声很大）留着呢，快来拿。'],
      ],
    },
    no: { label: '回「今天不用了」', result: '你回了不用。他回了个「好」，没有标点。', bond: 0 },
  },
  {
    id: 'chen-msg-dog',
    who: 'chenshu',
    kind: 'msg',
    title: '手机响了',
    text: '陈叔叔：「大黄跑出去了，你回来要是看见一条黄狗，帮我喊一声。」',
    yes: {
      label: '回「我留意着」',
      result: '你回了留意着。过了半小时，他又发来一句「找着了，在菜市场后头跟人讨吃的」，后面跟了个无语的表情。',
      bond: 2,
      chat: [
        ['陈叔叔', '找着了，在菜市场后头。'],
        ['她', '它这是自己去买菜了。'],
        ['陈叔叔', '它比我熟这个小区。'],
      ],
    },
    no: { label: '没回', result: '你没回。一个小时后他发了条朋友圈，照片里大黄趴在地上，配文「跑了一下午」。', bond: 0 },
  },
  {
    id: 'wang-msg-market',
    who: 'wangayi',
    kind: 'msg',
    title: '手机响了',
    text: '王阿姨：「菜市场排骨今天便宜，十九一斤。要不要我帮你带一份？」',
    yes: {
      label: '回「要，谢谢阿姨」',
      result: '你回了要。傍晚她敲了下门，把一袋排骨挂在你门把手上，还附了张纸条写着「先焯水」。',
      bond: 2,
      hunger: -8,
      chat: [
        ['王阿姨', '挂你门把手上了，先焯水。'],
        ['她', '阿姨你太细致了。'],
      ],
    },
    no: { label: '回「不用了」', result: '你回了不用。她说「那我买自己的」，又发了张菜市场的照片，人挤人。', bond: 0 },
  },
  {
    id: 'laozhou-msg-package',
    who: 'laozhou',
    kind: 'msg',
    title: '手机响了',
    text: '老周：「你的快递到门房了，一个大箱子。我给你搬到楼梯口？」',
    yes: {
      label: '回「麻烦周叔了」',
      result: '他真给搬上来了，靠着门放好。你开门的时候他人已经下楼，只在群里发了句「放门口了」。',
      bond: 2,
      chat: [
        ['老周', '放门口了，你回来搬一下。'],
        ['她', '谢谢周叔。'],
      ],
    },
    no: { label: '回「我下班自己拿」', result: '你回了自己拿。他说「行，放门房里头，别淋着」。', bond: 0 },
  },
  {
    id: 'teacher-msg-form',
    who: 'teacher',
    kind: 'msg',
    title: '手机响了',
    text: '王老师：「明天那张表要家长签字，别忘了带。」',
    yes: {
      label: '回「知道了老师」',
      result: '你回了知道了，然后把表从书包里抽出来，摊在桌上看了半天，签名的位置空着。',
      bond: 1,
      chat: [
        ['王老师', '签在右下角，别签错地方。'],
        ['她', '好的。'],
      ],
    },
    no: { label: '先不回', result: '你把手机放下。过了一会儿，群里又发了一遍通知，还 @ 了所有人。', bond: 0 },
  },
  {
    id: 'niuniu-msg-essay',
    who: 'niuniu',
    kind: 'msg',
    title: '手机响了',
    text: '妞妞：「姐姐你作文写得好，能不能帮我看看我这篇？」后面附了一张拍歪的照片。',
    yes: {
      label: '帮你看',
      result: '照片里字写得很大，格子都撑满了。你圈了两处，回她说「少用成语，写你看见的就行」。',
      bond: 2,
      chat: [
        ['妞妞', '可是老师说要多用成语。'],
        ['她', '那就用一个，用对。'],
        ['妞妞', '好吧。'],
      ],
    },
    no: { label: '说今天没空', result: '你回了句今天没空。她回「哦哦」，过了一会儿又发来一句「那我问别人」。', bond: 0 },
  },

  // ---------------------------------------------------------- 在外面被约
  {
    id: 'invite-river',
    kind: 'invite',
    title: '有人喊你',
    text: '走过来问你要不要一起去江堤走走，说这个点太阳快落了，风正好。',
    yes: {
      label: '一起去',
      result: '你们沿着江堤走了一段。风把头发吹到脸上，谁都没怎么说话，但也不觉得尴尬。',
      bond: 2,
      go: { scene: 'river', spot: '' },
      chat: [
        ['（一起走了一段）', '……'],
        ['她', '今天天真好看。'],
        ['（对方）', '嗯。'],
      ],
    },
    no: { label: '说还有事', result: '你说还有事。对方说「那下次」，往江边去了。', bond: 0 },
  },
  {
    id: 'invite-noodle',
    kind: 'invite',
    title: '有人喊你',
    text: '问你要不要一起去吃碗面，说老街那家今天人少。',
    yes: {
      label: '去吃',
      result: '你们在老街面馆坐下，各要了一碗。对方吃得很响，你笑了一下。',
      bond: 2,
      hunger: -55,
      go: { scene: 'street', spot: 'noodle' },
      chat: [
        ['（对方）', '他家的辣油是自己熬的，你试试。'],
        ['她', '确实香。'],
      ],
    },
    no: { label: '说吃过了', result: '你说吃过了。对方自己去了，走的时候还说「那你等我一会儿」。', bond: 0 },
  },
  {
    id: 'invite-nightmarket',
    kind: 'invite',
    not: ['zhangnainai'],
    title: '有人喊你',
    text: '凑过来说夜市开了，问你要不要一起逛逛。',
    yes: {
      label: '去逛逛',
      result: '夜市刚摆开，灯泡一串一串亮着。你们从头走到尾，什么都没买。',
      bond: 2,
      go: { scene: 'street', spot: 'night-market' },
      chat: [
        ['（对方）', '你看那个套圈的，一晚上能套走三个。'],
        ['她', '那是托吧。'],
      ],
    },
    no: { label: '说人太多', result: '你说人太多了。对方说「那确实」，自己走了。', bond: 0 },
  },
  {
    id: 'invite-badminton',
    kind: 'invite',
    // 打球这事儿得找得动的人：老太太老头不会拎着拍子来喊她
    not: ['laozhou', 'zhangnainai', 'liyeye', 'wangayi', 'chenshu', 'teacher'],
    title: '有人喊你',
    text: '拎着球拍问你要不要打两局，说场地空着，再晚就被人占了。',
    yes: {
      label: '去打两局',
      result: '你们打了三局，你输了两局。球老是打到边上，对方跑过去捡，跑得挺开心。',
      bond: 2,
      chat: [
        ['（对方）', '你反手不行啊。'],
        ['她', '我本来就不会。'],
        ['（对方）', '再来，我教你。'],
      ],
    },
    no: { label: '说不会打', result: '你说不会打。对方说「就是玩」，自己拎着拍子走了。', bond: 0 },
  },
  {
    id: 'invite-study',
    kind: 'invite',
    not: ['laozhou', 'zhangnainai', 'liyeye', 'wangayi', 'chenshu', 'doudou'],
    title: '有人喊你',
    text: '问你要不要一起去图书馆坐着，说那儿有空调，比在外面晃强。',
    yes: {
      label: '一起去',
      result: '图书馆里很静，桌上有别人留下的草稿纸。你们各看各的，两个钟头没说几句话。',
      bond: 2,
      go: { scene: 'school', spot: 'library' },
      chat: [
        ['（对方）', '这位置有人吗。'],
        ['她', '没有。'],
        ['（对方）', '那我坐这儿。'],
      ],
    },
    no: { label: '说坐不住', result: '你说坐不住。对方说「那我自己去」，抱着书走了。', bond: 0 },
  },
  {
    id: 'invite-dessert',
    kind: 'invite',
    title: '有人喊你',
    text: '说巷口新开了一家糖水铺，问你要不要去尝一碗。',
    yes: {
      label: '去尝一碗',
      result: '铺子只有四张小桌。你要了绿豆沙，对方要了双皮奶，两个人换着尝了一口。',
      bond: 2,
      hunger: -35,
      chat: [
        ['（对方）', '你这个更甜。'],
        ['她', '那你多喝点。'],
      ],
    },
    no: { label: '说不想吃甜的', result: '你说不想吃甜的。对方说「那可惜了」，自己去了。', bond: 0 },
  },

  // ------------------------------------------------- 约在「等一下」（定时的那种）
  // later 是「过多久之后」（分钟）。{clock} 由 planVisit 算出来填进文案——
  // 写死「六点半」的话，晚上八点触发这条消息就成了「六点半过来」，一眼假。
  // 答应了不立刻走：登记成一条约定，到点她自己过去（见 lib/promises.js）。
  {
    id: 'wang-later-dinner',
    who: 'wangayi',
    kind: 'msg',
    title: '手机响了',
    text: '王阿姨：「阿姨炖了排骨，{clock} 过来吃，就在楼下三嫂那儿，别说不来。」',
    yes: {
      label: '回「好，我过去」',
      result: '你回了好。她说「{clock} 啊，我先把位置占着」，后面跟了个笑脸。',
      bond: 2,
      later: '+150',
      fill: 58,
      dish: '一锅排骨',
      go: { scene: 'home', spot: 'res-kitchen' },
      chat: [
        ['王阿姨', '{clock}，我先把位置占着。'],
        ['她', '知道了，我记着了。'],
      ],
    },
    no: { label: '回「今天有作业」', result: '你回了有作业。她说「那给你留一碗」，语气有点可惜。', bond: 0 },
  },
  {
    id: 'li-later-chess',
    who: 'liyeye',
    kind: 'knock',
    title: '有人敲门',
    text: '「{clock} 我在公园凉亭摆棋，来杀两盘？输了不许哭。」',
    yes: {
      label: '应下来',
      result: '你应了。他说「{clock}，我把棋子先擦一遍」，说着就下楼了。',
      bond: 2,
      later: '+120',
      go: { scene: 'park', spot: 'pavilion' },
      chat: [
        ['李爷爷', '{clock} 啊，别忘。'],
        ['她', '忘不了。'],
        ['李爷爷', '你上次也这么说。'],
      ],
    },
    no: { label: '说不会下', result: '你说不会下。他说「不会才要学」，自己走了。', bond: 0 },
  },
  {
    id: 'xiaoman-later-study',
    who: 'xiaoman',
    kind: 'msg',
    title: '手机响了',
    text: '小满：「{clock} 图书馆，把数学卷子对一遍。你敢迟到我就把你那份答案撕了。」',
    yes: {
      label: '回「记住了」',
      result: '你回了记住了。她发来一个「盯着你」的表情包，又补了一句「带草稿纸」。',
      bond: 2,
      later: '+200',
      go: { scene: 'school', spot: 'library' },
      chat: [
        ['小满', '带草稿纸。'],
        ['她', '知道了知道了。'],
      ],
    },
    no: { label: '回「改天吧」', result: '你回了改天。她发了一串省略号，说「那我自己对」。', bond: 0 },
  },
  {
    id: 'chen-later-dog',
    who: 'chenshu',
    kind: 'msg',
    title: '手机响了',
    text: '陈叔叔：「{clock} 我带大黄去江堤，你来不来？它今天在家憋坏了，一直挠门。」',
    yes: {
      label: '回「来」',
      result: '你回了来。他说「那我牵着它慢点走，你到北段就能看见」。',
      bond: 2,
      later: '+130',
      go: { scene: 'river', spot: 'beach-n' },
      chat: [
        ['陈叔叔', '北段，你到了就看见它了。'],
        ['她', '它认得我吗。'],
        ['陈叔叔', '认得，它记吃的。'],
      ],
    },
    no: { label: '回「今天不去了」', result: '你回了不去。他说「行，那我们爷俩自己遛」，发来一张大黄趴着的照片。', bond: 0 },
  },
  {
    id: 'zhang-later-cat',
    who: 'zhangnainai',
    kind: 'msg',
    title: '手机响了',
    text: '张奶奶：「{clock} 街心公园喂猫，你帮我拎一下猫粮，我手上没劲。」',
    yes: {
      label: '回「我去」',
      result: '你回了去。她连发三条「好好好」，最后一条是「袋子在门房，老周知道」。',
      bond: 2,
      later: '+170',
      go: { scene: 'park', spot: 'res-park' },
      chat: [
        ['张奶奶', '袋子在门房，老周知道。'],
        ['她', '好，我去拿。'],
      ],
    },
    no: { label: '回「今天没空」', result: '你回了没空。她说「没事没事，我慢慢拎」，字打得很慢。', bond: 0 },
  },
]

/** 人物专属的敲门，只有这几个人会来敲 */
const KNOCKERS = ['wangayi', 'zhangnainai', 'liyeye', 'laozhou', 'doudou', 'chenshu', 'niuniu']

/**
 * 同一段子多久之内不再来。
 *
 * 一天最多四回，段子只有二十几段——锁太久会「前三天热闹，之后一个人都没有」。
 * 三天刚好：随时有十几段可挑，又不会昨天说完今天又说一遍。
 */
const LOCK_DAYS = 3

/**
 * 「这一段 + 这个人」来过了没有。
 *
 * 有 who 的段子是那个人的专属台词，锁死在那个人身上；
 * 没 who 的（路上被喊住）谁都能用，所以按人对锁——同一句话换了个人说，
 * 听感完全不同，那不算重复。
 */
function usedKey(ep, npc) {
  return ep.who ? ep.id + '|fixed' : ep.id + '|' + npc.id
}

function usable(state, ep, npc, now) {
  const used = (state.visitStats && state.visitStats.used) || []
  const key = usedKey(ep, npc)
  return !used.some((x) => x.id === key && now - x.at < LOCK_DAYS * 86400_000)
}

/** 在哪儿、几点、上不上课，决定能来哪种 */
function poolsFor(state, now) {
  const s = state.she || {}
  const atHome = s.scene === 'home'
  const hour = new Date(now).getHours()
  const late = hour >= 21 || hour < 7
  // 上课那一段她走不开：能收到消息，但不能被叫出门，也没人会来敲门。
  // 判的是「在不在学校」，不是「自不自由」——刚起床还没洗漱也算在家，
  // 那时候有人来敲门反而是最像真的（王阿姨知道她是学生，一早就要出门）。
  const slot = routineAt(new Date(now))
  const stuck = Boolean(slot && slot.scene === 'school')
  return {
    knock: atHome && !late && !stuck,
    invite: !atHome && !late && !stuck,
    msg: !late,
  }
}

/**
 * 挑一段「找她」，配好选项和后果。没人合适就返回 null。
 */
export function planVisit(state, now = Date.now()) {
  const s = state.she || {}
  const atHome = s.scene === 'home'
  const allow = poolsFor(state, now)
  const seed = hash(dayKey(now) + '|visit|' + Math.floor(now / 60_000))

  let pool = EPISODES.filter((e) => allow[e.kind])
  // 在家的时候，敲门比手机响更像回事，给它双份权重
  if (atHome) pool = pool.concat(pool.filter((e) => e.kind === 'knock'))
  if (!pool.length) return null

  let got = pickCard(state, pool, now, seed)
  // 在外面没碰上人（invite 落空），退一步用「手机响了」——她一个人也照样会被找到
  if (!got && allow.msg) {
    const msgPool = EPISODES.filter((e) => e.kind === 'msg')
    if (msgPool.length) got = pickCard(state, msgPool, now, seed)
  }
  if (!got) return null

  const { ep, npc } = got
  const name = npc.name
  // 约在「等一下」的那几段：现在就把钟点算出来，填进文案。
  // 写死「六点半」不行——晚上八点触发这条消息，就成了「六点半过来」，一眼假。
  const at = ep.yes && ep.yes.later ? whenOf(ep.yes.later, now) : 0
  const clock = at ? clockOf(at) : ''
  const fill = (line) => String(line == null ? '' : line)
    .replace(/\{name\}/g, name)
    .replace(/\{clock\}/g, clock)
  const title = ep.kind === 'invite' ? `${name}喊你` : ep.kind === 'msg' ? '手机响了' : '有人敲门'
  // 敲门和当面喊，前面要带上是说的名字——光听一句「隔着门喊」不知道是谁
  const text = ep.kind === 'msg' ? fill(ep.text) : name + fill(ep.text)

  const withGo = (opt) => {
    // 地点要现验一遍：段子里的「去老街吃面」得确保老街这个分区真的存在，
    // 不能让她凭空迈进去。
    let go = null
    if (opt && opt.go && opt.go.scene && placesOf(opt.go.scene).length) {
      const spots = placesOf(opt.go.scene)
      const want = opt.go.spot && spots.some((p) => p.id === opt.go.spot) ? opt.go.spot : (spots[0] || {}).id || ''
      go = { scene: opt.go.scene, spot: want }
    }
    return {
      label: fill(opt.label),
      result: fill(opt.result),
      bond: Number(opt.bond) || 0,
      hunger: Number(opt.hunger) || 0,
      go,
      // 只有答应那一条带时间：推掉就等于没约
      at: opt.later && at ? at : 0,
      fill: opt.later ? Number(opt.fill) || 0 : 0,
      dish: opt.later ? fill(opt.dish || '') : '',
      place: opt.later && go ? ((spotOf(go.scene, go.spot) || {}).name || '') : '',
      chat: (opt.chat || []).map(([who, said]) => ({
        who: who.includes('对方') || who.includes('一起') ? name : who,
        said: fill(said),
      })),
    }
  }

  return {
    id: 'visit-' + ep.id + '-' + Math.floor(now / 60_000),
    epId: ep.id,
    fixed: Boolean(ep.who),   // 这段台词是不是绑在一个人身上（决定重复怎么判）
    source: 'visit',
    kind: ep.kind,
    npcId: npc.id,
    npcName: name,
    title,
    text,
    scene: s.scene,
    spot: s.spot || '',
    options: [
      { ...withGo(ep.yes), id: 'a' },
      { ...withGo(ep.no), id: 'b' },
    ],
  }
}

/**
 * 从池子里挑一张，跳过「这个人这一段刚来过」的。
 *
 * 为什么不是「先挑段子再挑人」：段子和人是一对，锁也锁在那一对上。
 * 先定段子的话，碰上这个人刚说过，整次就得作废——一天四回，作废两次就没得玩了。
 */
function pickCard(state, list, now, seed) {
  for (let i = 0; i < list.length; i++) {
    const ep = list[(seed + i) % list.length]
    const npc = pickNpc(state, ep, now, seed + i)
    if (!npc) continue
    if (!usable(state, ep, npc, now)) continue
    return { ep, npc }
  }
  return null
}

/** 谁来了。专属的人就是那个人；否则挑眼下在同一片的；再不行让老邻居来敲 */
function pickNpc(state, ep, now, seed) {
  if (ep.who) {
    const fixed = npcById(ep.who)
    if (fixed) return fixed
  }
  const banned = ep.not || []
  const present = npcsHere(state, now).filter((x) => !x.npc.animal && !banned.includes(x.npc.id))
  const cands = present.filter((x) => !x.npc.crowd || bondOf(state, x.npc.id, now).v >= 2)
  if (cands.length) return cands[seed % cands.length].npc

  if (ep.kind === 'knock') {
    const knockers = KNOCKERS.map(npcById).filter(Boolean)
    return knockers.length ? knockers[seed % knockers.length] : null
  }
  return null
}

/** 把卡片放进 state.event，并记一笔「今天已经来过几次」 */
export function startVisit(state, card, now = Date.now()) {
  state.event = {
    id: card.id,
    source: 'visit',
    kind: card.kind,
    npcId: card.npcId,
    npcName: card.npcName,
    at: now,
    expireAt: now + EXPIRE,
    scene: card.scene,
    spot: card.spot,
    title: card.title,
    text: card.text,
    byModel: Boolean(card.byModel),   // 这张是现编的还是本地段子（排查用）
    options: card.options.map((o) => ({
      id: o.id, label: o.label, result: o.result, bond: o.bond, hunger: o.hunger,
      go: o.go, chat: o.chat, at: o.at || 0, fill: o.fill || 0, dish: o.dish || '', place: o.place || '',
    })),
  }
  if (!state.visitStats) state.visitStats = { day: '', n: 0, win: [], used: [], lastAt: 0 }
  const st = state.visitStats
  const key = dayKey(now)
  if (st.day !== key) {
    st.day = key
    st.n = 0
    st.win = []
  }
  if (!Array.isArray(st.win)) st.win = []
  const wi = windowOf(now)
  if (wi >= 0 && !st.win.includes(wi)) st.win.push(wi)
  st.n = Number(st.n || 0) + 1
  st.lastAt = now
  const useKey = card.fixed ? card.epId + '|fixed' : card.epId + '|' + card.npcId
  st.used = [{ id: useKey, at: now }, ...(st.used || [])].slice(0, 60)
  return state.event
}

/** 卡片过期：太久没理，或者她已经走开了 */
export function expireVisit(state, now = Date.now()) {
  const ev = state.event
  if (!ev || ev.source !== 'visit') return ''
  const stale = now - Number(ev.at || 0) > EXPIRE
  if (!stale) return ''
  state.event = null
  return ev.kind === 'knock'
    ? `门外的${ev.npcName}等了一会儿，走了。`
    : ev.kind === 'msg'
      ? `你没回${ev.npcName}那条消息。`
      : `${ev.npcName}没等到你，自己走了。`
}
