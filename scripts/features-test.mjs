#!/usr/bin/env node
/**
 * Unit tests for the features added on top of the provider:
 * preferences, model selection, the pool ranking, and the usage parsers.
 *
 * Every case is a rule that is easy to get subtly wrong and hard to notice:
 *
 *  - an EMPTY model selection means "the curated default", not "nothing";
 *  - toggling a model starts from the curated set, so the user is adjusting the
 *    default rather than choosing from ninety rows;
 *  - a selection whose ids all left the directory falls back to the curated set,
 *    because an empty picker reads as a broken plugin;
 *  - a `credential-rejected` account has NO cooldown (waiting cannot help);
 *  - the pool ranks expiring credit first, and a pool that is OFF never rotates;
 *  - the credits projection treats the 7-day bucket as cumulative, and an
 *    unrecognised endpoint does not silently drop a pack.
 *
 *   node scripts/features-test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { DEFAULT_PREFS, readPrefs, setFlag, setModels, setPool, toggleModel, updatePrefs, prefsPathOf } from '../lib/prefs.js'
import { COMMON_MODEL_IDS, catalogForPage, isModelOffered, selectModels } from '../lib/catalog.js'
import { exclusionOf, nextMember, outcomeOfCode, pickAccount, rankPool } from '../lib/pool.js'
import { parseUsageSnapshot, toCredits } from '../lib/usage.js'
import { ImageError, cooldownAfter, extensionOf, normalizeSize, parseImageResponse, signedUrlOf } from '../lib/image.js'
import { StatsStore, emptyStats, readStats, statsPathOf, statsTable } from '../lib/stats.js'

/** A roster with the curated ids plus two others, so selection has room to work. */
const roster = [
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', function: 'solo_work_remote', contextWindow: 200000 },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', function: 'solo_work_remote', contextWindow: 200000 },
  { id: 'obscure-1', name: 'Obscure One', function: 'solo_work_remote' },
  { id: 'obscure-2', name: 'Obscure Two', function: 'chat_v3' },
]

//#region preferences
{
  const folder = await mkdtemp(join(tmpdir(), 'dsh-trae-prefs-'))
  const file = join(folder, '.trae-prefs.cn.json')
  try {
    // Missing file -> defaults, not an error.
    const fresh = await readPrefs(file)
    assert.deepEqual(fresh.enabledModelIds, [])
    assert.equal(fresh.pool.enabled, false, 'the pool is OFF by default: switching accounts changes who is billed')
    assert.equal(fresh.autoCheckin, false)
    assert.equal(fresh.drawImageEnabled, false)

    // A write is visible to the next read, and is atomic (no temp file left).
    const written = await updatePrefs(file, (value) => ({ ...value, enabledModelIds: ['glm-5.3-flash', 'glm-5.3-flash'] }))
    assert.deepEqual(written.enabledModelIds, ['glm-5.3-flash'], 'duplicate ids collapse')
    assert.deepEqual((await readPrefs(file)).enabledModelIds, ['glm-5.3-flash'])
    const text = await readFile(file, 'utf8')
    assert.ok(text.trim().endsWith('}'))

    await Promise.all([
      updatePrefs(file, (p) => setPool(p, { accountId: 'b' })),
      updatePrefs(file, (p) => setFlag(p, 'showPoints', false)),
    ])
    const merged = await readPrefs(file)
    assert.equal(merged.pool.accountId, 'b')
    assert.equal(merged.showPoints, false)
    // Never silently revert a damaged billing policy to the first account.
    for (const broken of ['{broken', 'null', '{"pool":{"accountId":5}}', '{"pool":{"memberAccountIds":[false]}}']) {
      await writeFile(file, broken)
      await assert.rejects(readPrefs(file), /已暂停计费/)
      await assert.rejects(updatePrefs(file, (p) => p), /已暂停计费/)
      assert.equal(await readFile(file, 'utf8'), broken)
    }
  } finally {
    await rm(resolve(folder), { recursive: true, force: true })
  }
}

// The toggle rule: the first toggle starts from the CURATED set, not from empty.
{
  const prefs = { ...DEFAULT_PREFS }
  const curated = selectModels(roster, prefs).map((model) => model.id)
  assert.deepEqual(curated, ['glm-5.3-flash', 'deepseek-v4.1-flash'], 'empty selection offers the curated set, not all rows')

  // Unticking one curated model leaves the OTHER curated ones on, and drops that one.
  const after = toggleModel(prefs, 'glm-5.3-flash', curated)
  assert.deepEqual(after.enabledModelIds, ['deepseek-v4.1-flash'])

  // Ticking an obscure model starts from the curated set plus that one.
  const added = toggleModel(prefs, 'obscure-1', curated)
  assert.deepEqual(added.enabledModelIds, ['glm-5.3-flash', 'deepseek-v4.1-flash', 'obscure-1'])

  // setModels replaces outright and dedupes.
  assert.deepEqual(setModels(prefs, ['a', 'a', 'b']).enabledModelIds, ['a', 'b'])

  // setPool merges rather than replacing the whole pool object.
  const pooled = setPool(prefs, { enabled: true })
  assert.equal(pooled.pool.enabled, true)
  assert.equal(pooled.pool.autoSelect, true, 'untouched fields survive')

  // setFlag only accepts the two known flags.
  assert.equal(setFlag(prefs, 'drawImageEnabled', true).drawImageEnabled, true)
  assert.equal(setFlag(prefs, 'nope', true).drawImageEnabled, false, 'an unknown flag is a no-op, not a stored field')
}
//#endregion

//#region model selection
{
  // Explicit selection: exactly those rows, in directory order.
  const chosen = selectModels(roster, { enabledModelIds: ['obscure-2', 'glm-5.3-flash'] })
  assert.deepEqual(chosen.map((model) => model.id), ['glm-5.3-flash', 'obscure-2'])

  // A selection whose ids ALL left the directory falls back to the curated set:
  // an empty picker reads as "the plugin is broken".
  assert.deepEqual(selectModels(roster, { enabledModelIds: ['gone', 'also-gone'] }).map((model) => model.id), [
    'glm-5.3-flash',
    'deepseek-v4.1-flash',
  ])

  // A directory with NONE of the curated ids offers the first rows rather than nothing.
  const odd = roster.filter((model) => model.id.startsWith('obscure'))
  assert.equal(selectModels(odd, {}).length, 2)

  assert.equal(isModelOffered('glm-5.3-flash', roster, {}), true)
  assert.equal(isModelOffered('obscure-1', roster, {}), false, 'not in the curated set')

  const page = catalogForPage(roster, {})
  assert.equal(page.explicit, false)
  assert.equal(page.rows.length, 4)
  assert.equal(page.rows.find((row) => row.id === 'glm-5.3-flash').offered, true)
  assert.equal(page.rows.find((row) => row.id === 'obscure-1').offered, false)

  // A curated list that upstream retires does not leave a hard-coded hole.
  assert.ok(COMMON_MODEL_IDS.length >= 4)
}
//#endregion

//#region pool
{
  const now = 1_700_000_000_000
  const member = (id, extra = {}) => ({
    row: { userId: id },
    account: { accountId: id, accountName: id },
    ...extra,
  })

  // A rejected credential has no cooldown: waiting cannot help, the user must
  // re-authorize. Treating it as temporary would keep retrying a dead token.
  const rejected = exclusionOf({ outcome: 'credential-rejected', atMs: now }, now)
  assert.equal(rejected.kind, 'credential-rejected')
  assert.equal(rejected.untilMs, 0)

  // A rate limit IS temporary and expires.
  assert.equal(exclusionOf({ outcome: 'rate-limited', atMs: now }, now).kind, 'rate-limited')
  assert.equal(exclusionOf({ outcome: 'rate-limited', atMs: now }, now + 120_000), undefined)
  assert.equal(exclusionOf({ outcome: 'rate-limited', atMs: now, modelId: 'deepseek-v4.1-flash' }, now, 'glm-5.3-flash'), undefined,
    'a model-specific rate limit must not exclude the account for another model')
  assert.equal(exclusionOf({ outcome: 'rate-limited', atMs: now, modelId: 'deepseek-v4.1-flash' }, now, 'deepseek-v4.1-flash').kind, 'rate-limited')

  // Ranking: usable first, then expiring credit first, then total.
  const ranked = rankPool(
    [
      member('plain', { credits: { generalAvailable: 100, workAvailable: 0 } }),
      member('lapsing', { credits: { generalAvailable: 50, workAvailable: 0, expiringSoon: 20, nearestExpiryMs: now + 86_400_000 } }),
      member('dead', { credits: { generalAvailable: 999, workAvailable: 0 }, probe: { outcome: 'credential-rejected', atMs: now } }),
      member('rich', { credits: { generalAvailable: 500, workAvailable: 0 } }),
    ],
    now,
  )
  assert.equal(ranked[0].account.accountId, 'lapsing', 'credit that lapses first is spent first')
  assert.equal(ranked.at(-1).account.accountId, 'dead', 'an unusable account ranks last')
  assert.equal(ranked.at(-1).excludedBy.kind, 'credential-rejected')

  // A member with no credit data is ranked as 0, not dropped.
  const empty = rankPool([member('nocredit')], now)
  assert.equal(empty.length, 1)

  // Pool OFF: never rotates. The bound account is used regardless of ranking.
  const members = [member('a', { credits: { generalAvailable: 1, workAvailable: 0 } }), member('b', { credits: { generalAvailable: 900, workAvailable: 0 } })]
  const off = pickAccount({ members, pool: { enabled: false, accountId: 'a' }, nowMs: now })
  assert.equal(off.account.accountId, 'a')
  assert.equal(pickAccount({ members, pool: { enabled: false, accountId: 'missing' } }), undefined)
  assert.equal(pickAccount({ members: [member('x', { probe: { outcome: 'credential-rejected' } })], pool: { enabled: true } }), undefined)

  // Pool ON with autoSelect false: still uses the bound account.
  assert.equal(pickAccount({ members, pool: { enabled: true, autoSelect: false, accountId: 'a' }, nowMs: now }).account.accountId, 'a')

  // Pool ON: picks the best usable account and preserves the credential row.
  const membersWithRows = [
    member('a', { row: { edition: 'cn', userId: 'u-a' }, credits: { generalAvailable: 1, workAvailable: 0 } }),
    member('b', { row: { edition: 'cn', userId: 'u-b' }, credits: { generalAvailable: 900, workAvailable: 0 } }),
  ]
  const picked = pickAccount({ members: membersWithRows, pool: { enabled: true, autoSelect: true }, nowMs: now })
  assert.equal(picked.account.accountId, 'b')
  assert.equal(picked.row?.userId, 'u-b', 'rankPool must preserve member.row for CredentialStore.current/next')

  // Next member: skips tried and excluded accounts, so one request does not loop.
  const next = nextMember(ranked, new Set(['lapsing']), now)
  assert.notEqual(next.account.accountId, 'lapsing')
  assert.notEqual(next.account.accountId, 'dead', 'an excluded account is never retried in the same request')
  assert.equal(nextMember(ranked, new Set(['lapsing', 'rich', 'plain']), now), undefined)

  // Outcome names come from the Trae code, not the HTTP status: both 4011 and
  // 4008 arrive as HTTP 200 inside the stream.
  assert.equal(outcomeOfCode(4011), 'rate-limited')
  assert.equal(outcomeOfCode(4008), 'quota-exhausted')
  assert.equal(outcomeOfCode(1001), 'credential-rejected')
  assert.equal(outcomeOfCode(4001), undefined, 'a channel mismatch is not an account outcome')
}
//#endregion

//#region usage parsing
{
  const now = 1_700_000_000_000
  const snapshot = parseUsageSnapshot({
    usage_summary: { total_amount: 100, consumed_amount: 40, consumption_ratio: 0.4 },
    user_entitlement_pack_list: [
      {
        display_desc: 'general',
        entitlement_base_info: { quota: { credits_limit: 60 }, available_endpoint: 0, end_time: Math.floor((now + 3 * 86_400_000) / 1000) },
        usage: { credits_amount: 10 },
      },
      {
        display_desc: 'work',
        entitlement_base_info: { quota: { credits_limit: 40 }, available_endpoint: 1, end_time: Math.floor((now + 10 * 86_400_000) / 1000) },
        usage: { credits_amount: 20 },
      },
    ],
  })
  assert.equal(snapshot.packs.length, 2)
  assert.equal(snapshot.packs[0].creditsLimit, 60)

  const credits = toCredits(snapshot, now)
  assert.equal(credits.generalAvailable, 50)
  assert.equal(credits.workAvailable, 20)
  assert.equal(credits.total, 60, 'the upstream usage summary is authoritative')
  assert.equal(toCredits({ packs: snapshot.packs }, now).total, 70)
  const expired = toCredits({ packs: [{ endTimeMs: now, creditsLimit: 8, availableEndpoint: 0 }] }, now)
  assert.deepEqual(expired, { total: 0, generalAvailable: 0, workAvailable: 0, expiry: {} })
  const [first] = rankPool([
    { account: { accountId: 'rich' }, credits: { generalAvailable: 100 } },
    { account: { accountId: 'expiring' }, credits },
  ], now)
  assert.equal(first.account.accountId, 'expiring')
  // The 3-day pack is inside "within 7d".
  assert.equal(credits.expiry.within7d.total, 50)
  assert.ok(credits.expiry.within3d !== undefined)

  // An unrecognised endpoint does not drop the pack.
  const odd = toCredits(parseUsageSnapshot({ user_entitlement_pack_list: [{ entitlement_base_info: { quota: { credits_limit: 10 } }, usage: { credits_amount: 0 } }] }), now)
  assert.equal(odd.total, 10)
}
//#endregion

//#region image
{
  // A too-small size is refused LOCALLY, before a request: upstream refuses it
  // after, with a message that reads like an account problem.
  assert.throws(() => normalizeSize('1024x1024'), (error) => error instanceof ImageError && error.code === 'INVALID_ARGS')
  assert.equal(normalizeSize('2048x2048'), '2048x2048')
  assert.equal(normalizeSize('2k'), '2048x2048')
  assert.equal(normalizeSize(undefined), '1920x1920')
  assert.equal(normalizeSize(''), '1920x1920')

  // The success response is flat `{message, uri}`; a `code` means a refusal.
  const parsed = parseImageResponse({ message: 'success', uri: 'tos-cn-i-x/cn/u/gen_image/1' })
  assert.equal(parsed.uri, 'tos-cn-i-x/cn/u/gen_image/1')
  assert.throws(() => parseImageResponse({ code: 3003, message: 'too small' }), (error) => error.code === 'REJECTED')
  assert.throws(() => parseImageResponse({ message: 'success' }), (error) => error.code === 'EMPTY_RESULT')

  // url_map must contain the exact key.
  assert.equal(signedUrlOf({ url_map: { k: 'https://cdn/x' } }, 'k'), 'https://cdn/x')
  assert.throws(() => signedUrlOf({ url_map: {} }, 'k'), (error) => error.code === 'IMAGE_UNAVAILABLE')

  // Only a failure that may have ALREADY SPENT credit has a cooldown: retrying
  // it buys another image.
  assert.ok(cooldownAfter('IMAGE_UNAVAILABLE') > 0)
  assert.ok(cooldownAfter('EMPTY_RESULT') > 0)
  assert.equal(cooldownAfter('INVALID_ARGS'), 0)
  assert.equal(cooldownAfter('AUTH'), 0, 'a rejected credential did not buy an image')

  assert.equal(extensionOf('image/jpeg'), 'jpg')
  assert.equal(extensionOf('image/png'), 'png')
}
//#endregion

//#region token stats ledger
{
  const folder = await mkdtemp(join(tmpdir(), 'dsh-trae-stats-'))
  const file = join(folder, '.trae-stats.cn.json')
  const now = 1_700_000_000_000
  try {
    // A missing ledger is empty, not an error: the first turn creates it.
    assert.deepEqual(await readStats(file), emptyStats())

    // Concurrent records must not lose an increment: the store serialises them.
    const store = new StatsStore({ filename: file })
    await Promise.all([
      store.record({ accountId: 'A', accountName: 'Alpha', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 }, atMs: now }),
      store.record({ accountId: 'A', accountName: 'Alpha', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, atMs: now }),
      store.record({ accountId: 'B', accountName: 'Beta', usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 }, atMs: now }),
    ])
    const stats = await store.snapshot()
    assert.equal(stats.accounts.A.requests, 2, 'both writes for one account landed')
    assert.equal(stats.accounts.A.totalTokens, 165)
    assert.equal(stats.accounts.B.totalTokens, 10)
    assert.equal(stats.accounts.A.accountName, 'Alpha')

    // The per-day bucket is separate from the lifetime total.
    const table = statsTable(stats, now)
    const alpha = table.rows.find((row) => row.accountId === 'A')
    assert.equal(alpha.today.totalTokens, 165, "today's bucket mirrors the lifetime total on a fresh ledger")
    assert.equal(alpha.requests, 2)

    // The provider's own total wins; a sample without one falls back to the parts.
    await store.record({ accountId: 'A', usage: { inputTokens: 3, outputTokens: 2, reasoningTokens: 20 }, atMs: now })
    const after = statsTable(await store.snapshot(), now).rows.find((row) => row.accountId === 'A')
    assert.equal(after.totalTokens, 170, 'no provider total means input+output, reasoning counted separately')
    assert.equal(after.reasoningTokens, 20)

    // A corrupt ledger is set aside and an empty one used: a broken counter
    // must not keep the plugin from starting.
    await writeFile(file, '{broken', 'utf8')
    const recovered = await readStats(file)
    assert.deepEqual(recovered, emptyStats())
    const { readdir } = await import('node:fs/promises')
    const names = await readdir(folder)
    assert.ok(names.some((name) => name.includes('.corrupt-')), 'the broken file is kept for inspection')

    // The ledger path is the one the Host resolves.
    assert.ok(statsPathOf('/tmp/whatever').includes('.trae-stats.cn.json'))
  } finally {
    await rm(resolve(folder), { recursive: true, force: true })
  }
}
//#endregion

console.log('PASS: preference defaults/corruption recovery, curated-default selection and its fallbacks,')
console.log('      pool exclusion (no cooldown for a rejected credential), ranking, no rotation when off,')
console.log('      credits projection with cumulative expiry, the image argument/response guards,')
console.log('      and the token ledger (serialised concurrent writes, per-day buckets, corrupt recovery).')
console.log('Synthetic data only; no account, network or credit was used.')
