/**
 * Trae CN in-app authorization — Client half.
 *
 * FOUR TABS, because four different jobs were stacked in one column:
 *   账号管理  authorization + the account table + the pool
 *   模型管理  the catalog as a table, with per-model enable
 *   自动化    the two opt-in switches (auto check-in, image generation)
 *   用量       balances and per-account check-in state
 *
 * A single column made "where do I add an account" a scroll past 90 model rows
 * and a usage list — the page's job is to answer one question at a time.
 *
 * WHY NO HARNESS CLIENT PACKAGE IS IMPORTED
 * `@deepseek-ai/dsh-client-ui-primitives` changes without notice, and a throwing
 * component blanks the slot entry. Controls here are plain elements styled from
 * `--dsw-alias-*` theme tokens.
 *
 * THE TOKENS ARE CHOSEN FOR BOTH THEMES
 * `--dsw-alias-brand-primary` is near-black in light and near-WHITE in dark, so
 * the primary button fills with `--dsw-alias-button-primary-fill` and labels with
 * `--dsw-alias-label-primary-foreground` (a matched pair). `bg-layer-1/2/3` are
 * all `#fff` in light, so light-mode separation comes from borders.
 */
window.__ModuleLoader__.load({
  id: 'dsh-trae-suite',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    /** The slot id this page registers under; the nav glyph reuses it. */
    const SECTION_ID = 'dsh-trae-suite'
    /** Route prefix owned by the Host half. */
    const API = '/plugins/dsh-trae-suite'
    /** How often the page asks the Host what happened. */
    const POLL_MS = 1500
    /** How long the "copied" acknowledgement stays up. */
    const COPIED_MS = 4000
    /** The four tabs. */
    const TABS = ['accounts', 'models', 'automation', 'usage']

    const CSS = `
.tca-page{display:flex;flex-direction:column;gap:14px;font:14px/1.6 inherit;color:var(--dsw-alias-label-primary)}
.tca-head{display:flex;flex-direction:column;gap:4px}
.tca-title{font-size:15px;line-height:22px;font-weight:600;margin:0}
.tca-sub{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.tca-tabs{display:flex;gap:2px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.tca-tab{font:inherit;font-size:13px;line-height:1.4;border:none;background:transparent;color:var(--dsw-alias-label-secondary);padding:8px 14px;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px}
.tca-tab:hover{color:var(--dsw-alias-label-primary)}
.tca-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color);outline-offset:2px}
.tca-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);font-weight:600;border-bottom-color:var(--dsw-alias-brand-primary-new-colorprimary-new-color)}
.tca-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-lg,12px);padding:16px;display:flex;flex-direction:column;gap:12px}
.tca-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.tca-btn{font:inherit;font-size:13px;line-height:1.4;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:6px;padding:6px 14px;cursor:pointer}
.tca-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.tca-btn:disabled{opacity:.5;cursor:not-allowed}
.tca-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color);outline-offset:2px}
.tca-btn-primary{background:var(--dsw-alias-button-primary-fill);border-color:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.tca-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);border-color:var(--dsw-alias-button-primary-hover)}
.tca-btn-sm{padding:3px 9px;font-size:12px}
.tca-link{width:100%;box-sizing:border-box;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;padding:9px 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);resize:vertical}
.tca-link:focus-visible{outline:2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color);outline-offset:2px}
.tca-input{font:inherit;font-size:13px;padding:5px 9px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);min-width:180px}
.tca-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color);outline-offset:2px}
.tca-msg{white-space:pre-wrap;border-left:3px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color);padding:9px 13px;background:var(--dsw-alias-interactive-bg-hover);border-radius:0 6px 6px 0;font-size:13px}
.tca-msg-error{border-left-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.tca-pending{border:1px solid var(--dsw-alias-state-warn-primary);border-radius:8px;padding:14px;display:flex;flex-direction:column;gap:10px;background:var(--dsw-alias-interactive-bg-hover)}
.tca-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.tca-pending-name{font-size:16px;line-height:24px;font-weight:600;overflow-wrap:anywhere;margin:0}
.tca-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.tca-mono{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere;color:var(--dsw-alias-label-tertiary);margin:0}
.tca-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);margin:0}
.tca-warn{font-size:13px;line-height:1.5;color:var(--dsw-alias-state-warn-primary);margin:0}
.tca-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);margin-right:6px;vertical-align:1px}
.tca-dot-live{background:var(--dsw-alias-state-success-primary)}
.tca-dot-warn{background:var(--dsw-alias-state-warn-primary)}
.tca-copy-ok{color:var(--dsw-alias-label-primary);font-size:12px}
.tca-table-wrap{overflow-x:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px}
.tca-table{border-collapse:separate;border-spacing:0;width:100%;font-size:13px}
.tca-table th{text-align:left;font-weight:600;font-size:12px;color:var(--dsw-alias-label-tertiary);padding:8px 12px;border-bottom:1px solid var(--dsw-alias-border-l2);white-space:nowrap;background:var(--dsw-alias-bg-layer-2)}
.tca-table th:first-child{border-top-left-radius:8px}
.tca-table th:last-child{border-top-right-radius:8px}
.tca-table td{padding:9px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);vertical-align:middle}
.tca-table tbody tr:hover td{background:var(--dsw-alias-interactive-bg-hover)}
.tca-table tbody tr:last-child td{border-bottom:none}
.tca-table tbody tr:last-child td:first-child{border-bottom-left-radius:8px}
.tca-table tbody tr:last-child td:last-child{border-bottom-right-radius:8px}
.tca-table .tca-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.tca-table .tca-id{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.tca-cell-main{font-weight:500}
.tca-cell-sub{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.tca-name-cell{display:flex;flex-direction:column;gap:1px;min-width:0}
.tca-name-cell .tca-cell-main{overflow-wrap:anywhere}
.tca-badge{display:inline-flex;align-items:center;font-size:11px;line-height:16px;padding:1px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.tca-badge-ok{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}
.tca-badge-off{color:var(--dsw-alias-label-tertiary)}
.tca-credit{font-weight:600;font-variant-numeric:tabular-nums}
.tca-credit-sub{display:block;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary);font-weight:400;white-space:nowrap}
.tca-check{display:flex;align-items:center;gap:8px;cursor:pointer}
.tca-check input{flex:none;margin:0}
.tca-actions{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.tca-filter{min-width:200px}
.tca-models{max-height:420px;overflow-y:auto}
.tca-accounts{max-height:400px;overflow-y:auto}
.tca-empty{padding:14px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:13px}
`

    /** The Host origin this page was served from, as a request path base. */
    function apiUrl(path) {
      const base = globalThis.document?.baseURI
      if (!base) return path
      try {
        const url = new URL(path.replace(/^\/+/u, ''), base)
        return `${url.pathname}${url.search}`
      } catch {
        return path
      }
    }

    /** One API call; throws the Host's own safe message on failure. */
    async function call(path, method = 'GET', payload) {
      const response = await fetch(apiUrl(`${API}/${path}`), {
        method,
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json',
          ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      })
      let body
      try {
        body = await response.json()
      } catch {
        throw new Error(`本机接口没有返回 JSON（HTTP ${response.status}）。`)
      }
      if (!response.ok) throw new Error(body?.error || `请求未完成（HTTP ${response.status}）。`)
      return body
    }

    /** A localized timestamp, or a dash when there is none. */
    function when(ms, locale) {
      if (!ms) return '—'
      try {
        return new Date(ms).toLocaleString(locale || undefined)
      } catch {
        return '—'
      }
    }

    /** `m:ss` remaining, floored at zero. */
    function remaining(deadline, now) {
      if (!deadline) return ''
      const seconds = Math.max(0, Math.round((deadline - now) / 1000))
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
    }

    /** A compact number for credit balances. */
    function credits(n) {
      if (typeof n !== 'number' || !Number.isFinite(n)) return '—'
      return Math.round(n).toLocaleString()
    }

    /** A token count: exact for small numbers, compact above ten thousand. */
    function tokenCount(n) {
      if (typeof n !== 'number' || !Number.isFinite(n)) return '—'
      if (n < 10_000) return String(Math.round(n))
      if (n < 1_000_000) return `${(n / 1000).toFixed(n < 100_000 ? 1 : 0)}k`
      return `${(n / 1_000_000).toFixed(2)}M`
    }

    /**
     * The token cell: total, with input/output on a second line when there is
     * room. "3.2k" alone does not tell a user whether the prompt or the answer
     * grew, which is the first thing they ask when the bill looks high.
     */
    function tokensText(tokens) {
      if (tokens === undefined || tokens.total === undefined) return '—'
      const total = tokenCount(tokens.total)
      if (tokens.requests === undefined || tokens.requests === 0) return total
      return `${total} (${tokens.requests})`
    }

    /**
     * The check-in cell for one account.
     *
     * States, in the order they matter:
     *   checkedIn       this account claimed today
     *   didCheckedIn    this DEVICE used today's allowance (another account)
     *   enabled false   the account is not offered check-in
     *   otherwise       claimable
     * A claim is offered only in the last case, and only when a handler exists.
     */
    function checkinCell(t, checkin, accountId, onClaim, busy) {
      // A BADGE per state, not a sentence: four rows of grey prose read as noise,
      // while a green "已签到" pill is scannable at a glance.
      if (checkin === undefined) return h('span', { className: 'tca-badge tca-badge-off' }, '—')
      if (checkin.checkedIn === true) return h('span', { className: 'tca-badge tca-badge-ok' }, t('checkinAlready'))
      if (checkin.didCheckedIn === true) return h('span', { className: 'tca-badge tca-badge-off' }, t('checkinDeviceDone'))
      if (checkin.enabled === false) return h('span', { className: 'tca-badge tca-badge-off' }, t('checkinOff'))
      return h(
        'div',
        { className: 'tca-actions' },
        h('span', { className: 'tca-badge tca-badge-ok' }, t('checkinReady')),
        onClaim === undefined
          ? null
          : h(
              'button',
              { className: 'tca-btn tca-btn-sm', onClick: () => onClaim(accountId), disabled: busy === true },
              t('checkinClaim'),
            ),
      )
    }

    /** The copy-fallback hint, with this platform's own modifier key. */
    function copyHint(t) {
      let mac = false
      try {
        mac = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '')
      } catch {}
      return t(mac ? 'copyManualMac' : 'copyManual')
    }

    /** A small table with a header row, used by every list on the page. */
    function Table({ columns, children, className }) {
      return h(
        'div',
        { className: `tca-table-wrap ${className ?? ''}`.trim() },
        h(
          'table',
          { className: 'tca-table' },
          h('thead', null, h('tr', null, columns.map((col) => h('th', { key: col.key, className: col.className ?? '' }, col.label)))),
          h('tbody', null, children),
        ),
      )
    }

    function Page(props) {
      const t = props.t ?? ((key) => key)
      const locale = props.locale
      const [tab, setTab] = useState('accounts')
      const [status, setStatus] = useState(undefined)
      const [link, setLink] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [copied, setCopied] = useState('')
      const [now, setNow] = useState(Date.now())
      const [refreshing, setRefreshing] = useState(false)
      /** The settings document: catalog + pool + flags. */
      const [settings, setSettings] = useState(undefined)
      /** Per-account usage + check-in state, read on demand. */
      const [usage, setUsage] = useState(undefined)
      const [notice, setNotice] = useState('')
      /** The model table's filter text and the "only enabled" switch. */
      const [query, setQuery] = useState('')
      const [onlyEnabled, setOnlyEnabled] = useState(false)
      /** Per-row in-flight action, so one row's button spins alone. */
      const [pendingRow, setPendingRow] = useState('')
      const linkRef = useRef(null)
      /** Set while this page has a write in flight, so a poll cannot overwrite it. */
      const writing = useRef(false)

      /**
       * Poll the Host.
       *
       * The callback arrives on the Host from a different tab, so there is no
       * event this page can subscribe to; a short poll is the honest mechanism.
       * It never clears `error`: a failed press and a successful status read are
       * unrelated facts, and letting the poll erase the failure made every error
       * last about one second.
       */
      const refresh = useCallback(async () => {
        if (writing.current) return
        try {
          const next = await call('status')
          if (!writing.current) setStatus(next)
        } catch (cause) {
          setError(cause.message || String(cause))
        }
      }, [])

      /** Load the settings document (catalog + pool + flags). */
      const loadSettings = useCallback(async () => {
        try {
          setSettings(await call('settings'))
        } catch (cause) {
          setNotice(cause.message || String(cause))
        }
      }, [])

      useEffect(() => {
        void loadSettings()
      }, [loadSettings])

      useEffect(() => {
        let alive = true
        let timer
        const tick = async () => {
          await refresh()
          if (alive) timer = setTimeout(tick, POLL_MS)
        }
        tick()
        return () => {
          alive = false
          if (timer !== undefined) clearTimeout(timer)
        }
      }, [refresh])

      const live = status?.live === true
      const pending = status?.pending
      useEffect(() => {
        if (!live) return undefined
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [live])

      useEffect(() => {
        if (copied === '') return undefined
        const timer = setTimeout(() => setCopied(''), COPIED_MS)
        return () => clearTimeout(timer)
      }, [copied])

      /** Run one write, keeping the poll off its back and reporting its failure. */
      const write = async (path, after) => {
        writing.current = true
        setBusy(true)
        setError('')
        try {
          await call(path, 'POST')
          await after?.()
        } catch (cause) {
          setError(cause.message || String(cause))
        } finally {
          writing.current = false
          setBusy(false)
        }
      }

      const start = async () => {
        const ask = globalThis.confirm
        if (link && typeof ask === 'function' && !ask(t('confirmRegenerate'))) return
        writing.current = true
        setBusy(true)
        setError('')
        setCopied('')
        try {
          const started = await call('start', 'POST')
          setLink(started.url)
          setStatus(await call('status'))
        } catch (cause) {
          setError(cause.message || String(cause))
        } finally {
          writing.current = false
          setBusy(false)
        }
      }

      const copy = async () => {
        if (!link) return
        try {
          await navigator.clipboard.writeText(link)
          setCopied(t('copied'))
        } catch {
          const node = linkRef.current
          node?.focus?.()
          node?.select?.()
          setCopied(copyHint(t))
        }
      }

      const save = () => write('save', async () => {
        setLink('')
        setStatus(await call('status'))
        await loadSettings()
      })

      const cancel = () => write('cancel', async () => {
        setLink('')
        setStatus(await call('status'))
      })

      const refreshModels = async () => {
        setRefreshing(true)
        setError('')
        try {
          const result = await call('refresh-models', 'POST')
          setStatus(await call('status'))
          await loadSettings()
          if (Array.isArray(result.failures) && result.failures.length > 0)
            setError(t('refreshPartial', { count: result.models, failed: result.failures.length }))
        } catch (cause) {
          setError(cause.message || String(cause))
        } finally {
          setRefreshing(false)
        }
      }

      /** Send one settings change and re-read the document. */
      const act = async (body) => {
        setError('')
        setNotice('')
        try {
          await call('settings/action', 'POST', body)
          await loadSettings()
        } catch (cause) {
          setError(cause.message || String(cause))
        }
      }

      const loadUsage = async () => {
        setNotice('')
        try {
          setUsage(await call('usage'))
        } catch (cause) {
          setError(cause.message || String(cause))
        }
      }

      /**
       * Test one account with a real chat turn.
       *
       * The outcome is shown as its own line under the account name (with the
       * elapsed time), NOT as the global error banner: two accounts failing at
       * once would otherwise overwrite each other's reason.
       */
      const testAccount = async (accountId) => {
        setError('')
        setNotice('')
        setPendingRow(accountId)
        try {
          const result = await call('settings/action', 'POST', { action: 'test', accountId })
          if (result.tested === true) setNotice(t('testPassed', { seconds: Math.max(1, Math.round((result.elapsedMs ?? 0) / 1000)) }))
          else setNotice(t('testFailed', { message: result.message ?? '?' }))
          await loadSettings()
        } catch (cause) {
          setError(cause.message || String(cause))
        } finally {
          setPendingRow('')
        }
      }

      const claim = async (accountId) => {
        setNotice('')
        setError('')
        setPendingRow(accountId)
        try {
          const result = await call('checkin', 'POST', { accountId })
          if (result.claimed === true) setNotice(t('checkinDone'))
          else if (result.code === 9095) setNotice(t('checkinAlready'))
          else setNotice(t('checkinRefused', { message: result.message || result.code }))
          await loadUsage()
        } catch (cause) {
          setError(cause.message || String(cause))
        } finally {
          setPendingRow('')
        }
      }

      const toggleModel = (id) => act({ action: 'models', kind: 'toggle', id })
      const resetModels = () => act({ action: 'models', kind: 'reset' })
      /** Add or remove one account from the pool's members. */
      const toggleMember = (accountId) => {
        const listed = settings?.pool?.memberAccountIds ?? []
        const next = listed.includes(accountId) ? listed.filter((id) => id !== accountId) : [...listed, accountId]
        return act({ action: 'pool', memberAccountIds: next })
      }

      //#region derived
      /** The line under the buttons: a translated code, or the Host's own text. */
      const message = (() => {
        if (error !== '') return { text: error, isError: true }
        if (status === undefined) return null
        const key = status.messageKey
        const params = status.messageParams ?? {}
        if (key === 'savedAdded' || key === 'savedUpdated') return { text: t(key, params), isError: false }
        if (key === 'waiting' || key === 'pending' || key === 'ready' || key === 'cancelled' || key === 'verifying')
          return { text: t(key), isError: false }
        return { text: status.message, isError: false }
      })()

      const expired = status?.expired === true
      const linkLost = live && link === ''
      const showLink = link !== '' && live && (pending === null || pending === undefined)
      const saving = busy || status?.saving === true
      const accountRows = settings?.accounts ?? status?.accounts ?? []
      const loaded = status !== undefined
      const models = status?.models ?? 0
      const catalogRows = settings?.models?.rows ?? []
      const offeredCount = settings?.offeredCount ?? 0

      /** The catalog after the page's own text filter. */
      const visibleModels = catalogRows.filter((row) => {
        if (onlyEnabled && row.offered !== true) return false
        if (query.trim() === '') return true
        const needle = query.trim().toLowerCase()
        return row.name.toLowerCase().includes(needle) || row.id.toLowerCase().includes(needle)
      })
      //#endregion

      const tabButton = (id, label) =>
        h(
          'button',
          {
            key: id,
            className: 'tca-tab',
            role: 'tab',
            id: `tca-tab-${id}`,
            'aria-selected': tab === id ? 'true' : 'false',
            'aria-controls': `tca-panel-${id}`,
            tabIndex: tab === id ? 0 : -1,
            onClick: () => setTab(id),
            onKeyDown: (event) => {
              // Left/Right moves between tabs: a tablist that only responds to
              // clicks strands keyboard users.
              if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
              const at = TABS.indexOf(tab)
              const next = TABS[(at + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length]
              setTab(next)
            },
          },
          label,
        )

      //#region header + authorization
      const header = h(
        'div',
        { className: 'tca-page' },
        h(
          'div',
          { className: 'tca-head' },
          h('h2', { className: 'tca-title' }, t('title')),
          h('p', { className: 'tca-sub' }, t('subtitle')),
        ),

        // The authorization flow stays visible on every tab: it is the one thing
        // every tab depends on, and hiding it behind a tab hid its result.
        h('div', { className: 'tca-card' }, [
          h(
            'div',
            { className: 'tca-row' },
            h(
              'button',
              { className: 'tca-btn tca-btn-primary', onClick: start, disabled: busy || (pending !== null && pending !== undefined) },
              live ? t('regenerate') : t('generate'),
            ),
            live || expired ? h('button', { className: 'tca-btn', onClick: cancel, disabled: busy }, t('cancel')) : null,
            h(
              'span',
              { className: 'tca-note' },
              h('span', { className: expired ? 'tca-dot tca-dot-warn' : live ? 'tca-dot tca-dot-live' : 'tca-dot' }),
              expired ? t('expired') : live ? `${t('waiting')} · ${t('remaining')} ${remaining(status?.deadline, now)}` : t('idle'),
            ),
          ),

          showLink
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, [
                h('span', { className: 'tca-label', id: 'tca-link-label' }, t('linkLabel')),
                h('textarea', {
                  className: 'tca-link',
                  readOnly: true,
                  rows: 4,
                  ref: linkRef,
                  value: link,
                  spellCheck: false,
                  autoComplete: 'off',
                  'aria-labelledby': 'tca-link-label',
                }),
                h(
                  'div',
                  { className: 'tca-row' },
                  h('button', { className: 'tca-btn', onClick: copy }, t('copy')),
                  copied !== '' ? h('span', { className: 'tca-copy-ok', role: 'status' }, copied) : null,
                ),
                h('p', { className: 'tca-note' }, t('linkHint')),
              ])
            : null,

          linkLost ? h('div', { className: 'tca-msg' }, t('linkLost')) : null,

          message !== null
            ? h(
                'div',
                { className: message.isError ? 'tca-msg tca-msg-error' : 'tca-msg', role: 'status', 'aria-live': 'polite' },
                message.text,
              )
            : null,

          pending
            ? h('div', { className: 'tca-pending', role: 'status', 'aria-live': 'polite' }, [
                h('span', { className: 'tca-label' }, t('verified')),
                h('p', { className: 'tca-pending-name' }, pending.accountName),
                h('p', { className: 'tca-note' }, `UID ${pending.userId} · ${t('expires')} ${when(pending.expiresAtMs, locale)}`),
                h('p', { className: 'tca-warn' }, t('confirmHint')),
                h(
                  'div',
                  { className: 'tca-row' },
                  h('button', { className: 'tca-btn tca-btn-primary', onClick: save, disabled: saving }, saving ? t('saving') : t('save')),
                  h('button', { className: 'tca-btn', onClick: cancel, disabled: busy }, t('discard')),
                ),
              ])
            : null,
        ]),

        h(
          'div',
          { className: 'tca-tabs', role: 'tablist', 'aria-label': t('tabsLabel') },
          TABS.map((id) => tabButton(id, t(`tab_${id}`))),
        ),
      )
      //#endregion

      //#region tab: accounts
      const accountsTab = h(
        'div',
        { role: 'tabpanel', id: 'tca-panel-accounts', 'aria-labelledby': 'tca-tab-accounts', className: 'tca-page' },
        // The pool card first: it decides which account serves, so it belongs
        // above the table rather than after it.
        h('div', { className: 'tca-card' }, [
          h(
            'div',
            { className: 'tca-row' },
            h('span', { className: 'tca-label' }, t('poolTitle')),
            h(
              'label',
              { className: 'tca-check' },
              h('input', {
                type: 'checkbox',
                checked: settings?.pool?.enabled === true,
                onChange: () => act({ action: 'pool', enabled: settings?.pool?.enabled !== true }),
                disabled: busy || settings === undefined,
              }),
              h('span', null, t('poolEnable')),
            ),
            h('span', { className: 'tca-note' }, settings?.pool?.enabled === true ? t('poolEnabledNote') : t('poolDisabledNote')),
          ),
          h(
            'label',
            { className: 'tca-check' },
            h('input', {
              type: 'checkbox',
              checked: settings?.pool?.autoSelect !== false,
              onChange: () => act({ action: 'pool', autoSelect: settings?.pool?.autoSelect === false }),
              disabled: busy || settings === undefined || settings?.pool?.enabled !== true,
            }),
            h('span', null, t('poolAutoSelect')),
          ),
          h('p', { className: 'tca-note' }, t('poolHint')),
        ]),

        h('div', { className: 'tca-card' }, [
          h(
            'div',
            { className: 'tca-row' },
            h('span', { className: 'tca-label', id: 'tca-accounts-label' }, t('accountsTitle')),
            h('span', { className: 'tca-note' }, t('accountsCount', { count: accountRows.length })),
          ),
          // Only assert what was read: before the first answer the page knows
          // nothing about the file, and "no accounts" would be a claim.
          !loaded
            ? h('p', { className: 'tca-note' }, t('loading'))
            : accountRows.length === 0
              ? h('p', { className: 'tca-note' }, t('noAccounts'))
              : h(
                  'div',
                  { className: 'tca-table-wrap tca-accounts', 'aria-labelledby': 'tca-accounts-label' },
                  h(
                    'table',
                    { className: 'tca-table' },
                    h(
                      'thead',
                      null,
                        h(
                          'tr',
                          null,
                          h('th', null, t('colAccount')),
                          h('th', null, t('poolMembers')),
                          h('th', { className: 'tca-num' }, t('colCredits')),
                          h('th', null, t('colCheckin')),
                          h('th', { className: 'tca-num' }, t('colTokens')),
                          h('th', null, t('colTest')),
                          h('th', { className: 'tca-num' }, t('colExpiry')),
                        ),
                    ),
                    h(
                      'tbody',
                      null,
                      accountRows.map(
                        (account) =>
                          h(
                            'tr',
                            { key: account.accountId },
                              h(
                                'td',
                                null,
                                // The name with its UID on a second line: several
                                // accounts can share a display name, and the UID is
                                // what the authorization confirm step asked the user
                                // to check, so the table shows the same identity.
                                h(
                                  'div',
                                  { className: 'tca-name-cell' },
                                  h('span', { className: 'tca-cell-main' }, account.accountName),
                                  account.userId ? h('span', { className: 'tca-cell-sub' }, `UID ${account.userId}`) : null,
                                ),
                                /**
                                 * The last test's outcome and WHEN it ran, under the
                                 * name where the account's story lives. A green badge
                                 * from last week is not the same fact as one from a
                                 * minute ago, so the time is part of the evidence.
                                 */
                                account.probe !== undefined
                                  ? h(
                                      'div',
                                      { className: 'tca-actions' },
                                      account.probe.ok === true
                                        ? h('span', { className: 'tca-badge tca-badge-ok' }, t('probeOk'))
                                        : h('span', { className: 'tca-badge tca-badge-off', title: account.probe.message ?? '' }, t('probeFailed')),
                                      h('span', { className: 'tca-cell-sub' }, when(account.probe.atMs, locale)),
                                    )
                                  : null,
                                // A reason the account cannot serve right now, if the
                                // pool recorded one. The names are the Host's own
                                // (`excluded`, `retryAtMs`).
                                account.excluded !== undefined
                                  ? h(
                                      'div',
                                      { className: 'tca-warn' },
                                      account.excluded === 'credential-rejected'
                                        ? t('excludedRejected')
                                        : t('excludedTemporary', { kind: account.excluded }),
                                    )
                                  : null,
                              ),
                            h(
                              'td',
                              null,
                              h('input', {
                                type: 'checkbox',
                                checked: account.inPool === true,
                                onChange: () => toggleMember(account.accountId),
                                disabled: busy,
                                'aria-label': `${t('poolMembers')} ${account.accountName}`,
                              }),
                            ),
                            // The CREDITS are here, where the account is: the
                            // question "how much is left on this account" belongs
                            // next to its name, not behind another tab.
                            h(
                              'td',
                              { className: 'tca-num' },
                                account.credits !== undefined
                                  ? // The total is the headline; the general/Work split
                                    // rides underneath, because that split is what
                                    // decides which models an account can actually run.
                                    h('span', { className: 'tca-credit' }, credits(account.credits.total), h('span', { className: 'tca-credit-sub' }, t('creditSplit', { general: credits(account.credits.generalAvailable), work: credits(account.credits.workAvailable) })))
                                  : account.liveError !== undefined
                                    ? h('span', { className: 'tca-note', title: account.liveError }, '—')
                                    : '…',
                            ),
                            h(
                              'td',
                              null,
                              checkinCell(t, account.checkin, account.accountId, claim, busy || pendingRow === account.accountId),
                            ),
                            h(
                              'td',
                              { className: 'tca-num' },
                              // "—" here is honest but cold: say WHY there is no
                              // count yet, so an empty column does not read as a
                              // broken meter.
                              account.tokens !== undefined
                                ? tokensText(account.tokens)
                                : h('span', { className: 'tca-cell-sub' }, t('noTokensYet')),
                            ),
                            h(
                              'td',
                              null,
                              h(
                                'button',
                                {
                                  className: 'tca-btn tca-btn-sm',
                                  onClick: () => testAccount(account.accountId),
                                  disabled: busy || pendingRow === account.accountId,
                                  'aria-label': `${t('colTest')} ${account.accountName}`,
                                },
                                pendingRow === account.accountId ? t('testing') : t('colTest'),
                              ),
                            ),
                            h('td', { className: 'tca-num' }, when(account.expiresAtMs, locale)),
                          ),
                      ),
                    ),
                  ),
                ),
          h('p', { className: 'tca-note' }, t('accountsHint')),
          h('p', { className: 'tca-mono' }, status?.authFile ?? '…'),
        ]),
      )
      //#endregion

      //#region tab: models
      const modelsTab = h(
        'div',
        { role: 'tabpanel', id: 'tca-panel-models', 'aria-labelledby': 'tca-tab-models', className: 'tca-page' },
        h('div', { className: 'tca-card' }, [
          h(
            'div',
            { className: 'tca-row' },
            h('span', { className: 'tca-label' }, t('modelsTitle')),
            h('span', { className: 'tca-note' }, t('modelsCount', { offered: offeredCount, total: catalogRows.length })),
            h('button', { className: 'tca-btn', onClick: resetModels, disabled: busy }, t('modelsReset')),
            h('button', { className: 'tca-btn', onClick: refreshModels, disabled: busy || saving }, refreshing ? t('refreshing') : t('refreshModels')),
          ),
          h(
            'div',
            { className: 'tca-row' },
            h('input', {
              className: 'tca-input tca-filter',
              type: 'search',
              placeholder: t('modelsFilter'),
              value: query,
              onChange: (event) => setQuery(event.target.value),
              'aria-label': t('modelsFilter'),
            }),
            h(
              'label',
              { className: 'tca-check' },
              h('input', {
                type: 'checkbox',
                checked: onlyEnabled,
                onChange: () => setOnlyEnabled((value) => !value),
              }),
              h('span', { className: 'tca-note' }, t('modelsOnlyEnabled')),
            ),
            h('span', { className: 'tca-note' }, t('modelsShown', { shown: visibleModels.length })),
          ),
          settings === undefined
            ? h('p', { className: 'tca-note' }, t('loading'))
            : catalogRows.length === 0
              ? h('p', { className: 'tca-note' }, t('modelsEmpty'))
              : h(
                  Table,
                  {
                    className: 'tca-models',
                    columns: [
                      { key: 'on', label: t('colEnabled') },
                      { key: 'name', label: t('colModel') },
                      { key: 'id', label: t('colId') },
                      { key: 'window', label: t('colContext'), className: 'tca-num' },
                      { key: 'rate', label: t('colRate'), className: 'tca-num' },
                    ],
                  },
                  visibleModels.map((row) =>
                    h(
                      'tr',
                      { key: row.id },
                      h(
                        'td',
                        null,
                        h('input', {
                          type: 'checkbox',
                          checked: row.offered === true,
                          onChange: () => toggleModel(row.id),
                          'aria-label': `${t('colEnabled')} ${row.name}`,
                        }),
                      ),
                      h('td', null, row.name),
                      h('td', { className: 'tca-id' }, row.id),
                      h('td', { className: 'tca-num' }, row.contextWindow !== undefined ? `${Math.round(row.contextWindow / 1000)}k` : '—'),
                      h('td', { className: 'tca-num' }, row.creditMultiplier !== undefined ? `×${row.creditMultiplier}` : '—'),
                    ),
                  ),
                ),
          h('p', { className: 'tca-note' }, t('modelsHint')),
        ]),
      )
      //#endregion

      //#region tab: automation
      const automationTab = h(
        'div',
        { role: 'tabpanel', id: 'tca-panel-automation', 'aria-labelledby': 'tca-tab-automation', className: 'tca-page' },
        h('div', { className: 'tca-card' }, [
          h('span', { className: 'tca-label' }, t('flagsTitle')),
          h(
            'label',
            { className: 'tca-check' },
            h('input', {
              type: 'checkbox',
              checked: settings?.flags?.autoCheckin === true,
              onChange: () => act({ action: 'flag', name: 'autoCheckin', value: settings?.flags?.autoCheckin !== true }),
              disabled: busy || settings === undefined,
            }),
            h('span', null, t('flagAutoCheckin')),
          ),
          h('p', { className: 'tca-note' }, t('flagAutoCheckinHint')),
          h(
            'label',
            { className: 'tca-check' },
            h('input', {
              type: 'checkbox',
              checked: settings?.flags?.drawImageEnabled === true,
              onChange: () => act({ action: 'flag', name: 'drawImageEnabled', value: settings?.flags?.drawImageEnabled !== true }),
              disabled: busy || settings === undefined,
            }),
            h('span', null, t('flagDrawImage')),
          ),
          h('p', { className: 'tca-note' }, t('flagDrawImageHint')),
          h(
            'label',
            { className: 'tca-check' },
            h('input', {
              type: 'checkbox',
              checked: settings?.pool?.enabled === true,
              onChange: () => act({ action: 'pool', enabled: settings?.pool?.enabled !== true }),
              disabled: busy || settings === undefined,
            }),
            h('span', null, t('poolTitle')),
          ),
          h('p', { className: 'tca-note' }, t('poolHint')),
        ]),
      )
      //#endregion

      //#region tab: usage
      const usageTab = h(
        'div',
        { role: 'tabpanel', id: 'tca-panel-usage', 'aria-labelledby': 'tca-tab-usage', className: 'tca-page' },
        h('div', { className: 'tca-card' }, [
          h(
            'div',
            { className: 'tca-row' },
            h('span', { className: 'tca-label' }, t('tokensTitle')),
            h('button', { className: 'tca-btn', onClick: loadUsage, disabled: busy }, usage === undefined ? t('usageLoad') : t('usageReload')),
          ),
          notice !== '' ? h('div', { className: 'tca-msg', role: 'status', 'aria-live': 'polite' }, notice) : null,
          usage === undefined
            ? h('p', { className: 'tca-note' }, t('usageNotLoaded'))
            : usage.accounts.length === 0
              ? h('p', { className: 'tca-note' }, t('usageNoAccounts'))
              : h(
                  Table,
                  {
                    columns: [
                      { key: 'account', label: t('colAccount') },
                      { key: 'input', label: t('colInput'), className: 'tca-num' },
                      { key: 'output', label: t('colOutput'), className: 'tca-num' },
                      { key: 'reasoning', label: t('colReasoning'), className: 'tca-num' },
                      { key: 'total', label: t('colTotalTokens'), className: 'tca-num' },
                      { key: 'today', label: t('colToday'), className: 'tca-num' },
                      { key: 'requests', label: t('colRequests'), className: 'tca-num' },
                    ],
                  },
                  usage.accounts.map((row) =>
                    h(
                      'tr',
                      { key: row.accountId },
                      h('td', null, row.accountName),
                      h('td', { className: 'tca-num' }, row.tokens !== undefined ? tokenCount(row.tokens.input) : '—'),
                      h('td', { className: 'tca-num' }, row.tokens !== undefined ? tokenCount(row.tokens.output) : '—'),
                      h('td', { className: 'tca-num' }, row.tokens !== undefined ? tokenCount(row.tokens.reasoning) : '—'),
                      h('td', { className: 'tca-num' }, row.tokens !== undefined ? tokenCount(row.tokens.total) : '—'),
                      h('td', { className: 'tca-num' }, row.tokens !== undefined ? tokenCount(row.tokens.today?.total ?? 0) : '—'),
                      h('td', { className: 'tca-num' }, row.tokens !== undefined ? String(row.tokens.requests ?? 0) : '—'),
                    ),
                  ),
                ),
          h('p', { className: 'tca-note' }, t('tokensHint')),
        ]),
      )
      //#endregion

      return h(
        'div',
        { className: 'tca-root' },
        header,
        tab === 'accounts' ? accountsTab : tab === 'models' ? modelsTab : tab === 'automation' ? automationTab : usageTab,
      )
    }

    /** The nav glyph, drawn in the theme's own text color. */
    function Glyph(props) {
      const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true, style: { display: 'block' } },
        h('path', {
          d: 'M12 3.2 4.6 7.4v9.2L12 20.8l7.4-4.2V7.4L12 3.2Z',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M12 11.2v5.2', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        h('circle', { cx: 12, cy: 8.4, r: 1.5, fill: 'currentColor' }),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const namespace = 'settings.trae-auth'
        ctx.effect(
          () =>
            ctx.locale.register(namespace, {
              zh: {
                title: 'Trae 授权',
                subtitle: '在这里管理 Trae 国内版账号与模型。凭据合并进 dsh-connect-trae 读取的同一份文件。',
                tabsLabel: 'Trae 授权分区',
                tab_accounts: '账号管理',
                tab_models: '模型管理',
                tab_automation: '自动化',
                tab_usage: '用量',
                generate: '生成授权链接',
                regenerate: '重新生成授权链接',
                cancel: '取消本次授权',
                waiting: '等待官网回调',
                idle: '未开始',
                expired: '授权链接已过期',
                remaining: '剩余',
                linkLabel: '复制到这台电脑上的其他浏览器打开',
                copy: '复制授权链接',
                copied: '已复制，请粘贴到其他浏览器地址栏。',
                copyManual: '已选中完整链接，请按 Ctrl+C 复制。',
                copyManualMac: '已选中完整链接，请按 ⌘C 复制。',
                linkHint: '链接 10 分钟内有效。可用其他浏览器、独立配置或无痕窗口复用目标账号的网页登录。不是跨电脑授权；完成前请勿重复生成链接。链接只显示在本页，不会写入对话或日志。',
                linkLost: '本页刷新过，当前授权链接已不在页面上。请点「重新生成授权链接」开始一次新的授权。',
                confirmRegenerate: '重新生成会结束当前等待中的授权。确定要换一个新链接吗？',
                verified: '已通过官方只读认证查询',
                confirmHint: '请确认上面这个账号就是你本次要授权的账号，确认后才会写入文件。',
                save: '确认并保存',
                saving: '正在保存…',
                discard: '取消，不保存',
                expires: '有效期',
                loading: '正在读取…',
                accountsTitle: '账号列表',
                accountsCount: '共 {count} 个账号',
                accountsHint: '取消勾选账号池中的账号不会删除凭据，只是不参与换号。',
                noAccounts: '文件中还没有账号。',
                colAccount: '账号',
                colStatus: '状态',
                colExpiry: '有效期',
                inPool: '在账号池中',
                notInPool: '不在账号池',
                excludedRejected: '凭据被拒：需要重新授权',
                excludedTemporary: '暂时不可用：{kind}',
                poolTitle: '账号池',
                poolEnable: '启用账号池',
                poolAutoSelect: '自动选择账号',
                poolMembers: '参与账号池',
                poolEnabledNote: '已启用：额度耗尽或限流时自动换下一个账号',
                poolDisabledNote: '未启用：固定使用绑定的账号',
                poolHint: '默认关闭。启用后按「快过期的额度优先」排序；单次请求最多试 3 个账号。换账号会改变由哪个账号计费。',
                ready: '准备就绪。点击「生成授权链接」，在官网登录目标账号。',
                verifying: '收到回调，正在向 Trae 官方接口做只读验证；尚未写入文件。',
                pending: '已收到并验证新登录。请核对账号，然后点击「确认并保存」。',
                cancelled: '已取消本次授权；未写入账号文件。',
                vaultError: '读取账号文件失败；未写入任何内容。',
                savedAdded: '已添加账号 {name}，同一文件现有 {count} 条账号记录。',
                savedUpdated: '已更新账号 {name}，同一文件现有 {count} 条账号记录。',
                modelsTitle: '模型目录',
                modelsCount: '已启用 {offered} / 共 {total} 个',
                modelsReset: '恢复默认',
                modelsEmpty: '还没有模型目录；请先授权账号，再点「刷新模型目录」。',
                modelsFilter: '筛选模型（名称或 ID）',
                modelsOnlyEnabled: '只看已启用',
                modelsShown: '显示 {shown} 个',
                modelsHint: '只把勾选的模型放进对话的模型选择器。默认是一组常用模型，不是全部。目录里已排除 Trea 自身的辅助配置与自定义端点模型。',
                refreshModels: '刷新模型目录',
                refreshing: '正在刷新…',
                refreshPartial: '已读到 {count} 个模型，但有 {failed} 个函数组失败。',
                colEnabled: '启用',
                colModel: '模型',
                colId: 'ID',
                colContext: '上下文',
                colRate: '倍率',
                flagsTitle: '自动化开关',
                flagDrawImage: '允许模型自主文生图',
                flagDrawImageHint: '开启后模型可以调用 trae_draw_image。每张真实扣积分（1920x1920 约 8.8），默认关闭。',
                flagAutoCheckin: '每日自动签到',
                flagAutoCheckinHint: '每天在后台为已授权账号签到。按设备计，当天名额用完后不再试其他账号。默认关闭。',
                usageTitle: 'Token 用量',
                tokensTitle: 'Token 用量',
                usageLoad: '读取用量',
                usageReload: '刷新用量',
                usageNotLoaded: '点「读取用量」查看每个账号实际消耗了多少 token。',
                usageNoAccounts: '没有可读取的账号。',
                usageHint: '用量读取不消耗积分，签到按设备计。',
                tokensHint: '这些数字来自 Trae 每次回复里的 token_usage 事件（真实用量，不是估算）。输入/输出/推理分别给出，今日为本地日累计。',
                colCredits: '总积分',
                creditSplit: '通用 {general} · Work {work}',
                noTokensYet: '暂无对话记录',
                colGeneral: '通用',
                colWork: 'Work',
                colCheckin: '今日签到',
                colTest: '测试',
                testing: '测试中…',
                probeOk: '测试通过',
                probeFailed: '测试未通过',
                testPassed: '测试通过（{seconds} 秒）',
                testFailed: '测试未通过：{message}',
                colTokens: 'Token 总量',
                colInput: '输入',
                colOutput: '输出',
                colReasoning: '推理',
                colTotalTokens: '累计',
                colToday: '今日',
                colRequests: '次数',
                checkinReady: '可签到',
                checkinAlready: '已签到',
                checkinDeviceDone: '本机名额已用',
                checkinOff: '未开放',
                checkinClaim: '领取',
                checkinClaiming: '领取中…',
                checkinDone: '已领取今日签到奖励。',
                checkinRefused: '签到被拒绝：{message}',
              },
              en: {
                title: 'Trae authorization',
                subtitle: 'Manage Trae CN accounts and models. Credentials merge into the same file dsh-connect-trae reads.',
                tabsLabel: 'Trae authorization sections',
                tab_accounts: 'Accounts',
                tab_models: 'Models',
                tab_automation: 'Automation',
                tab_usage: 'Usage',
                generate: 'Generate authorization link',
                regenerate: 'Generate a new link',
                cancel: 'Cancel this authorization',
                waiting: 'Waiting for the callback',
                idle: 'Not started',
                expired: 'The authorization link expired',
                remaining: 'left',
                linkLabel: 'Open in another browser on this computer',
                copy: 'Copy link',
                copied: 'Copied. Paste it into the other browser.',
                copyManual: 'The full link is selected; press Ctrl+C to copy it.',
                copyManualMac: 'The full link is selected; press ⌘C to copy it.',
                linkHint: 'The link is valid for 10 minutes. Another browser, profile or private window can reuse that account\u2019s web sign-in. This is not cross-machine authorization; do not generate again before finishing. The link is shown only on this page and never enters the conversation or a log.',
                linkLost: 'This page was reloaded, so the current authorization link is no longer shown. Press "Generate a new link" to start a fresh authorization.',
                confirmRegenerate: 'Generating again ends the authorization now waiting. Replace the link?',
                verified: 'Confirmed by the official read-only check',
                confirmHint: 'Check that the account above is the one you meant to authorize. Nothing is written until you confirm.',
                save: 'Confirm and save',
                saving: 'Saving\u2026',
                discard: 'Discard',
                expires: 'Valid until',
                loading: 'Reading\u2026',
                accountsTitle: 'Accounts',
                accountsCount: '{count} account(s)',
                accountsHint: 'Unticking an account from the pool does not delete its credential; it only excludes it from rotation.',
                noAccounts: 'The file holds no accounts yet.',
                colAccount: 'Account',
                colStatus: 'Status',
                colExpiry: 'Valid until',
                inPool: 'In the pool',
                notInPool: 'Not in the pool',
                excludedRejected: 'Credential rejected: re-authorize it',
                excludedTemporary: 'Temporarily unavailable: {kind}',
                poolTitle: 'Account pool',
                poolEnable: 'Enable the pool',
                poolAutoSelect: 'Choose automatically',
                poolMembers: 'Use in the pool',
                poolEnabledNote: 'Enabled: switches on a drained or throttled account',
                poolDisabledNote: 'Disabled: always uses the bound account',
                poolHint: 'Off by default. When on, accounts are ordered by expiring credit first and one request tries at most three. Switching changes who is billed.',
                ready: 'Ready. Press "Generate authorization link" and sign in to the target account on the official site.',
                verifying: 'Callback received; checking it against the official endpoint. Nothing is written yet.',
                pending: 'The new sign-in is verified. Check the account, then press "Confirm and save".',
                cancelled: 'Authorization cancelled; nothing was written.',
                vaultError: 'The account file could not be read; nothing was written.',
                savedAdded: 'Added account {name}. The file now holds {count} account(s).',
                savedUpdated: 'Updated account {name}. The file now holds {count} account(s).',
                modelsTitle: 'Model catalog',
                modelsCount: '{offered} enabled of {total}',
                modelsReset: 'Reset to default',
                modelsEmpty: 'No model catalog yet. Authorize an account and refresh the catalog.',
                modelsFilter: 'Filter models (name or id)',
                modelsOnlyEnabled: 'Only enabled',
                modelsShown: 'Showing {shown}',
                modelsHint: 'Only ticked models appear in the conversation model picker. The default is a small common set. Helper configs and custom-endpoint models are excluded from the catalog.',
                refreshModels: 'Refresh models',
                refreshing: 'Refreshing\u2026',
                refreshPartial: 'Read {count} models, but {failed} function group(s) failed.',
                colEnabled: 'Enabled',
                colModel: 'Model',
                colId: 'ID',
                colContext: 'Context',
                colRate: 'Rate',
                flagsTitle: 'Automation',
                flagDrawImage: 'Let the model draw images',
                flagDrawImageHint: 'When on, the model may call trae_draw_image. Each image costs real credit (~8.8 at 1920x1920). Off by default.',
                flagAutoCheckin: 'Daily automatic check-in',
                flagAutoCheckinHint: 'Claims in the background once a day. Per device, so it stops once the day\'s allowance is used. Off by default.',
                usageTitle: 'Token usage',
                tokensTitle: 'Token usage',
                usageLoad: 'Read usage',
                usageReload: 'Refresh usage',
                usageNotLoaded: 'Press "Read usage" to see how many tokens each account actually spent.',
                usageNoAccounts: 'No account to read.',
                usageHint: 'Reading usage costs nothing. Check-in is per device.',
                tokensHint: 'These numbers come from the token_usage event in each Trae reply (real usage, not an estimate). Input, output and reasoning are separate; Today is the local-day total.',
                colCredits: 'Credits',
                creditSplit: 'General {general} · Work {work}',
                noTokensYet: 'No turns yet',
                colGeneral: 'General',
                colWork: 'Work',
                colCheckin: 'Today',
                colTest: 'Test',
                testing: 'Testing\u2026',
                probeOk: 'Test passed',
                probeFailed: 'Test failed',
                testPassed: 'Test passed ({seconds}s)',
                testFailed: 'Test failed: {message}',
                colTokens: 'Tokens',
                colInput: 'Input',
                colOutput: 'Output',
                colReasoning: 'Reasoning',
                colTotalTokens: 'Total',
                colToday: 'Today',
                colRequests: 'Calls',
                checkinReady: 'Claimable',
                checkinAlready: 'Claimed',
                checkinDeviceDone: 'Device allowance used',
                checkinOff: 'Not offered',
                checkinClaim: 'Claim',
                checkinClaiming: 'Claiming\u2026',
                checkinDone: 'Today\'s check-in reward claimed.',
                checkinRefused: 'Check-in refused: {message}',
              },
            }),
          'dsh-trae-suite: settings copy',
        )

        const t = ctx.locale.bind(namespace)
        const activeLocale = () => {
          try {
            return ctx.locale.getLocale().active
          } catch {
            return undefined
          }
        }

        ctx.slots.inject('settings.section', () => {
          const disposers = []
          try {
            disposers.push(
              ctx.slots.register(
                {
                  name: 'settings.section',
                  id: SECTION_ID,
                  order: 31,
                  label: () => t('title'),
                  locale: namespace,
                  inject: () => ({ t, locale: activeLocale() }),
                },
                Page,
              ),
            )
            try {
              disposers.push(
                ctx.slots.inject('settings.section.icon', () =>
                  ctx.slots.register({ name: 'settings.section.icon', id: SECTION_ID, locale: namespace }, Glyph),
                ),
              )
            } catch {}
          } catch (cause) {
            for (const dispose of disposers) {
              try {
                dispose()
              } catch {}
            }
            throw cause
          }
          return () => {
            for (const dispose of disposers.splice(0).reverse()) {
              try {
                dispose()
              } catch {}
            }
          }
        })

        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-dsh-trae-suite', '')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'dsh-trae-suite: styles')
      },
    }
  },
})
