/**
 * 蓝汐小镇用哪个模型。
 *
 * 主人可以在面板里给整个蓝汐小镇指定一个模型：邻居回话、写日记、拜访现编
 * 都走它。没指定（或指定的模型已经不在 DSH 里了）就跟随全局默认，跟以前一样。
 *
 * 为什么单独做一个模块：
 * - town 调模型有三条路（独立会话 runSystemTurn / 一次性 api.ask / 兜底），
 *   三处都要读同一个选择，抽出来免得各写各的、以后改一处漏两处。
 * - 底层 askModel 支持 o.model，但模块层的 api.ask 把 model 丢了；这里
 *   改走 api.core.ask（它会把 opts 原样透传给 askModel）来带上模型。
 * - 会话模型由 hub 的 model hook 决定，这里注册 api.on('model') 只对
 *   town 自己的 system 会话生效，别的情况返回 undefined（=不改）。
 */

const SEP = '::'

/** 把设置里的字符串 'provider::model' 拆成 { provider, model }；坏了就 null */
export function parseModelChoice(raw) {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v || v === 'default' || v === 'auto') return null
  const i = v.indexOf(SEP)
  if (i <= 0 || i === v.length - SEP.length) return null
  const provider = v.slice(0, i).trim()
  const model = v.slice(i + SEP.length).trim()
  if (!provider || !model) return null
  return { provider, model }
}

/** 反过来：{ provider, model } → 'provider::model' */
export function formatModelChoice(sel) {
  if (!sel || !sel.provider || !sel.model) return ''
  return `${sel.provider}${SEP}${sel.model}`
}

/**
 * 这个会话是不是 town 自己的后台会话。
 * runSystemTurn 造的 chatId 形如 system:town-npc:<scope>，title 形如「蓝汐小镇 · xxx」。
 */
export function isTownSystemChat(chat) {
  if (!chat || chat.kind !== 'system') return false
  const id = String(chat.chatId || '')
  const title = String(chat.title || '')
  return id.startsWith('system:town') || id.startsWith('system:ext-town') || title.startsWith('蓝汐小镇')
}

/**
 * 从可用模型列表里确认这个选择还在不在。available 为空数组时不做校验（拿不到列表就信设置）。
 */
export function stillAvailable(sel, available) {
  if (!sel) return false
  if (!Array.isArray(available) || available.length === 0) return true
  return available.some((m) => m && m.provider === sel.provider && m.model === sel.model)
}

/**
 * 造一个 resolve 函数：读 api.settings() 里的 modelChoice，返回当前有效的 {provider, model} 或 null。
 * 每次都现读设置（面板改完不用重载模块）。
 */
export function makeResolver(api, availableRef) {
  return function resolve() {
    let raw = ''
    try {
      const s = api.settings() || {}
      raw = s.modelChoice || ''
    } catch {
      return null
    }
    const sel = parseModelChoice(raw)
    if (!sel) return null
    const available = typeof availableRef === 'function' ? availableRef() : availableRef
    return stillAvailable(sel, available) ? sel : null
  }
}

/**
 * 带模型的一次性提问。优先用 api.core.ask（能透传 model），
 * 没有 core 或出错就退回原来的 api.ask（跟随全局模型）。
 */
export async function askWithModel(api, resolve, opts) {
  const sel = resolve()
  const base = typeof opts === 'string' ? { text: opts } : { ...(opts || {}) }
  if (sel) base.model = sel
  const coreAsk = api && api.core && typeof api.core.ask === 'function'
    ? api.core.ask
    : null
  if (coreAsk) return coreAsk(base)
  // 兜底：老版本宿主没有 core.ask，只能用不带 model 的 api.ask
  const { model: _drop, ...plain } = base
  return api.ask(plain)
}
