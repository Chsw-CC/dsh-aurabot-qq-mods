// 记忆总库面板：记忆库(查/筛/改) + 收件箱 + 消化记录 + 自动盖章 + 对账 + 双向写回 + 实时大脑。
// 契约同其他模块：整份源码给面板执行（React/h/ui/call 四个入参），最后 return 一个组件函数。
// call('/path') 走 /ext/memory-grade/<path>，和 index.mjs 里 api.route 注册的对上。

return function MemoryGradePanel({ toast }) {
  const [inbox, setInbox] = React.useState(null)
  const [stats, setStats] = React.useState(null)
  const [wrap, setWrap] = React.useState(null)
  const [busy, setBusy] = React.useState('')
  // 2026-11-24 加的：记忆浏览/编辑
  const [mem, setMem] = React.useState({ items: [], total: 0, offset: 0 })
  const [memBusy, setMemBusy] = React.useState(false)
  const [q, setQ] = React.useState('')
  const [cls, setCls] = React.useState('')
  const [src, setSrc] = React.useState('')
  const [openId, setOpenId] = React.useState('')
  const [editText, setEditText] = React.useState('')
  const [editTags, setEditTags] = React.useState('')
  const [editCls, setEditCls] = React.useState('')
  // 2026-11-29 加：对标插件总库的对账删除
  const [recon, setRecon] = React.useState(null)
  const [reconBusy, setReconBusy] = React.useState('')
  // 2026-11-30 加：反向写回插件库
  const [rev, setRev] = React.useState(null)
  const [revBusy, setRevBusy] = React.useState('')
  // 2026-12-05 加：记忆体检（只读自查）+ 一键重盖
  const [check, setCheck] = React.useState(null)
  const [checkBusy, setCheckBusy] = React.useState(false)
  const [recheck, setRecheck] = React.useState(null)
  const [recheckBusy, setRecheckBusy] = React.useState(false)

  const load = () => {
    call('/inbox/stats').then(setStats).catch(() => setStats(null))
    call('/wrap/status').then(setWrap).catch(() => setWrap(null))
  }
  React.useEffect(() => {
    load()
    const t = setInterval(load, 30000)
    return () => clearInterval(t)
  }, [])

  const PAGE = 20
  const loadMem = async (offset = 0) => {
    setMemBusy(true)
    try {
      const p = []
      p.push('limit=' + PAGE)
      p.push('offset=' + offset)
      if (q.trim()) p.push('q=' + encodeURIComponent(q.trim()))
      if (cls) p.push('cls=' + cls)
      if (src) p.push('source=' + encodeURIComponent(src))
      const r = await call('/mem/list?' + p.join('&'))
      if (r.ok) setMem({ items: r.items || [], total: r.total || 0, offset })
      else toast(r.message || '读不了记忆', 'err')
    } catch (e) {
      toast(e.message, 'err')
    }
    setMemBusy(false)
  }

  const openItem = async (id) => {
    if (openId === id) {
      setOpenId('')
      return
    }
    try {
      const r = await call('/mem/get?id=' + encodeURIComponent(id))
      if (!r.ok) {
        toast(r.message || '读不出来', 'err')
        return
      }
      const it = r.item || {}
      setOpenId(id)
      setEditText(String(it.text || ''))
      setEditTags((it.tags || []).join(','))
      setEditCls(String(it.cls || ''))
    } catch (e) {
      toast(e.message, 'err')
    }
  }

  const saveItem = async () => {
    if (!openId) return
    setMemBusy(true)
    try {
      const body = { id: openId, text: editText, cls: editCls }
      const tags = editTags
        .split(/[,，\s]+/)
        .map((x) => x.trim())
        .filter(Boolean)
      if (tags.length) body.tags = tags
      const r = await call('/mem/update', { method: 'POST', body })
      if (r.ok) {
        toast('改好了' + (r.synced ? '，已同步' : ''), 'ok')
        setOpenId('')
        loadMem(mem.offset)
      } else toast(r.message || '没改成', 'err')
    } catch (e) {
      toast(e.message, 'err')
    }
    setMemBusy(false)
  }

  const fmt = (ts) =>
    ts ? new Date(ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''

  // 可折叠卡片：默认收起，展开状态记在 localStorage，刷新后还在。
  // 用原生 details/summary，跟 1.3.0 面板自带的折叠一致，不引新组件。
  const FOLD_KEY = 'mg-fold-state'
  const readFold = () => {
    try { return JSON.parse(localStorage.getItem(FOLD_KEY) || '{}') || {} } catch (e) { return {} }
  }
  const FoldCard = ({ id, title, desc, children }) => {
    // 非受控：展开状态交给原生 details 管，只在挂载时给一次初始值，
    // onToggle 时把状态写进 localStorage。避免受控 open 与原生展开打架反复横跳。
    const ref = React.useRef(null)
    React.useEffect(() => {
      if (ref.current) ref.current.open = !!readFold()[id]
    }, [])
    const onToggle = (e) => {
      const all = readFold()
      all[id] = e.target.open
      try { localStorage.setItem(FOLD_KEY, JSON.stringify(all)) } catch (err) {}
    }
    return h('details', {
      ref: ref,
      onToggle: onToggle,
      style: { border: '1px solid var(--ab-border, #e3e8ec)', borderRadius: 8, marginBottom: 10 },
    },
      h('summary', {
        style: { cursor: 'pointer', padding: '10px 12px', fontWeight: 600, listStyle: 'none', display: 'flex', alignItems: 'center', gap: 6 },
      },
        h('span', { style: { color: 'var(--ab-muted, #888)', fontSize: 12 } }, '▸'),
        h('span', null, title),
        desc ? h('span', { className: 'ab-muted ab-small', style: { fontWeight: 400, marginLeft: 6 } }, '— ' + desc) : null),
      h('div', { style: { padding: '0 12px 12px' } }, children)
    )
  }

  const dryRun = async () => {
    setBusy('dry')
    try {
      const r = await call('/inbox/absorb?dry=1')
      if (r.ok) {
        const by = Object.entries(r.bySrc || {}).map(([k, v]) => k + ' ' + v).join('、')
        toast('待消化 ' + r.pending + ' 条' + (by ? '（' + by + '）' : ''), 'ok')
      } else toast(r.message || '没查成', 'err')
    } catch (e) {
      toast(e.message, 'err')
    }
    setBusy('')
  }

  const absorb = async () => {
    setBusy('run')
    try {
      const r = await call('/inbox/absorb')
      toast(r.ok ? r.message || '消化完了' : '没消化成：' + (r.message || '未知原因'), r.ok ? 'ok' : 'err')
      load()
    } catch (e) {
      toast(e.message, 'err')
    }
    setBusy('')
  }

  // 2026-11-29 加：对账删除，dry 只预览、apply 才真删
  const runRecon = async (apply) => {
    if (apply && !window.confirm('真删？只会清「插件已没有 + 聊天来源 + 已下架」的条目，删前会写归档。确定继续？')) return
    setReconBusy(apply ? 'apply' : 'dry')
    try {
      const r = await call('/reconcile/run' + (apply ? '?apply=1' : '?dry=1'))
      setRecon(r)
      if (!r.ok) toast(r.message || '对账出错', 'err')
      else if (apply) toast(r.removed ? ('清了 ' + r.removed + ' 条，已归档' + (r.archive ? '：' + r.archive.split(/[\\/]/).pop() : '')) : '没有可清的', 'ok')
      else toast('能清 ' + r.matches + ' 条', 'ok')
    } catch (e) {
      toast(e.message, 'err')
    }
    setReconBusy('')
  }

  // 2026-11-30 加：反向写回插件库，dry 数条数、apply 才写
  const runRev = async (apply) => {
    if (apply && !window.confirm('写回插件库？会把模块自己整理、消化出来的记忆写回去，写前自动备份。确定继续？')) return
    setRevBusy(apply ? 'apply' : 'dry')
    try {
      const r = await call('/reverse/sync' + (apply ? '?apply=1' : '?dry=1'))
      setRev(r)
      if (!r.ok) toast(r.message || '反向同步出错', 'err')
      else if (apply) toast('回灌 ' + r.add + ' 条、更新 ' + r.update + ' 条', 'ok')
      else toast('能回灌 ' + r.add + ' 条、更新 ' + r.update + ' 条（只预览）', 'ok')
    } catch (e) { toast(e.message, 'err') }
    setRevBusy('')
  }

  // 2026-12-05 加：记忆体检，只读，不改库
  const runCheck = async () => {
    setCheckBusy(true)
    try {
      const r = await call('/check')
      setCheck(r)
      if (!r.ok) toast(r.message || '体检出错', 'err')
      else toast('体检完 ' + r.total + ' 条：没盖章 ' + (r.ungraded_bad || 0) + '、盖错 ' + r.graded_wrong + '、知识标签错 ' + r.know_bad + '、重要度脏 ' + r.imp_bad, 'ok')
    } catch (e) { toast(e.message, 'err') }
    setCheckBusy(false)
  }

  // 2026-12-05 加：按新规一键重盖密级，写前整库备份
  const runRecheck = async () => {
    if (!window.confirm('按现在的规则重盖全库密级？只改盖错的密级，写前自动整库备份。确定继续？')) return
    setRecheckBusy(true)
    try {
      const r = await call('/check/apply?apply=1')
      setRecheck(r)
      if (!r.ok) toast(r.message || '重盖出错', 'err')
      else {
        toast(r.changed ? ('重盖 ' + r.changed + ' 条，已备份') : '没有要改的', 'ok')
        runCheck() // 重盖完自动再体检查一遍
      }
    } catch (e) { toast(e.message, 'err') }
    setRecheckBusy(false)
  }

  // 2026-11-24 修：/inbox/stats 返回的字段是 total 和 undone，原来这里找 pending，
  // 永远是 null，面板就一直卡在「加载中…」。改成读 undone（没处理完的条数）。
  const pending = stats && typeof stats.undone === 'number' ? stats.undone : (stats && typeof stats.total === 'number' ? stats.total : null)
  const history = (stats && stats.history) || []

  return h('div', { className: 'ab-grid' },

    // ---- 记忆库（查看 / 筛选 / 编辑）----
    h(ui.Card, {
      title: '记忆库',
      desc: '分页看全库，能按密级筛、按关键词搜。点一条展开全文，改完保存就写回库。置顶的那几条不给改，要改先解除置顶。',
    },
      h('div', { className: 'ab-flex', style: { gap: 8, marginBottom: 10, flexWrap: 'wrap' } },
        h('input', {
          className: 'ab-input',
          placeholder: '搜关键词…',
          value: q,
          onChange: (e) => setQ(e.target.value),
          style: { flex: 1, minWidth: 140 },
        }),
        h('select', {
          className: 'ab-input',
          value: cls,
          onChange: (e) => setCls(e.target.value),
          style: { width: 120 },
        },
          h('option', { value: '' }, '全部密级'),
          h('option', { value: 'secret' }, '秘密'),
          h('option', { value: 'internal' }, '内部'),
          h('option', { value: 'public' }, '公开')),
        h('select', {
          className: 'ab-input',
          value: src,
          onChange: (e) => setSrc(e.target.value),
          style: { width: 110 },
        },
          h('option', { value: '' }, '全部来源'),
          h('option', { value: 'session' }, '聊天'),
          h('option', { value: 'event' }, '事件'),
          h('option', { value: 'absorb' }, '外部收录'),
          h('option', { value: 'knowledge' }, '知识')),
        h(ui.Btn, { small: true, onClick: () => loadMem(0), disabled: memBusy }, '查'),
        h(ui.Btn, { small: true, onClick: () => loadMem(mem.offset + PAGE), disabled: memBusy }, '下一页'),
        h(ui.Btn, { small: true, onClick: () => loadMem(Math.max(0, mem.offset - PAGE)), disabled: memBusy || mem.offset === 0 }, '上一页')),

      h('div', { className: 'ab-small ab-muted', style: { marginBottom: 6 } },
        '共 ' + mem.total + ' 条，当前第 ' + (mem.offset + 1) + ' 到 ' + Math.min(mem.offset + PAGE, mem.total) + ' 条'),

      mem.items.length === 0
        ? h(ui.Empty, { icon: '🗂', text: '点「查」读一下，或者换个词再搜。' })
        : h('div', null,
            mem.items.map((it) => {
              const isOpen = openId === it.id
              const clsColor = it.cls === 'secret' ? '#c62828' : it.cls === 'public' ? '#2e7d32' : '#666'
              return h('div', {
                key: it.id,
                style: { borderBottom: '1px solid var(--ab-border, #eee)', padding: '6px 0' },
              },
                h('div', {
                  className: 'ab-small',
                  style: { cursor: 'pointer', display: 'flex', gap: 6, alignItems: 'baseline' },
                  onClick: () => openItem(it.id),
                },
                  it.pin ? h('span', { style: { color: '#f57c00' } }, '📌') : null,
                  h('span', { style: { color: clsColor, flexShrink: 0 } }, '[' + (it.cls || '?') + ']'),
                  h('span', { style: { flex: 1 } }, it.text),
                  h('span', { className: 'ab-muted', style: { flexShrink: 0 } },
                    it.full > 60 ? '…展开' : '')),

                isOpen
                  ? h('div', { style: { marginTop: 8, paddingLeft: 10 } },
                      h('div', { className: 'ab-small ab-muted', style: { marginBottom: 4 } },
                        '来源 ' + (it.source || '?') + ' · ' +
                        (it.chatId || '无会话') + ' · ' +
                        fmt(it.at) + ' · 重要度 ' + it.imp),
                      it.pin
                        ? h('div', { className: 'ab-small', style: { color: '#f57c00' } }, '置顶的不给改')
                        : h('div', null,
                            h('textarea', {
                              className: 'ab-input',
                              value: editText,
                              onChange: (e) => setEditText(e.target.value),
                              rows: 4,
                              style: { width: '100%', marginBottom: 6 },
                            }),
                            h('div', { className: 'ab-flex', style: { gap: 6, marginBottom: 6 } },
                              h('input', {
                                className: 'ab-input',
                                value: editTags,
                                placeholder: '标签，逗号分隔',
                                onChange: (e) => setEditTags(e.target.value),
                                style: { flex: 1 },
                              }),
                              h('select', {
                                className: 'ab-input',
                                value: editCls,
                                onChange: (e) => setEditCls(e.target.value),
                                style: { width: 110 },
                              },
                                h('option', { value: 'secret' }, '秘密'),
                                h('option', { value: 'internal' }, '内部'),
                                h('option', { value: 'public' }, '公开'))),
                            h(ui.Btn, { small: true, onClick: saveItem, disabled: memBusy }, '保存'),
                            ' ',
                            h(ui.Btn, { small: true, onClick: () => setOpenId(''), disabled: memBusy }, '取消')))
                    : null)
            }))),

    // ---- 收件箱 ----
    h(ui.Card, {
      title: '收件箱',
      desc: '外面平台（B站、抖音、贴吧、小黑盒、热榜、空间日记、工具产出）进来的东西先攒在这儿，每天 4:10 和 16:10 各消化一次，提炼成记忆写进库。聊天本身不走这儿——插件自己会提炼。',
    },
      pending === null
        ? h(ui.Empty, { icon: '⏳', text: '加载中…' })
        : h('div', null,
            h('div', { className: 'ab-small', style: { marginBottom: 8 } },
              '现在攒着 ', h('strong', null, pending), ' 条'),
            h('div', { className: 'ab-flex', style: { gap: 8 } },
              h(ui.Btn, { small: true, onClick: dryRun, disabled: busy !== '' },
                busy === 'dry' ? '查着呢…' : '看看有什么'),
              h(ui.Btn, { small: true, onClick: absorb, disabled: busy !== '' || !pending },
                busy === 'run' ? '消化中…' : '现在消化一次')),
            // 待消化的前几条，直接列出来
            (stats && stats.sample && stats.sample.length)
              ? h('div', { style: { marginTop: 10 } },
                  h('div', { className: 'ab-small ab-muted', style: { marginBottom: 4 } },
                    '前 ' + stats.sample.length + ' 条预览：'),
                  stats.sample.map((it, i) =>
                    h('div', {
                      key: i,
                      className: 'ab-small',
                      style: { padding: '4px 0', borderBottom: '1px solid var(--ab-border, #eee)' },
                    },
                      h('span', { className: 'ab-muted' }, '[' + (it.src || '?') + '] '),
                      it.text)))
              : null)),

    // ---- 消化记录 ----
    h(FoldCard, {
      id: 'digest',
      title: '消化记录',
      desc: '每消化一次留一条：进了多少条、从哪来、写进库几条。只留最近 20 次。',
    },
      history.length === 0
        ? h(ui.Empty, { icon: '📥', text: '还没消化过。' })
        : history.slice(0, 20).map((rec, i) =>
            h('div', {
              key: rec.at || i,
              className: 'ab-small',
              style: { padding: '6px 0', borderBottom: '1px solid var(--ab-border, #eee)' },
            },
              h('span', { className: 'ab-muted' }, fmt(rec.at) + '  '),
              '收了 ' + (rec.rows || 0) + ' 条，写进 ' + (rec.added || 0) + ' 条',
              rec.bySrc && Object.keys(rec.bySrc).length
                ? h('span', { className: 'ab-muted' }, '（' + Object.entries(rec.bySrc).map(([k, v]) => k + ' ' + v).join('、') + '）')
                : null))),

    // ---- 自动盖章状态 ----
    h(FoldCard, {
      id: 'wrap',
      title: '自动盖章',
      desc: '模块启动时把插件的 memory.add 包一层，写库前自动规整标签、补重要度。不改插件源码，升级也不受影响。',
    },
      wrap === null
        ? h(ui.Empty, { icon: '⏳', text: '加载中…' })
        : h('div', { className: 'ab-small', style: { lineHeight: 1.9 } },
            h('div', null,
              '接管状态：',
              wrap.wrapped
                ? h('strong', { style: { color: '#2e7d32' } }, '已接管')
                : h('strong', { style: { color: '#c62828' } }, '没接管上')),
            wrap.wrapped
              ? h('div', { className: 'ab-muted' }, '写入时自动规整标签、补重要度、判密级——全在模块这边做，插件那边七个开关都已关掉，不再自己判。')
              : h('div', { className: 'ab-muted' }, '模块没接管到插件的写入入口。可能插件版本变了，或者模块没启动。'),
            h('div', { className: 'ab-muted', style: { marginTop: 4 } },
              '想在设置里关掉：找到「写库前自动盖章」开关。'))),

    // ---- 记忆体检（2026-12-05 加）----
    h(FoldCard, {
      id: 'check',
      title: '记忆体检',
      desc: '给全库做一次只读体检：密级盖错没、知识标签贴错没、重要度脏没。不删不改，点一下才算。',
    },
      h('div', { className: 'ab-small', style: { lineHeight: 1.8 } },
        h('div', { className: 'ab-muted', style: { marginBottom: 8 } },
          '判定用模块自己的规则，跟写库时同一套。查出的问题只列前 5 条样例，方便你按 id 去记忆库里改。'),
        h('div', { className: 'ab-flex', style: { gap: 8, flexWrap: 'wrap' } },
          h(ui.Btn, { small: true, onClick: runCheck, disabled: checkBusy || recheckBusy },
            checkBusy ? '查着呢…' : '体检一遍'),
          h(ui.Btn, { small: true, onClick: runRecheck, disabled: checkBusy || recheckBusy },
            recheckBusy ? '改着呢…' : '按新规一键修复'),
          check && check.ok && (check.graded_wrong > 0 || (check.ungraded_bad || 0) > 0)
            ? h('span', { className: 'ab-muted', style: { color: '#c62828' } },
                (check.graded_wrong > 0 ? '有 ' + check.graded_wrong + ' 条盖错，' : '') + ((check.ungraded_bad || 0) > 0 ? '有 ' + check.ungraded_bad + ' 条没盖章，' : '') + '可点修复')
            : null),
        recheck && !recheck.ok
          ? h('div', { className: 'ab-muted', style: { marginTop: 8, color: '#c62828' } }, '修复出错：' + (recheck.message || '未知'))
          : null,
        check
          ? h('div', { className: 'ab-muted', style: { marginTop: 8 } },
              check.ok
                ? h('div', null,
                    h('div', null, '共 ' + check.total + ' 条（密级：机密 ' + (check.cls.secret || 0) + ' / 内部 ' + (check.cls.internal || 0) + ' / 公开 ' + (check.cls.public || 0) + ' / 没盖 ' + (check.cls.ungraded || 0) + '）'),
                    h('div', null, '没盖章 ' + (check.ungraded_bad || 0) + ' · 密级盖错 ' + check.graded_wrong + ' · 知识标签错 ' + check.know_bad + ' · 重要度脏 ' + check.imp_bad),
                    ((check.ungraded_bad || 0) + check.graded_wrong + check.know_bad + check.imp_bad) === 0
                      ? h('div', { style: { color: '#2e7d32' } }, '全绿，没毛病')
                      : h('div', null,
                          check.sample_wrong.length ? h('div', null, '盖错样例：' + check.sample_wrong.map((x) => x.id + '(' + x.have + '→' + x.should + ')').join('、')) : null,
                          check.sample_know.length ? h('div', null, '知识标签错样例：' + check.sample_know.map((x) => x.id).join('、')) : null,
                          check.sample_imp.length ? h('div', null, '重要度脏样例：' + check.sample_imp.map((x) => x.id).join('、')) : null))
                : '出错：' + (check.message || '未知'))
          : null)),

    // ---- 对标插件总库的对账删除（2026-11-29 加）----
    h(FoldCard, {
      id: 'reconcile',
      title: '对账清理',
      desc: '清掉插件库里已经没有、又已下架的聊天记忆。置顶数据不碰。',
    },
      h('div', { className: 'ab-small', style: { lineHeight: 1.8 } },
        h('div', { className: 'ab-muted', style: { marginBottom: 8 } },
          '规则：只清「插件已没有 + 聊天来源(session) + 带下架标记(invalidAt/archivedAt)」的，置顶数据一律不碰。删前整条写进 dropped-*.jsonl 归档，能恢复。不挂定时，只有手动点才删。'),
        h('div', { className: 'ab-flex', style: { gap: 8, flexWrap: 'wrap' } },
          h(ui.Btn, { small: true, onClick: () => runRecon(false), disabled: reconBusy !== '' },
            reconBusy === 'dry' ? '查着呢…' : '检查能清哪些（只预览）'),
          h(ui.Btn, { small: true, onClick: () => runRecon(true), disabled: reconBusy !== '' },
            reconBusy === 'apply' ? '清理中…' : '执行清理')),
        recon
          ? h('div', { className: 'ab-muted', style: { marginTop: 8 } },
              recon.ok
                ? (recon.dry
                    ? '能清 ' + recon.matches + ' 条（只是预览，没动库）'
                    : '清了 ' + recon.removed + ' 条' + (recon.archive ? '，归档 ' + recon.archive.split(/[\\/]/).pop() : ''))
                : '出错：' + (recon.message || '未知'))
          : null)),

    // ---- 反向写回插件库（2026-11-30 加）----
    h(FoldCard, {
      id: 'bidir',
      title: '反向写回插件库',
      desc: '把模块自己消化整理的成果写回插件库，让聊天召回得到。盖章的密级写库时就补进插件库了，不靠这个。',
    },
      h('div', { className: 'ab-small', style: { lineHeight: 1.8 } },
        h('div', { className: 'ab-muted', style: { marginBottom: 8 } },
          '自动开关和频率在「设置」里改（双向写回那组）：关/手动/自动 三档，默认关。这里是手动验证用的，点一下才算数。'),
        h('div', { className: 'ab-muted', style: { marginBottom: 6 } }, '模块总库 → 插件库（只回灌字段和独有记忆，不碰召回统计）'),
        h('div', { className: 'ab-flex', style: { gap: 8, flexWrap: 'wrap' } },
          h(ui.Btn, { small: true, onClick: () => runRev(false), disabled: revBusy !== '' },
            revBusy === 'dry' ? '查着呢…' : '检查能回灌（只预览）'),
          h(ui.Btn, { small: true, onClick: () => runRev(true), disabled: revBusy !== '' },
            revBusy === 'apply' ? '写回中…' : '写回插件库')),
        rev
          ? h('div', { className: 'ab-muted', style: { marginTop: 8 } },
              rev.ok
                ? (rev.dry ? '能回灌 ' + rev.add + ' 条、更新 ' + rev.update + ' 条（只预览）' : '回灌 ' + rev.add + ' 条、更新 ' + rev.update + ' 条')
                : '出错：' + (rev.message || '未知'))
          : null)),

    // ---- 判定规则速查 ----
    h(FoldCard, {
      id: 'rules',
      title: '判定规则速查',
      desc: '不用记，出问题时来这儿对一眼。',
    },
      h('div', { className: 'ab-small', style: { lineHeight: 1.9 } },
        h('div', null, h('strong', null, '密级')),
        h('div', { className: 'ab-muted', style: { paddingLeft: 12 } },
          'secret ← 家里人真名 / 家人 QQ / 机密词 / 带「家人」标签',
          h('br'), 'secret ← 家人私聊里说的「爸爸」「妈妈」这类称呼（群里说的不算）',
          h('br'), 'public ← 带「知识」标签 / 看来的东西 / 群聊来源',
          h('br'), 'internal ← 其余',
          h('br'), h('br'),
          '纠正原则：只往上调不往下压。已经判严的不会被判松，空了才补。'),
        h('div', { style: { marginTop: 8 } }, h('strong', null, '红线是干嘛的')),
        h('div', { className: 'ab-muted', style: { paddingLeft: 12 } },
          '记忆一条不漏，对话全都会想起来。密级不是锁住记性，是标明哪条能往外说。',
          h('br'), '就像人不会屏蔽自己的记忆，但知道什么话能对谁讲。',
          h('br'), h('br'),
          '三道兜底：',
          h('br'), '· 召回时逐条标「机密」，提醒这句只能和主人说；',
          h('br'), '· 实时大脑跨会话注入时按密级筛，secret 的不带出去；',
          h('br'), '· 群里和外人面前，secret 的一律不提。'),
        h('div', { style: { marginTop: 8 } }, h('strong', null, '时效')),
        h('div', { className: 'ab-muted', style: { paddingLeft: 12 } },
          '不过期 ← 置顶 / 规矩·事实·长期印象·约定 / 知识 / 空间日记 / 科普实测 / 历史事件 / 做过的事 / 已完成 / 定下来的决定 / 群友的事 / 现状条件 / 看过的内容',
          h('br'), '会过期 ← 身体状态（3/7/30天/5年四档）、日程 7 天、行情 3 天、位置 1 天、心情 1 天'),
        h('div', { style: { marginTop: 8 } }, h('strong', null, '重要度')),
        h('div', { className: 'ab-muted', style: { paddingLeft: 12 } },
          '置顶固定 1；其余按内容给 0~1，模型没给就用时效建议值。'))),
    // ---- 实时大脑（记录 + 注入，合成一栏说明）----
    h(FoldCard, {
      id: 'brain',
      title: '实时大脑',
      desc:
        '把「刚才各会话发生了什么」实时记下来，再按需带进上下文。' +
        '分两半：记录在设置里是「实时大脑 · 记录」，注入是「实时大脑 · 注入」。',
    },
      h('div', { className: 'ab-small ab-muted', style: { lineHeight: 1.9 } },
        h('div', null, h('strong', null, '怎么运转')),
        h('div', { style: { paddingLeft: 12 } },
          '1. 每条原话进实时库时，当场盖密级（秘密 / 内部 / 公开）；',
          h('br'), '2. 过了「保留天数」一律清掉，不管有没有提炼进总库；',
          h('br'), '3. 注入时只取「回看分钟」内的活跃会话，字数超了截断；',
          h('br'), '4. 秘密的那几条只在原会话里留，绝不跨会话带出去。'),
        h('div', { style: { marginTop: 8 } }, h('strong', null, '为什么要盖密级')),
        h('div', { style: { paddingLeft: 12 } },
          '不然在群里聊天时，可能把私聊里的话带出来。',
          '盖了密级就有一道兜底：能想起来，但知道在哪不能说。'),
        h('div', { style: { marginTop: 8 } }, h('strong', null, '建议')),
        h('div', { style: { paddingLeft: 12 } },
          '先把「家里人叫什么」「家人 QQ」填好，再打开注入。',
          '不填密级判不准，这道兜底就形同虚设。'),
        h('div', { style: { marginTop: 8 } }, h('strong', null, '与其他插件的重复')),
        h('div', { style: { paddingLeft: 12 } },
          '插件自带的「跨会话感知」做的是同一件事。两个都开就会重复注入，',
          '建议只留一个：用模块这套就把插件的关掉。'))),

    // ---- 说明（放最末，别挡在前面）----
    h(FoldCard, {
      id: 'about',
      title: '这套在管什么',
      desc: '想了解原理再看，平时不用管这儿。',
    },
      h('div', { className: 'ab-small ab-muted', style: { lineHeight: 1.8 } },
        '记忆写进来的时候，自动判密级（能不能往外说）、贴标签（是哪一类）、算时效（多久之后算「当时」）。',
        h('br'), '置顶注入、当前时间、短句检索、实时大脑、去重加固、过目不忘、双向写回——原来分散在插件补丁里，现在都收拢到模块这边，插件升级冲不掉。',
        h('br'), h('br'),
        '· 密级三档：secret（只能和主人私聊说）/ internal（内部）/ public（能公开）；',
        h('br'), '· 过了保质期不删，只标「当时：」，该想起来还是想得起来；',
        h('br'), '· 置顶的那几条一律机密、永久有效、重要度固定 1，不参与时效判定。'),
        h('div', { style: { marginTop: 8 } }, h('strong', null, '谁负责删')),
        h('div', { className: 'ab-muted', style: { paddingLeft: 12 } },
          '这个模块只管整理，不管删除。该休眠的转休眠、该归档的转归档，一条都不删。',
          h('br'), '真正的删除由 aurabot 插件自己完成——它在每天整理时按自己的遗忘曲线清掉该清的。',
          h('br'), '所以想彻底留住什么，就把它置顶，或者让它带上「知识」标签（配合「过目不忘」开关）。')),

  )
}
