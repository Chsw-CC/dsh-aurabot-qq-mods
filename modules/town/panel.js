// 蓝汐小镇面板：开关网格 + 模型 + 内嵌世界图（状态、日记、写日记、刷新都在图里）。
const { useEffect, useState } = React

// 面板只显示真正会产生模型调用的 3 个开关。
// 其余玩法（位置感知、作息、搭话、独立会话、身体、天气、事件、访客、新居民）是小镇的默认能力，
// 不提供关闭入口；模块侧用 LOCKED_ON 强制锁成开启，旧存档里的 false 也不再生效。
const TOGGLES = [
  { key: 'npcModel', label: '邻居用模型回话', hint: '开着邻居会按自己的性格回话（每次一句，小模型调用）；关掉就只用本地台词，零成本' },
  { key: 'visitModel', label: '让他们现编着说', hint: '开着每次来找她都让模型现写一遍台词（一次小调用，约十来秒），同一件事不会第二次说得一模一样；关掉就用本地写好的 30 段' },
  { key: 'diary', label: '每天写日记', hint: '每天 22 点她自己写一段，一天一次模型调用；关掉就不写' },
]

return function Panel({ toast, settings, save }) {
  const [models, setModels] = useState(null)
  const [savingModel, setSavingModel] = useState(false)
  const [toggleDraft, setToggleDraft] = useState(null)
  const [openToggles, setOpenToggles] = useState(false)
  const [openModel, setOpenModel] = useState(false)

  // 两张设置卡默认收起，点标题行右侧的箭头才展开；折叠时只留一行标题。
  const foldCard = (title, open, toggle, body) => h('div', { className: 'ab-card' },
    h('div', { className: 'ab-flex', style: { marginBottom: 0 } },
      h('h3', null, title),
      h('div', { className: 'ab-spacer' }),
      h('button', {
        type: 'button',
        title: open ? '收起' : '展开',
        onClick: toggle,
        style: {
          background: 'transparent', border: '0', cursor: 'pointer',
          color: 'var(--ab-muted, #8b97b0)', fontSize: '12px', padding: '2px 4px',
        },
      }, open ? '▴ 收起' : '▾ 展开')
    ),
    open ? body : null
  )

  const loadModels = async () => {
    try {
      const r = await call('/models')
      if (r && r.ok) setModels(r)
    } catch (e) {
      setModels(null)
    }
  }
  useEffect(() => { loadModels() }, [])

  // 状态、在场、别处、熟悉的人、日记、事件选择都已在 iframe 世界里展示并 10 秒自动刷新；
  // 写日记和手动刷新按钮也在世界图顶部工具栏里，面板外层不再重复放。
  const onModelChange = async (value) => {
    if (!save) {
      if (toast) toast('请在下面的设置里选「蓝汐小镇用的模型」')
      return
    }
    setSavingModel(true)
    try {
      await save({ modelChoice: value || '' })
      if (toast) toast(value ? '蓝汐小镇改用这个模型了' : '蓝汐小镇已跟随全局模型')
      await loadModels()
    } catch (e) {
      if (toast) toast('没存上：' + (e && e.message ? e.message : '未知错误'))
    } finally {
      setSavingModel(false)
    }
  }

  const toggleValue = (key) => {
    if (toggleDraft && Object.prototype.hasOwnProperty.call(toggleDraft, key)) return toggleDraft[key]
    return !settings || settings[key] === undefined ? true : Boolean(settings[key])
  }
  const onToggle = async (key, value) => {
    setToggleDraft((d) => ({ ...(d || {}), [key]: value }))
    if (!save) {
      if (toast) toast('这个面板版本不支持直接保存开关')
      return
    }
    try {
      await save({ [key]: value })
    } catch (e) {
      setToggleDraft((d) => ({ ...(d || {}), [key]: !value }))
      if (toast) toast('没存上：' + (e && e.message ? e.message : '未知错误'))
    }
  }

  return h('div', {
    style: { display: 'flex', flexDirection: 'column', gap: '14px' },
  },
    foldCard('功能开关', openToggles, () => setOpenToggles((v) => !v), [
      h('p', { className: 'ab-desc', key: 'desc' }, '开启对应功能会增加token消耗，建议开启，可让世界运行更加逼真。'),
      h('div', {
        key: 'grid',
        style: {
          display: 'grid',
          gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
          gap: '8px 14px',
        },
      }, ...TOGGLES.map((t) => h('div', {
        key: t.key,
        title: t.hint,
        style: {
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: '8px', minWidth: 0, padding: '5px 0',
          borderBottom: '1px solid rgba(255,255,255,.06)',
        },
      },
        h('div', { style: { minWidth: 0 } },
          h('div', { style: { fontSize: '12px', fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, t.label),
          h('div', { className: 'ab-note ab-muted', style: { fontSize: '10.5px', marginTop: '2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, t.hint)
        ),
        h(ui.Switch, { on: toggleValue(t.key), onChange: (v) => onToggle(t.key, v) })
      )))
    ]),

    foldCard('蓝汐小镇用的模型', openModel, () => setOpenModel((v) => !v), [
      h('div', { key: 'note', className: 'ab-note ab-muted', style: { marginBottom: '8px' } },
        '上面 3 个开关打开时，邻居回话、有人来找她现编台词、写日记都走这个模型。留空「跟随全局」就是跟主人对话同一个模型。换完立即生效，不用重启。'
      ),
      models && models.available && models.available.length
        ? h(ui.Select, {
            key: 'select',
            value: models.current || '',
            width: 320,
            disabled: savingModel,
            onChange: onModelChange,
            options: [
              { value: '', label: '跟随全局（推荐）' },
              ...models.available.map((m) => ({ value: m.value, label: m.name + ' · ' + m.provider })),
            ],
          })
        : h('div', { key: 'loading', className: 'ab-note ab-muted' }, '正在读取可用模型…（列表出来后就能在这里选）'),
      models && models.current && models.available && models.available.length
        && !models.available.some((m) => m.value === models.current)
        ? h('div', { key: 'warn', className: 'ab-note', style: { marginTop: '6px', color: '#e0c48c' } },
            '当前选的模型不在可用列表里了，已自动回落到全局模型。')
        : null
    ]),

    h('iframe', {
      src: '/aurabot/api/ext/town/page',
      style: { width: '100%', height: '72vh', border: '0', borderRadius: '10px', background: '#10141d' },
      title: '蓝汐小镇',
    })
  )
}
