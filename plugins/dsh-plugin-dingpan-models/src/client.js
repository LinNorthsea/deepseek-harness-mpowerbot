// Pure-JS DSH web client module for 鼎磐模型 (v2.0 minimalist single-page UI, zero bundler required).
window.__ModuleLoader__.load({
  id: 'dsh-plugin-dingpan-models',
  factory: require => {
    const { createElement: h, useEffect, useState } = require('react')
    const API_URL = '/api/dingpan-models/status'

    const STYLES = `
      .dp-root {
        --dp-canvas: var(--dsw-alias-bg-base, transparent);
        --dp-surface: var(--dsw-alias-card-fill, var(--dsw-alias-bg-elevated, #ffffff));
        --dp-subtle: var(--dsw-alias-bg-subtle, rgba(127, 127, 127, 0.06));
        --dp-border: var(--dsw-alias-border-subtle, rgba(127, 127, 127, 0.2));
        --dp-text: var(--dsw-alias-text-primary, inherit);
        --dp-text-2: var(--dsw-alias-text-secondary, rgba(127, 127, 127, 0.85));
        --dp-accent: #2563eb;
        --dp-accent-soft: rgba(37, 99, 235, 0.10);
        --dp-green: #16a34a;
        --dp-green-soft: rgba(22, 163, 74, 0.12);
        --dp-green-ring: rgba(22, 163, 74, 0.34);
        --dp-amber: #d97706;
        --dp-amber-soft: rgba(217, 119, 6, 0.12);
        --dp-red: #dc2626;
        --dp-red-soft: rgba(220, 38, 38, 0.10);
        background: var(--dp-canvas);
        color: var(--dp-text);
        height: 100%;
        overflow-y: auto;
        font-family: inherit;
        box-sizing: border-box;
      }
      .dp-shell { max-width: 720px; margin: 0 auto; padding: 28px 24px 40px; display: flex; flex-direction: column; gap: 18px; }
      .dp-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
      .dp-brand { display: flex; align-items: center; gap: 12px; }
      .dp-logo { width: 36px; height: 36px; border-radius: 9px; background: var(--dp-accent); color: #fff; font-weight: 700; font-size: 14px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
      .dp-title { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.3; }
      .dp-sub { margin: 2px 0 0; font-size: 12.5px; color: var(--dp-text-2); }
      .dp-pill { display: inline-flex; align-items: center; gap: 7px; padding: 5px 12px; border-radius: 999px; font-size: 12px; font-weight: 500; border: 1px solid var(--dp-border); background: var(--dp-surface); color: var(--dp-text-2); }
      .dp-pill.ready { border-color: rgba(22,163,74,0.35); background: var(--dp-green-soft); color: var(--dp-green); }
      .dp-pill.applying { border-color: rgba(37,99,235,0.35); background: var(--dp-accent-soft); color: var(--dp-accent); }
      .dp-pill.warn { border-color: rgba(217,119,6,0.35); background: var(--dp-amber-soft); color: var(--dp-amber); }
      .dp-pill.error { border-color: rgba(220,38,38,0.35); background: var(--dp-red-soft); color: var(--dp-red); }
      .dp-dot { width: 9px; height: 9px; border-radius: 999px; display: inline-block; flex-shrink: 0; background: var(--dp-text-2); opacity: 0.55; }
      .dp-dot.ready { background: var(--dp-green); opacity: 1; box-shadow: 0 0 0 4px var(--dp-green-soft), 0 0 8px var(--dp-green-ring); }
      .dp-dot.running { background: var(--dp-accent); opacity: 1; box-shadow: 0 0 0 4px var(--dp-accent-soft); }
      .dp-dot.error { background: var(--dp-red); opacity: 1; box-shadow: 0 0 0 4px var(--dp-red-soft); }
      .dp-banner { border-radius: 10px; padding: 12px 14px; font-size: 12.5px; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; border: 1px solid rgba(220,38,38,0.35); background: var(--dp-red-soft); }
      .dp-banner.warn { border-color: rgba(217,119,6,0.35); background: var(--dp-amber-soft); }
      .dp-card { border: 1px solid var(--dp-border); border-radius: 12px; background: var(--dp-surface); overflow: hidden; }
      .dp-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 14px 16px; border-bottom: 1px solid var(--dp-border); }
      .dp-row:last-child { border-bottom: none; }
      .dp-row-left { display: flex; align-items: center; gap: 12px; min-width: 0; }
      .dp-role { width: 82px; text-align: center; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; font-weight: 600; padding: 3px 8px; border-radius: 6px; border: 1px solid var(--dp-border); background: var(--dp-subtle); color: var(--dp-text-2); flex-shrink: 0; }
      .dp-model-name { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13.5px; font-weight: 600; }
      .dp-model-desc { font-size: 12px; color: var(--dp-text-2); margin-top: 2px; }
      .dp-row-status { display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; font-weight: 500; flex-shrink: 0; }
      .dp-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 13px 16px; background: var(--dp-subtle); border-top: 1px solid var(--dp-border); }
      .dp-hint { font-size: 12px; color: var(--dp-text-2); }
      .dp-btn { height: 34px; padding: 0 16px; border-radius: 8px; font-size: 12.5px; font-weight: 500; border: none; background: var(--dp-accent); color: #fff; cursor: pointer; transition: opacity 0.15s; }
      .dp-btn:hover:not(:disabled) { opacity: 0.92; }
      .dp-btn:disabled { opacity: 0.55; cursor: not-allowed; }
      .dp-btn.danger { background: var(--dp-red); }
      .dp-policy-card { border: 1px solid var(--dp-border); border-radius: 12px; background: var(--dp-surface); padding: 16px; display: flex; flex-direction: column; gap: 14px; }
      .dp-policy-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .dp-policy-title { margin: 0; font-size: 14px; font-weight: 600; }
      .dp-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
      @media (max-width: 640px) { .dp-grid { grid-template-columns: 1fr; } }
      .dp-option { display: block; border: 1px solid var(--dp-border); border-radius: 9px; padding: 11px 12px; cursor: pointer; transition: border-color 0.15s, background 0.15s; }
      .dp-option.active { border-color: var(--dp-accent); background: var(--dp-accent-soft); }
      .dp-option-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12.5px; font-weight: 600; }
      .dp-option-left { display: flex; align-items: center; gap: 7px; }
      .dp-badge { font-size: 11px; padding: 1px 6px; border-radius: 4px; background: var(--dp-accent-soft); color: var(--dp-accent); font-weight: 500; }
      .dp-option-desc { margin: 6px 0 0; font-size: 12px; color: var(--dp-text-2); line-height: 1.45; }
      .dp-timing { display: flex; align-items: center; gap: 20px; flex-wrap: wrap; padding-top: 12px; border-top: 1px solid var(--dp-border); font-size: 12px; color: var(--dp-text-2); }
      .dp-timing label { display: inline-flex; align-items: center; gap: 8px; }
      .dp-input { height: 28px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--dp-border); background: var(--dp-canvas); color: var(--dp-text); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    `

    async function apiPost(action, body = {}) {
      const res = await fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-dingpan-action': action },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || '请求失败。')
      return data
    }

    // Issue AM: Plain theme-following sidebar icon (no blue background / white text badge).
    function SidebarIcon() {
      return h('span', {
        style: {
          width: 18, height: 18, color: 'currentColor', background: 'transparent',
          fontSize: 13, fontWeight: 600, lineHeight: '18px',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        },
      }, '鼎')
    }

    function DingpanPanel() {
      const [snapshot, setSnapshot] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [savedTip, setSavedTip] = useState('')

      async function refresh() {
        try {
          const res = await fetch(API_URL)
          if (!res.ok) throw new Error('无法读取鼎磐模型状态。')
          setSnapshot(await res.json())
          setError('')
        } catch (err) {
          setError(err?.message || '读取失败。')
        }
      }

      useEffect(() => {
        void refresh()
        const timer = setInterval(() => { void refresh() }, 8000)
        return () => clearInterval(timer)
      }, [])

      async function triggerApply(interactive = false) {
        setBusy(true)
        setError('')
        try {
          const next = await apiPost('apply', { interactive })
          setSnapshot(next)
        } catch (err) {
          setError(err?.message || '申请失败。')
        } finally {
          setBusy(false)
        }
      }

      async function updatePolicy(patch) {
        const nextPolicy = { ...(snapshot?.policy || { mode: 'hybrid', dailyTime: '00:01', unlockDelaySeconds: 30 }), ...patch }
        setSnapshot(prev => prev ? { ...prev, policy: nextPolicy } : prev)
        try {
          const res = await apiPost('save-policy', nextPolicy)
          setSnapshot(res)
          setSavedTip('✓ 策略已自动保存')
          setTimeout(() => setSavedTip(''), 1800)
        } catch (err) {
          setError(err?.message || '保存策略失败。')
        }
      }

      const overall = busy || snapshot?.applying ? 'applying' : (snapshot?.overallStatus || 'idle')
      const models = snapshot?.models || [
        { role: 'llm', roleLabel: 'LLM', name: 'DeepSeek-V4-Flash', description: '对话与整理主力模型', status: 'idle' },
        { role: 'vl', roleLabel: 'VL', name: 'Qwen3-VL-235B-A22B-Instruct-FP8', description: '多模态视觉理解模型', status: 'idle' },
        { role: 'embedding', roleLabel: 'Embedding', name: 'Qwen3-Embedding-4B', description: '知识库向量检索模型', status: 'idle' },
      ]
      const policy = snapshot?.policy || { mode: 'hybrid', dailyTime: '00:01', unlockDelaySeconds: 30 }

      const pillInfo = overall === 'ready'
        ? { cls: 'ready', dot: 'ready', text: '全部就绪' }
        : overall === 'applying'
          ? { cls: 'applying', dot: 'running', text: '申请中…' }
          : overall === 'sso_required'
            ? { cls: 'error', dot: 'error', text: '需登录鼎磐' }
            : overall === 'pending_unlock'
              ? { cls: 'warn', dot: '', text: '待解锁补刷' }
              : overall === 'error'
                ? { cls: 'error', dot: 'error', text: '申请异常' }
                : { cls: '', dot: '', text: '未申请' }

      return h('div', { className: 'dp-root' },
        h('style', null, STYLES),
        h('div', { className: 'dp-shell' },
          h('header', { className: 'dp-head' },
            h('div', { className: 'dp-brand' },
              h('div', { className: 'dp-logo' }, '鼎'),
              h('div', null,
                h('h1', { className: 'dp-title' }, '鼎磐模型'),
                h('p', { className: 'dp-sub' }, '一键申请并自动配置内网模型，每日静默续期'))),
            h('div', { className: `dp-pill ${pillInfo.cls}` },
              h('span', { className: `dp-dot ${pillInfo.dot}` }),
              h('span', null, pillInfo.text))),

          overall === 'sso_required' && h('div', { className: 'dp-banner' },
            h('div', null,
              h('strong', { style: { color: 'var(--dp-red)' } }, '需要完成一次 W3 登录：'),
              '点击右侧按钮打开 Edge 登录后，将自动完成三模型申请与同步。'),
            h('button', {
              type: 'button', className: 'dp-btn danger', disabled: overall === 'applying',
              onClick: () => void triggerApply(true),
            }, '打开 Edge 登录并申请')),

          (error || (snapshot?.lastError && overall !== 'sso_required' && overall !== 'ready')) && h('div', { className: 'dp-banner warn' },
            h('div', null, error || snapshot.lastError)),

          // Block 1: 3 Model Rows + Single Apply Button
          h('section', { className: 'dp-card' },
            ...models.map(m => {
              const st = overall === 'applying' ? 'running' : m.status
              const stColor = st === 'ready' ? 'var(--dp-green)' : st === 'running' ? 'var(--dp-accent)' : st === 'error' ? 'var(--dp-red)' : 'var(--dp-text-2)'
              const stText = st === 'ready' ? '今日有效' : st === 'running' ? '申请中…' : st === 'error' ? (m.error || '申请失败') : '未申请'
              const dotCls = st === 'ready' ? 'ready' : st === 'running' ? 'running' : st === 'error' ? 'error' : ''
              return h('div', { key: m.role, className: 'dp-row' },
                h('div', { className: 'dp-row-left' },
                  h('span', { className: 'dp-role' }, m.roleLabel || m.role.toUpperCase()),
                  h('div', null,
                    h('div', { className: 'dp-model-name' }, m.name),
                    h('div', { className: 'dp-model-desc' }, m.description))),
                h('div', { className: 'dp-row-status', style: { color: stColor } },
                  h('span', { className: `dp-dot ${dotCls}` }),
                  h('span', null, stText)))
            }),
            h('div', { className: 'dp-foot' },
              h('span', { className: 'dp-hint' },
                overall === 'ready'
                  ? '三模型已自动同步至 DSH 与 mPowerBot · 今日有效至 24:00'
                  : overall === 'applying'
                    ? '正在单次 Edge 会话中提交申请并同步配置…'
                    : '点击后自动申请三模型，并同步至 DSH 与 mPowerBot'),
              h('button', {
                type: 'button',
                className: 'dp-btn',
                disabled: overall === 'applying',
                onClick: () => void triggerApply(false),
              }, overall === 'applying' ? '申请中…' : overall === 'ready' ? '立即重新续期' : '一键申请并开启自动续期'))),

          // Block 2: Daily Auto-Renewal Strategy (auto-saves on change)
          h('section', { className: 'dp-policy-card' },
            h('div', { className: 'dp-policy-head' },
              h('h2', { className: 'dp-policy-title' }, '每日自动续期策略'),
              h('span', { className: 'dp-hint', style: savedTip ? { color: 'var(--dp-green)' } : undefined }, savedTip || '修改即自动保存')),
            h('div', { className: 'dp-grid' },
              ...[
                { mode: 'hybrid', title: '智能混合', badge: '推荐', desc: '每日定时静默续期；锁屏或关机错过时，解锁电脑后自动补刷。' },
                { mode: 'unlock_only', title: '解锁后自动续期', desc: '每天首次解锁电脑后自动续期一次，不跑夜间定时。' },
                { mode: 'manual', title: '仅手动', desc: '关闭自动续期，仅在点击上方按钮时申请。' },
              ].map(opt => h('label', {
                key: opt.mode,
                className: `dp-option ${policy.mode === opt.mode ? 'active' : ''}`,
              },
                h('div', { className: 'dp-option-top' },
                  h('span', { className: 'dp-option-left' },
                    h('input', {
                      type: 'radio',
                      name: 'dingpan-strategy',
                      checked: policy.mode === opt.mode,
                      onChange: () => void updatePolicy({ mode: opt.mode }),
                    }),
                    opt.title),
                  opt.badge && h('span', { className: 'dp-badge' }, opt.badge)),
                h('p', { className: 'dp-option-desc' }, opt.desc)))),
            policy.mode !== 'manual' && h('div', { className: 'dp-timing' },
              policy.mode === 'hybrid' && h('label', null,
                '每日静默时间',
                h('input', {
                  type: 'time',
                  className: 'dp-input',
                  value: policy.dailyTime || '00:01',
                  onChange: e => void updatePolicy({ dailyTime: e.target.value }),
                })),
              h('label', null,
                '解锁后延迟',
                h('input', {
                  type: 'number',
                  min: 5,
                  max: 300,
                  className: 'dp-input',
                  style: { width: 64 },
                  value: policy.unlockDelaySeconds ?? 30,
                  onChange: e => void updatePolicy({ unlockDelaySeconds: Number(e.target.value) }),
                }),
                '秒补刷')))))
    }

    return {
      name: 'dingpan-models-client',
      inject: ['slots'],
      apply(ctx) {
        const id = 'dingpan-models'
        const { slots } = ctx
        const removeNav = slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist', id, order: 55, label: '鼎磐模型',
        }, SidebarIcon))
        const removePanel = slots.inject('main', () => slots.register({
          name: 'main', key: id,
        }, DingpanPanel))
        ctx.effect(() => () => { removeNav(); removePanel() })
      },
    }
  },
})
