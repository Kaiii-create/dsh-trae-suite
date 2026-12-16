#!/usr/bin/env node
/**
 * Loads the Client half the way the browser module loader does, with a stubbed
 * React and a stubbed Cordis context, and asserts that it registers exactly the
 * two slots it owns and renders without throwing.
 *
 * This catches the failure mode installation cannot: a `client.js` that is
 * syntactically fine but throws inside `apply`, which blanks the settings page
 * with `slot entry crashed` and nothing else.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = await readFile(join(here, '..', 'lib', 'client.js'), 'utf8')

/**
 * `useState` that hands out a preset value per call.
 *
 * The page's data comes from its own polling effect, not from props, so a render
 * test has to supply the state the poll would have produced. Each `useState`
 * call consumes the next slot, in source order: status, link, busy, error,
 * copied.
 */
let stateQueue = []
const React = {
  createElement(type, props, ...children) {
    const flat = children.flat(Infinity).filter((child) => child !== null && child !== undefined)
    const node = { type, props: { ...(props ?? {}), children: flat }, children: flat }
    // A FUNCTION COMPONENT IS EXPANDED, the way React would render it. A table
    // is a component here (`Table`), so a stub that left it as a `type` would
    // hide every `<table>` from the assertions — the test would report "no
    // table" for a page that renders one.
    if (typeof type === 'function') return type(node.props)
    return node
  },
  Fragment: Symbol('Fragment'),
  useState(initial) {
    const next = stateQueue.length > 0 ? stateQueue.shift() : typeof initial === 'function' ? initial() : initial
    return [next, () => {}]
  },
  useEffect() {},
  useCallback(fn) {
    return fn
  },
  useMemo(fn) {
    return fn()
  },
  useRef(value) {
    return { current: value }
  },
}

/** Collect what the module registered, without a real Cordis runtime. */
const registered = []
const injected = []
const effects = []
const styles = []

const ctx = {
  locale: {
    register: (ns, dicts) => {
      registered.push({ kind: 'locale', ns, dicts })
      return () => {}
    },
    bind: () => (key) => key,
    getLocale: () => ({ active: 'zh', locales: [{ id: 'zh', label: '中文' }], revision: 1 }),
  },
  slots: {
    inject(key, callback) {
      injected.push(key)
      const dispose = callback()
      return () => dispose?.()
    },
    register(options, component) {
      registered.push({ kind: 'slot', ...options, component })
      return () => {}
    },
  },
  effect(fn, label) {
    effects.push(label)
    const dispose = fn()
    return () => dispose?.()
  },
}

const globalScope = {
  __ModuleLoader__: {
    load({ id, factory }) {
      assert.equal(id, 'dsh-trae-suite')
      const module = factory((name) => {
        if (name === 'react') return React
        throw new Error(`unexpected require: ${name}`)
      })
      assert.ok(module && typeof module.apply === 'function', 'module exports apply()')
      assert.deepEqual(module.inject, ['slots', 'locale'], 'declares the services it uses')
      module.apply(ctx)
    },
  },
  document: {
    createElement: () => {
      const node = { setAttribute() {}, remove() {} }
      Object.defineProperty(node, 'textContent', {
        get: () => '',
        set: (value) => styles.push(value),
      })
      return node
    },
    head: { appendChild() {} },
    baseURI: 'http://127.0.0.1:65015/',
  },
  confirm: () => true,
  navigator: { clipboard: { writeText: async () => {} } },
  fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  setTimeout: () => 0,
  clearTimeout: () => {},
}

/** Run the bundle against the stubs. */
const previous = { window: globalThis.window, document: globalThis.document }
globalThis.window = globalScope
globalThis.document = globalScope.document
try {
  // The file targets a browser; evaluate it with `window` as the global it expects.
  new Function('window', 'document', 'navigator', 'confirm', 'fetch', 'setTimeout', 'clearTimeout', source)(
    globalScope,
    globalScope.document,
    globalScope.navigator,
    globalScope.confirm,
    globalScope.fetch,
    globalScope.setTimeout,
    globalScope.clearTimeout,
  )
} finally {
  globalThis.window = previous.window
  globalThis.document = previous.document
}

// 1. Both dictionaries are registered, in the baseline pair the locale service requires.
const locale = registered.find((item) => item.kind === 'locale')
assert.ok(locale, 'registers a locale namespace')
assert.deepEqual(Object.keys(locale.dicts).sort(), ['en', 'zh'], 'registers zh and en together')
assert.equal(locale.ns, 'settings.trae-auth')

// 1b. Both dictionaries declare the SAME keys. A key present in one language only
//     is a sentence that silently falls back, which is how a page ends up
//     half-translated.
const zhKeys = Object.keys(locale.dicts.zh).sort()
const enKeys = Object.keys(locale.dicts.en).sort()
assert.deepEqual(zhKeys, enKeys, 'zh and en declare identical key sets')
assert.ok(zhKeys.every((key) => locale.dicts.zh[key] !== '' && locale.dicts.en[key] !== ''), 'no empty strings')

// 1c. Every message code the Host can send is translated here, so no flow line
//     falls back to the Host's Chinese on an English page.
for (const code of ['ready', 'waiting', 'verifying', 'pending', 'cancelled', 'vaultError', 'savedAdded', 'savedUpdated'])
  assert.ok(zhKeys.includes(code), `zh translates the Host code "${code}"`)
// The two save lines interpolate the name and count the Host sends.
for (const dict of [locale.dicts.zh, locale.dicts.en]) {
  assert.match(dict.savedAdded, /\{name\}/)
  assert.match(dict.savedAdded, /\{count\}/)
  assert.match(dict.savedUpdated, /\{name\}/)
}

// 2. The page and its nav glyph are registered under ONE id, which is the contract
//    the shell uses to match `settings.section.icon` to its section.
const sections = registered.filter((item) => item.kind === 'slot' && item.name === 'settings.section')
const icons = registered.filter((item) => item.kind === 'slot' && item.name === 'settings.section.icon')
assert.equal(sections.length, 1, 'registers exactly one settings page')
assert.equal(icons.length, 1, 'registers exactly one nav glyph')
assert.equal(sections[0].id, icons[0].id, 'page and glyph share one id')
assert.equal(sections[0].id, 'dsh-trae-suite')
assert.equal(typeof sections[0].label, 'function', 'label is a thunk so it follows the active locale')
assert.equal(sections[0].order, 31)

// 3. All owned slots are injected through the owner, not registered blind.
assert.deepEqual(injected.sort(), ['conversation.composer.dock', 'conversation.input.right', 'settings.section', 'settings.section.icon'])
const composerSlots = registered.filter((item) => item.kind === 'slot' && item.name === 'conversation.input.right')
assert.equal(composerSlots.length, 1, 'registers the composer credits readout')
{
  const ComposerPoints = composerSlots[0].component
  stateQueue = [
    {
      showPoints: true,
      creditPosition: 'composer',
      pool: { enabled: true, autoSelect: true },
      accounts: [{ accountId: 'a'.repeat(24), accountName: 'demo', total: 2652 }],
      activeAccountId: 'a'.repeat(24),
      totalCredits: 2652,
    },
    true,
    false,
    '',
  ]
  const tree = JSON.stringify(ComposerPoints({ t: (key) => key, position: 'composer', useProjection: () => ({ next: { provider: 'trae' } }) }))
  stateQueue = []
  assert.ok(tree.includes('2,652'), 'composer readout shows formatted total credits')
  assert.ok(tree.includes('tca-cp-panel'), 'composer popover renders when open')

  // Hidden when another provider (e.g. workbuddy) is selected.
  stateQueue = [{ showPoints: true, creditPosition: 'composer', accounts: [{ accountId: 'a', accountName: 'demo', total: 100 }], totalCredits: 100 }, false, false, '']
  const hidden = ComposerPoints({ t: (key) => key, position: 'composer', useProjection: () => ({ next: { provider: 'workbuddy' } }) })
  stateQueue = []
  assert.equal(hidden, null, 'composer readout hides when a non-trae provider is selected')
}

// 4. The style effect is owned, so unload removes the CSS.
assert.ok(effects.some((label) => String(label).includes('styles')), 'registers the stylesheet as an owned effect')
assert.ok(styles.length > 0 && styles[0].includes('--dsw-alias-'), 'styles use theme tokens')

// 5. The page renders for every state without throwing, and each state says what
//    it actually knows. State is supplied per call because the data comes from the
//    page's own poll, not from props.
//
//    THE STATE QUEUE IS IN SOURCE ORDER and must match the `useState` calls in
//    `Page`: tab, status, link, busy, error, copied, now, refreshing, settings,
//    usage, notice, query, onlyEnabled, pendingRow, authOpen. A shift here silently feeds
//    the wrong value to the wrong state (a status object as the tab name, say),
//    so the helper takes NAMED inputs and builds the queue in one place.
const Page = sections[0].component
const render = (overrides = {}) => {
  const o = {
    tab: 'accounts',
    status: undefined,
    link: '',
    busy: false,
    error: '',
    copied: '',
    now: Date.now(),
    refreshing: false,
    settings: undefined,
    usage: undefined,
    notice: '',
    query: '',
    onlyEnabled: false,
    pendingRow: '',
    authOpen: false,
    ...overrides,
  }
  stateQueue = [o.tab, o.status, o.link, o.busy, o.error, o.copied, o.now, o.refreshing, o.settings, o.usage, o.notice, o.query, o.onlyEnabled, o.pendingRow, o.authOpen]
  const tree = Page({ t: (key) => key, locale: 'zh' })
  assert.equal(tree.type, 'div')
  stateQueue = []
  return JSON.stringify(tree)
}

// Before the first answer the page must not claim the file is empty.
const unloaded = render()
assert.ok(unloaded.includes('tca-page'), 'renders before the first poll answers')
assert.ok(!unloaded.includes('noAccounts'), 'never asserts an empty file it has not read')

// Idle: nothing started.
assert.ok(render({ status: { authFile: 'C:/x.json', messageKey: 'ready', live: false, expired: false, saving: false, accounts: [], pending: null } }).includes('tca-page'))

// Live: the link is shown, with the waiting indicator.
// THE LINK LIVES IN THE DIALOG. The page keeps only a summary, so the link
// cannot scroll out of view while it is still valid — which also means the
// page itself never renders the URL while the dialog is closed.
const liveRender = render({
  status: { authFile: 'C:/x.json', messageKey: 'waiting', live: true, expired: false, deadline: Date.now() + 540000, saving: false, accounts: [], pending: null },
  link: 'https://www.trae.cn/authorization?client_id=x',
  authOpen: true,
})
assert.ok(liveRender.includes('www.trae.cn'), 'shows the generated link')
assert.ok(liveRender.includes('tca-dot-live'), 'shows the live indicator')
assert.ok(liveRender.includes('"role":"dialog"'), 'the flow is presented as a dialog')
assert.ok(liveRender.includes('tca-modal-backdrop'), 'the dialog has its own backdrop')
assert.ok(liveRender.includes('authListening'), 'the dialog says it is listening for the callback')
assert.ok(liveRender.includes('copy'), 'the dialog offers to copy the link')

// With the dialog closed the page keeps the state and a way back in, but not
// the link: a URL that is still valid should not sit on a page nobody is watching.
const liveClosed = render({
  status: { authFile: 'C:/x.json', messageKey: 'waiting', live: true, expired: false, deadline: Date.now() + 540000, saving: false, accounts: [], pending: null },
  link: 'https://www.trae.cn/authorization?client_id=x',
})
assert.ok(!liveClosed.includes('www.trae.cn'), 'a closed dialog leaves no link on the page')
assert.ok(!liveClosed.includes('"role":"dialog"'), 'a closed dialog renders nothing')
assert.ok(liveClosed.includes('authShowProgress'), 'the page still offers a way back to the flow')

// Expired: the spent link is gone and the page says to generate again.
const expiredRender = render({
  status: { authFile: 'C:/x.json', messageKey: 'waiting', live: false, expired: true, saving: false, accounts: [], pending: null },
  link: 'https://www.trae.cn/authorization?client_id=x',
})
assert.ok(expiredRender.includes('expired'), 'names the expired state')
assert.ok(!expiredRender.includes('www.trae.cn'), 'does not keep offering a spent link')
assert.ok(expiredRender.includes('tca-dot-warn'), 'marks the expired state with the warn dot')

// Reloaded mid-flow: the page knows it is live but cannot show a link.
const lostRender = render({
  status: { authFile: 'C:/x.json', messageKey: 'waiting', live: true, expired: false, deadline: Date.now() + 540000, saving: false, accounts: [], pending: null },
})
assert.ok(lostRender.includes('linkLost'), 'explains that a reload lost the link')

// Pending: the account to confirm is the loudest thing, and the link is gone.
const pendingRender = render({
  status: {
    authFile: 'C:/x.json',
    messageKey: 'pending',
    live: true,
    expired: false,
    deadline: Date.now() + 540000,
    saving: false,
    accounts: [{ accountId: 'a'.repeat(24), accountName: 'demo', userId: '1', expiresAtMs: Date.now() + 1e6 }],
    pending: { accountId: 'b'.repeat(24), accountName: 'demo2', userId: '2', expiresAtMs: Date.now() + 1e6 },
  },
  link: 'https://www.trae.cn/authorization?client_id=x',
  authOpen: true,
})
assert.ok(pendingRender.includes('tca-pending'), 'renders the confirm box')
assert.ok(pendingRender.includes('tca-pending-name'), 'gives the account name its own line')
assert.ok(pendingRender.includes('tca-warn'), 'marks the confirm warning as a warning, not a footnote')
assert.ok(!pendingRender.includes('www.trae.cn'), 'hides the spent link at the confirm step')
assert.ok(!pendingRender.includes('test-refresh'), 'never renders token material')

// A failure with no code falls back to the Host's own sentence.
assert.ok(
  render({ status: { authFile: 'C:/x.json', messageKey: undefined, message: '官方认证未通过；未保存账号。', live: false, expired: false, saving: false, accounts: [], pending: null } }).includes(
    '官方认证未通过',
  ),
  'falls back to the Host message when there is no code',
)

// 6. The glyph renders at the size the shell passes, and survives a missing one.
assert.equal(icons[0].component({ size: 20 }).props.width, 20)
assert.equal(icons[0].component({}).props.width, 16)

// 6b. THE FOUR TABS exist, each with a heading, and they do not all render at
//     once: a page that dumps everything in one column is what this structure
//     replaced. A tab panel is only present for the active tab.
for (const [tab, expected] of [
  ['accounts', 'tca-panel-accounts'],
  ['models', 'tca-panel-models'],
  ['automation', 'tca-panel-automation'],
  ['usage', 'tca-panel-usage'],
]) {
  const html = render({ tab, status: { authFile: 'C:/x.json', live: false, saving: false, accounts: [], pending: null } })
  // A panel is identified by its role AND id together: every tab button's
  // `aria-controls` names all four ids, so a bare id match would pass for all.
  assert.ok(html.includes(`"role":"tabpanel","id":"${expected}"`), `tab ${tab} renders its own panel`)
  for (const other of ['tca-panel-accounts', 'tca-panel-models', 'tca-panel-automation', 'tca-panel-usage'])
    if (other !== expected) assert.ok(!html.includes(`"role":"tabpanel","id":"${other}"`), `tab ${tab} does not render ${other}`)
  assert.ok(html.includes('role":"tab') || html.includes('role":"tablist'), 'renders the tab strip')
}

// The models tab is a TABLE with an enable column, and the filter narrows rows.
const settingsDoc = {
  models: {
    explicit: false,
    rows: [
      { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 200000, creditMultiplier: 0.08, function: 'solo_work_remote', offered: true },
      { id: 'kimi-k2.5', name: 'Kimi-K2.5', contextWindow: 200000, creditMultiplier: 0.5, function: 'solo_coder', offered: false },
    ],
  },
  offeredCount: 1,
  pool: { enabled: false, autoSelect: true, memberAccountIds: [] },
  accounts: [{ accountId: 'a'.repeat(24), accountName: 'demo', expiresAtMs: Date.now() + 1e6, inPool: true }],
  flags: { autoCheckin: false, drawImageEnabled: false },
}
const modelTable = render({ tab: 'models', settings: settingsDoc, status: { authFile: 'C:/x.json', live: false, saving: false, accounts: [], pending: null } })
assert.ok(modelTable.includes('tca-table'), 'models tab renders a table')
assert.ok(modelTable.includes('GLM-5.3-Flash'), 'shows a model name')
assert.ok(modelTable.includes('glm-5.3-flash'), 'shows the model id')
assert.ok(modelTable.includes('×0.08'), 'shows the credit multiplier')
assert.ok(modelTable.includes('tca-num'), 'numeric columns use tabular alignment')

// The filter narrows the visible rows.
const filtered = render({ tab: 'models', settings: settingsDoc, query: 'kimi', status: { authFile: 'C:/x.json', live: false, saving: false, accounts: [], pending: null } })
assert.ok(filtered.includes('Kimi-K2.5'), 'filter keeps a matching row')
assert.ok(!filtered.includes('GLM-5.3-Flash'), 'filter drops a non-matching row')

// "Only enabled" hides rows that are not offered.
const onlyOn = render({ tab: 'models', settings: settingsDoc, onlyEnabled: true, status: { authFile: 'C:/x.json', live: false, saving: false, accounts: [], pending: null } })
assert.ok(onlyOn.includes('GLM-5.3-Flash'))
assert.ok(!onlyOn.includes('Kimi-K2.5'))

// The accounts tab is a table with a pool-member checkbox, and an excluded
// account shows WHY rather than silently vanishing.
const accountTable = render({
  tab: 'accounts',
  settings: settingsDoc,
  status: { authFile: 'C:/x.json', live: false, saving: false, accounts: [], pending: null },
})
assert.ok(accountTable.includes('tca-table'), 'accounts tab renders a table')
assert.ok(accountTable.includes('demo'), 'shows the account')
assert.ok(accountTable.includes('type":"checkbox'), 'has a pool-member checkbox')
assert.ok(accountTable.includes('poolDisabledNote'))
for (const [autoSelect, note] of [[false, 'poolManualNote'], [true, 'poolEnabledNote']]) {
  const tab = render({ tab: 'accounts', settings: { ...settingsDoc, pool: { enabled: true, autoSelect } } })
  assert.ok(tab.includes(note), 'billing note must match the selected mode')
}

const degraded = render({
  tab: 'models',
  settings: { ...settingsDoc, providerState: 'conflict', catalogState: 'failed' },
  status: { live: false, accounts: [] },
})
assert.ok(degraded.includes('providerConflict'), 'a duplicate provider is visible even if the page registered')
assert.ok(degraded.includes('catalogFailed') && degraded.includes('GLM-5.3-Flash'), 'refresh errors leave cached models visible')

const excludedRow = render({
  tab: 'accounts',
  settings: {
    ...settingsDoc,
    accounts: [{ accountId: 'b'.repeat(24), accountName: 'dead', expiresAtMs: Date.now(), inPool: true, excluded: 'credential-rejected' }],
  },
  status: { authFile: 'C:/x.json', live: false, saving: false, accounts: [], pending: null },
})
assert.ok(excludedRow.includes('excludedRejected'), 'names the exclusion reason')

// The usage tab is a TOKEN table: real counts per account, not a credit
// balance. The balance now lives on the account row, where "how much is left on
// this account" belongs.
const usageTable = render({
  tab: 'usage',
  usage: {
    accounts: [
      {
        accountId: 'a'.repeat(24),
        accountName: 'demo',
        tokens: {
          total: 1_234_567,
          input: 18_000,
          output: 95_000,
          reasoning: 90_000,
          requests: 12,
          today: { totalTokens: 2340, requests: 3 },
        },
      },
    ],
  },
  status: { authFile: 'C:/x.json', live: false, saving: false, accounts: [], pending: null },
})
assert.ok(usageTable.includes('tca-table'), 'usage tab renders a table')
assert.ok(usageTable.includes('colInput'), 'usage table has an Input column')
assert.ok(usageTable.includes('colReasoning'), 'usage table has a Reasoning column')
assert.ok(usageTable.includes('1.23M'), 'formats a large total compactly')
assert.ok(usageTable.includes('18k') || usageTable.includes('18.0k'), 'shows the input count')
// Under ten thousand a count stays exact: "2340" is easier to compare against
// a bill than "2.3k".
assert.ok(usageTable.includes('2340'), 'shows today\'s total exactly when small')

// The accounts tab carries the balance and the check-in state on the row.
const accountWithFacts = render({
  tab: 'accounts',
  settings: {
    ...settingsDoc,
    accounts: [
      {
        accountId: 'a'.repeat(24),
        accountName: 'demo',
        expiresAtMs: Date.now() + 1e9,
        inPool: true,
        credits: { total: 2652.4, generalAvailable: 0, workAvailable: 2652.4 },
        checkin: { checkedIn: false, enabled: true, didCheckedIn: false },
        tokens: { total: 1234, requests: 2 },
      },
    ],
  },
  status: { authFile: 'C:/x.json', live: false, saving: false, accounts: [], pending: null },
})
assert.ok(accountWithFacts.includes('2,652'), 'the account row shows its credit balance')
assert.ok(accountWithFacts.includes('checkinClaim'), 'the account row offers a claim button')
// 1234 is under ten thousand, so it stays exact; the request count rides along.
assert.ok(accountWithFacts.includes('1234 (2)'), 'the account row shows its token total with request count')

// 7. The stylesheet uses the paired button tokens, never brand-primary with a
//    literal white label: brand-primary is near-WHITE in dark mode.
const css = styles[0]
assert.match(css, /--dsw-alias-button-primary-fill/)
assert.match(css, /--dsw-alias-label-primary-foreground/)
assert.ok(!/color:#fff/i.test(css), 'no literal white label on a themed fill')
assert.ok(!/#[0-9a-f]{3,8}\b/i.test(css.replace(/ui-monospace[^;]*/g, '')), 'no literal colors in the stylesheet')
assert.match(css, /:focus-visible/, 'controls define a focus ring')

console.log('PASS: client module loads, registers one page plus its glyph under one id,')
console.log('      registers matched zh/en dictionaries that cover every Host message code,')
console.log('      renders idle/live/expired/link-lost/pending/unloaded states without throwing,')
console.log('      and styles from paired theme tokens with no literal colors.')
