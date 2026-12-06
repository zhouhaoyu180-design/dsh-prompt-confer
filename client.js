// 命令会诊模式 · 客户端半（v0.4.3）
// 入口：①模型/推理菜单里「启用命令会诊模式」开关（开启后下方出现席位档位）
//       ②输入框左下角「会诊」胶囊
// 交互：全部通过把 /pc 命令投递到输入框并提交（等价用户手敲命令），宿主侧由投影回传状态。
// 取舍：不依赖 locale 注入；projection 用 try/catch 读，读不到就用本地缓存；渲染全程防御式。
;(function () {
  if (typeof window === 'undefined' || typeof window.__ModuleLoader__ === 'undefined') return
  window.__ModuleLoader__.load({
    id: 'dsh-prompt-confer',
    factory(require) {
      const React = require('react')
      const CACHE_ON = 'dsh-prompt-confer:state:'
      const STYLE_ID = 'dsh-dm-style'
      const VERSION = '0.4.3'
      const TIERS = [1, 2, 3, 4, 5]
      const EXTRA_TIERS = [6, 8, 10, 12]

      function record(stage, extra) {
        try {
          const rec = { at: new Date().toISOString(), stage, v: VERSION }
          if (extra && typeof extra === 'object') {
            for (const k of Object.keys(extra)) {
              const v = extra[k]
              rec[k] = typeof v === 'string' ? v.slice(0, 300) : v
            }
          }
          const line = JSON.stringify(rec)
          window.localStorage.setItem('dsh-dm:trace', line)
          let ring = []
          try { ring = JSON.parse(window.localStorage.getItem('dsh-dm:log') || '[]') } catch { ring = [] }
          if (!Array.isArray(ring)) ring = []
          ring.push(line)
          while (ring.length > 14) ring.shift()
          window.localStorage.setItem('dsh-dm:log', JSON.stringify(ring))
        } catch { /* ignore */ }
      }

      function readOn(sessionId) {
        try {
          const raw = window.localStorage.getItem(CACHE_ON + String(sessionId))
          return raw === 'on' ? true : raw === 'off' ? false : undefined
        } catch { return undefined }
      }

      function writeOn(sessionId, on) {
        try { window.localStorage.setItem(CACHE_ON + String(sessionId), on ? 'on' : 'off') } catch { /* ignore */ }
      }

      const CSS = [
        'body{--dsh-dm-label:#1f2329;--dsh-dm-label-2:rgba(0,0,0,.72);--dsh-dm-caption:rgba(0,0,0,.45);--dsh-dm-border:rgba(0,0,0,.14);--dsh-dm-border-strong:rgba(0,0,0,.28);--dsh-dm-hover:rgba(0,0,0,.05);--dsh-dm-switch-track:rgba(0,0,0,.18);--dsh-dm-thumb:#fff;--dsh-dm-brand:var(--dsw-alias-brand-primary,#4d6bfe);--dsh-dm-brand-soft:rgba(77,107,254,.10);--dsh-dm-brand-soft-strong:rgba(77,107,254,.18);--dsh-dm-brand-text:var(--dsw-alias-brand-primary,#3b5bdb);--dsh-dm-modal-bg:#fff;--dsh-dm-modal-shadow:0 12px 40px rgba(0,0,0,.18)}',
        'body[data-ds-dark-theme],html[data-ds-dark-theme] body{--dsh-dm-label:#e8e8e8;--dsh-dm-label-2:rgba(255,255,255,.72);--dsh-dm-caption:rgba(255,255,255,.45);--dsh-dm-border:rgba(255,255,255,.16);--dsh-dm-border-strong:rgba(255,255,255,.32);--dsh-dm-hover:rgba(255,255,255,.06);--dsh-dm-switch-track:rgba(255,255,255,.22);--dsh-dm-thumb:#fff;--dsh-dm-brand:var(--dsw-alias-brand-primary,#4d6bfe);--dsh-dm-brand-soft:rgba(77,107,254,.22);--dsh-dm-brand-soft-strong:rgba(77,107,254,.34);--dsh-dm-brand-text:#cfd8ff;--dsh-dm-modal-bg:#26262a;--dsh-dm-modal-shadow:0 12px 40px rgba(0,0,0,.5)}',
        '.dsh-dm-row{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:34px;padding:0 8px;border-radius:8px;color:var(--dsw-alias-label-primary,var(--dsh-dm-label));font-size:13px;line-height:20px}',
        '.dsh-dm-row:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsh-dm-hover))}',
        '.dsh-dm-label{display:flex;align-items:center;gap:6px;min-width:0;flex:1}',
        '.dsh-dm-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dsh-dm-info{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border:0;padding:0;background:transparent;color:var(--dsw-alias-label-caption,var(--dsh-dm-caption));cursor:pointer;flex:none}',
        '.dsh-dm-info:hover{color:var(--dsw-alias-label-primary,var(--dsh-dm-label))}',
        '.dsh-dm-desc{padding:0 8px 8px;font-size:12px;line-height:17px;color:var(--dsw-alias-label-caption,var(--dsh-dm-caption))}',
        '.dsh-dm-switch{position:relative;flex:none;width:36px;height:20px;padding:0;border:0;border-radius:10px;cursor:pointer;background:var(--dsh-dm-switch-track);transition:background .15s ease}',
        '.dsh-dm-switch[aria-checked="true"]{background:var(--dsh-dm-brand)}',
        '.dsh-dm-switch:disabled{opacity:.5;cursor:default}',
        '.dsh-dm-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4d6bfe);outline-offset:2px}',
        '.dsh-dm-thumb{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsh-dm-thumb);transition:left .15s ease,background .15s ease}',
        '.dsh-dm-switch[aria-checked="true"] .dsh-dm-thumb{left:18px;background:var(--dsh-dm-thumb)}',
        '.dsh-dm-error{padding:0 8px 6px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-danger,#ff6b6b)}',
        '.dsh-dm-seats{display:flex;align-items:center;gap:6px;padding:2px 8px 8px 8px}',
        '.dsh-dm-seats-label{font-size:12px;color:var(--dsw-alias-label-caption,var(--dsh-dm-caption));flex:none;margin-right:2px}',
        '.dsh-dm-tiers{display:flex;align-items:center;gap:4px}',
        '.dsh-dm-tiers-extra:empty{display:none}',
        '.dsh-dm-tier{min-width:24px;height:22px;padding:0 6px;border:1px solid var(--dsh-dm-border);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,var(--dsh-dm-label-2));font-size:12px;line-height:20px;cursor:pointer}',
        '.dsh-dm-tier:hover{border-color:var(--dsh-dm-border-strong)}',
        '.dsh-dm-tier[data-active="true"]{border-color:var(--dsh-dm-brand);background:var(--dsh-dm-brand-soft);color:var(--dsh-dm-brand-text)}',
        '.dsh-dm-tier:disabled{opacity:.45;cursor:default}',
        '.dsh-dm-custom{width:44px;height:22px;padding:0 6px;border:1px solid var(--dsh-dm-border);border-radius:6px;background:transparent;color:inherit;font-size:12px;outline:none}',
        '.dsh-dm-custom:focus{border-color:var(--dsh-dm-brand)}',
        '.dsh-dm-custom::placeholder{color:var(--dsw-alias-label-caption,var(--dsh-dm-caption))}',
        '.dsh-dm-apply{height:22px;padding:0 8px;border-radius:6px;border:1px solid var(--dsh-dm-brand);background:var(--dsh-dm-brand-soft);color:var(--dsh-dm-brand-text);font-size:12px;line-height:20px;cursor:pointer}',
        '.dsh-dm-apply:hover{background:var(--dsh-dm-brand-soft-strong)}',
        '.dsh-dm-apply:disabled{opacity:.45;cursor:default}',
        '.dsh-dm-chip{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 8px;border:1px solid var(--dsh-dm-border);border-radius:11px;background:transparent;color:var(--dsw-alias-label-caption,var(--dsh-dm-caption));font-size:12px;cursor:pointer}',
        '.dsh-dm-chip[data-on="true"]{border-color:var(--dsh-dm-brand);color:var(--dsh-dm-brand-text);background:var(--dsh-dm-brand-soft)}',
        '.dsh-dm-chip:disabled{opacity:.5;cursor:default}',
        '.dsh-dm-dot{width:6px;height:6px;border-radius:50%;background:currentColor;display:inline-block}',
        '.dsh-dm-backdrop{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45)}',
        '.dsh-dm-modal{width:320px;max-width:calc(100vw - 32px);padding:18px 18px 14px;border-radius:12px;background:var(--dsw-alias-bg-elevated,var(--dsh-dm-modal-bg));border:1px solid var(--dsh-dm-border);box-shadow:var(--dsh-dm-modal-shadow);color:var(--dsw-alias-label-primary,var(--dsh-dm-label));font-size:13px;line-height:20px}',
        '.dsh-dm-modal-title{font-size:14px;font-weight:600;margin-bottom:8px}',
        '.dsh-dm-modal-body{color:var(--dsw-alias-label-secondary,var(--dsh-dm-label-2));margin-bottom:16px}',
        '.dsh-dm-modal-actions{display:flex;justify-content:flex-end;gap:8px}',
        '.dsh-dm-btn{height:28px;padding:0 12px;border-radius:7px;border:1px solid var(--dsh-dm-border);background:transparent;color:inherit;font-size:13px;cursor:pointer}',
        '.dsh-dm-btn:hover{background:var(--dsh-dm-hover)}',
        '.dsh-dm-btn-primary{border-color:var(--dsh-dm-brand);background:var(--dsh-dm-brand);color:var(--dsw-alias-label-on-color,#fff)}',
      ].join('\n')

      function ensureStyle() {
        try {
          if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
          const style = document.createElement('style')
          style.id = STYLE_ID
          style.setAttribute('data-plugin-css', 'dsh-prompt-confer')
          style.textContent = CSS
          document.head.appendChild(style)
        } catch { /* ignore */ }
      }

      const INFO_ICON = React.createElement('svg', {
        width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': 'true',
      },
        React.createElement('circle', { cx: 8, cy: 8, r: 6.2 }),
        React.createElement('path', { d: 'M8 7.2v3.2' }),
        React.createElement('circle', { cx: 8, cy: 5.1, r: 0.7, fill: 'currentColor', stroke: 'none' }),
      )

      function run(props, line) {
        record('run', { line })
        try {
          const ia = props.inputActions
          if (!ia || typeof ia.setDraft !== 'function' || typeof ia.submit !== 'function') {
            record('input-missing', { keys: ia ? Object.keys(ia).join(',') : '' })
            return false
          }
          ia.setDraft(line)
          ia.submit()
          return true
        } catch (cause) {
          record('submit-error', { message: (cause && cause.message) || String(cause) })
          return false
        }
      }

      /** 共享状态：优先投影（宿主权威），缺失时用本地缓存兜底。 */
      function useDiscuss(props) {
        const projection = (() => {
          try {
            return props.useProjection ? props.useProjection('discussMode') : undefined
          } catch { return undefined }
        })()
        const [localOn, setLocalOn] = React.useState(readOn(props.sessionId))
        const [busy, setBusy] = React.useState(false)
        const [error, setError] = React.useState(null)
        const [showInfo, setShowInfo] = React.useState(false)
        const [pending, setPending] = React.useState(null)
        const baseOn = projection && typeof projection.enabled === 'boolean' ? projection.enabled : localOn === true
        const on = pending !== null ? pending : baseOn
        const seats = projection && Number.isFinite(projection.seats) ? projection.seats : 3
        const maxSeats = projection && Number.isFinite(projection.maxSeats) ? projection.maxSeats : 5
        const input = typeof props.useInput === 'function' ? props.useInput() : undefined
        const draft = input && typeof input.draft === 'string' ? input.draft : ''
        const phase = input && typeof input.phase === 'string' ? input.phase : 'plain'
        const draftRef = React.useRef('')
        draftRef.current = draft
        const restoreRef = React.useRef(null)

        const submitLine = (line) => {
          if (busy) return
          const keep = draftRef.current
          if (keep && keep.trim() && !keep.trim().startsWith('/pc')) restoreRef.current = keep
          setBusy(true)
          setError(null)
          const ok = run(props, line)
          if (!ok) {
            restoreRef.current = null
            try {
              if (keep && props.inputActions && typeof props.inputActions.setDraft === 'function') props.inputActions.setDraft(keep)
            } catch { /* ignore */ }
            setError('命令通道不可用：输入框接口缺失或被禁用')
            setBusy(false)
            return
          }
          setBusy(false)
        }

        const toggle = () => {
          const next = !on
          setPending(next)
          writeOn(props.sessionId, next)
          submitLine(next ? '/pc on' : '/pc off')
          try { window.setTimeout(() => setPending(null), 4000) } catch { /* ignore */ }
        }

        const setSeats = (n) => {
          const value = Math.max(1, Math.round(Number(n)))
          if (!Number.isFinite(value)) return
          submitLine('/pc seats ' + value)
        }

        // 投影（宿主权威）到达并与挂起值一致时，结束乐观状态；两处入口都以此为准，避免不同步
        React.useEffect(() => {
          if (pending === null) return
          if (projection && typeof projection.enabled === 'boolean' && projection.enabled === pending) setPending(null)
        }, [projection && projection.enabled, pending])

        // 切换会诊模式只借用输入框提交 /pc 命令，草稿结算后把用户原来的提示词放回去
        React.useEffect(() => {
          if (restoreRef.current === null || phase !== 'plain') return
          if (draft) {
            if (draft.trim().startsWith('/pc')) return
            restoreRef.current = null
            return
          }
          const text = restoreRef.current
          restoreRef.current = null
          try {
            if (props.inputActions && typeof props.inputActions.setDraft === 'function') props.inputActions.setDraft(text)
          } catch { /* ignore */ }
        }, [phase, draft])


        return { projection, on, seats, maxSeats, busy, error, showInfo, setShowInfo, toggle, setSeats, submitLine }
      }

      /** 超过上限确认弹窗：挂在 document.body 上，避免被菜单/输入框的裁剪容器切掉。 */
      function showLimitPopup(value, maxSeats, onConfirm) {
        try {
          if (typeof document === 'undefined') return
          const prev = document.getElementById('dsh-dm-popup')
          if (prev) prev.remove()
          const clamp = Math.min(12, Math.max(1, value))
          const backdrop = document.createElement('div')
          backdrop.id = 'dsh-dm-popup'
          backdrop.className = 'dsh-dm-backdrop'
          backdrop.style.zIndex = '2147483000'
          const card = document.createElement('div')
          card.className = 'dsh-dm-modal'
          const title = document.createElement('div')
          title.className = 'dsh-dm-modal-title'
          title.textContent = '超过建议席位上限'
          const body = document.createElement('div')
          body.className = 'dsh-dm-modal-body'
          body.textContent = '当前上限是 ' + maxSeats + ' 位，你填了 ' + value + ' 位。每个席位都是一次独立的专家推理，' +
            '席位越多，等待时间与 token 消耗越大；最多支持 12 位。'
          const actions = document.createElement('div')
          actions.className = 'dsh-dm-modal-actions'
          const cancel = document.createElement('button')
          cancel.type = 'button'
          cancel.className = 'dsh-dm-btn'
          cancel.textContent = '取消'
          const confirm = document.createElement('button')
          confirm.type = 'button'
          confirm.className = 'dsh-dm-btn dsh-dm-btn-primary'
          confirm.textContent = '提到 ' + clamp + ' 席'
          const close = () => {
            try { backdrop.remove(); document.removeEventListener('keydown', onKey) } catch { /* ignore */ }
          }
          const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close() } }
          cancel.addEventListener('click', close)
          confirm.addEventListener('click', () => {
            record('custom-confirm', { value: clamp })
            close()
            try { onConfirm(clamp) } catch { /* ignore */ }
          })
          backdrop.addEventListener('click', close)
          card.addEventListener('click', (e) => e.stopPropagation())
          actions.appendChild(cancel)
          actions.appendChild(confirm)
          card.appendChild(title)
          card.appendChild(body)
          card.appendChild(actions)
          backdrop.appendChild(card)
          document.body.appendChild(backdrop)
          document.addEventListener('keydown', onKey)
          record('custom-over-limit', { value, maxSeats })
        } catch (cause) {
          record('popup-error', { message: (cause && cause.message) || String(cause) })
        }
      }

      /** 席位档位：1~5 档 + 自定义输入；自定义超过上限时弹窗确认。 */
      function SeatsRow(props) {
        const { on, seats, maxSeats, busy, setSeats, submitLine } = props.state
        if (!on) return null
        const choose = (tier) => {
          record('tier-click', { tier, maxSeats })
          if (tier > maxSeats) {
            showLimitPopup(tier, maxSeats, (clamped) => submitLine('/pc seats ' + clamped))
            return
          }
          setSeats(tier)
        }
        const tierButton = (tier) => React.createElement('button', {
          key: tier,
          type: 'button',
          className: 'dsh-dm-tier',
          'data-active': seats === tier ? 'true' : 'false',
          'aria-pressed': seats === tier ? 'true' : 'false',
          disabled: busy,
          onClick: () => choose(tier),
        }, String(tier))
        const extras = EXTRA_TIERS.filter((tier) => tier > 5)

        return React.createElement('div', { className: 'dsh-dm-seats' },
          React.createElement('span', { className: 'dsh-dm-seats-label' }, '席位'),
          React.createElement('div', { className: 'dsh-dm-tiers' }, TIERS.map(tierButton)),
          React.createElement('div', { className: 'dsh-dm-tiers dsh-dm-tiers-extra' }, extras.map(tierButton)),
        )
      }

      function SwitchRow(props) {
        ensureStyle()
        const state = useDiscuss(props)
        record('switch-render', { sessionId: String(props.sessionId || '') })
        const desc = '开启后，新任务里写下的命令会先由多位专家分头研究会诊，给出目标理解、盲区与推荐做法；' +
          '你回复"开始"后才执行。席位越多覆盖越广、也越慢越贵。也可用 /pc <命令> 做单次会诊。'
        return React.createElement('div', null,
          React.createElement('div', { className: 'dsh-dm-row' },
            React.createElement('span', { className: 'dsh-dm-label' },
              React.createElement('span', { className: 'dsh-dm-text' }, '启用命令会诊模式'),
              React.createElement('button', {
                type: 'button', className: 'dsh-dm-info', title: '说明',
                'aria-label': '关于命令会诊模式',
                onClick: () => state.setShowInfo(!state.showInfo),
              }, INFO_ICON),
            ),
            React.createElement('button', {
              type: 'button', role: 'switch', className: 'dsh-dm-switch',
              'aria-checked': state.on ? 'true' : 'false',
              'aria-label': '启用命令会诊模式',
              onClick: state.toggle,
            }, React.createElement('span', { className: 'dsh-dm-thumb' })),
          ),
          state.showInfo ? React.createElement('div', { className: 'dsh-dm-desc' }, desc) : null,
          React.createElement(SeatsRow, { state }),
          state.error ? React.createElement('div', { className: 'dsh-dm-error' }, state.error) : null,
        )
      }

      function Chip(props) {
        ensureStyle()
        const state = useDiscuss(props)
        record('chip-render', { sessionId: String(props.sessionId || '') })
        return React.createElement('button', {
          type: 'button', className: 'dsh-dm-chip',
          'data-on': state.on ? 'true' : 'false',
          'aria-pressed': state.on ? 'true' : 'false',
          title: state.on ? `命令会诊模式已开启（${state.seats} 席，点击关闭）` : '开启命令会诊模式：命令先会诊，你确认后再执行',
          disabled: state.busy,
          onClick: state.toggle,
        },
          React.createElement('span', { className: 'dsh-dm-dot' }),
          React.createElement('span', null, state.on ? `会诊·${state.seats}` : '会诊'),
        )
      }

      function Probe() {
        record('probe-render', {})
        return null
      }

      return {
        inject: ['slots'],
        apply(ctx) {
          try { window.localStorage.setItem('dsh-dm:boot', VERSION) } catch { /* ignore */ }
          try {
            if (typeof window !== 'undefined' && !window.__dshDmErrHook) {
              window.__dshDmErrHook = true
              window.addEventListener('error', (e) => record('window-error', { message: String((e && e.message) || e) }))
              window.addEventListener('unhandledrejection', (e) => record('unhandled-rejection', { message: String((e && e.reason && e.reason.message) || (e && e.reason) || e) }))
            }
          } catch { /* ignore */ }
          record('apply', {})
          const register = (slotName, id, order, component) => {
            try {
              ctx.slots.inject(slotName, () => ctx.slots.register({ name: slotName, id, order }, component))
              record('register-ok', { slotName, id })
            } catch (cause) {
              record('register-error', { slotName, id, message: (cause && cause.message) || String(cause) })
            }
          }
          register('conversation.input.model.options', 'dm-switch-v18', 20, SwitchRow)
          register('conversation.input.left', 'dm-chip-v18', 30, Chip)
        },
      }
    },
  })
})()
