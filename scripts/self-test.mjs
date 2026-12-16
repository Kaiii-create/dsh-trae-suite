#!/usr/bin/env node
/**
 * Self-test for the authorization Host half.
 *
 * Imports the REAL modules under a temporary directory with synthetic
 * credentials: no real account, no network, no Trae install. It pins the
 * behaviour that is expensive to get wrong — the merge must not drop accounts,
 * the account key must match the sibling plugin's formula, a torn or BOM-prefixed
 * file must be refused rather than overwritten, and a callback that disagrees
 * with itself must be rejected before anything reaches the vault.
 *
 *   node scripts/self-test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'

import { accountKey, listAccounts, loadVault, mergeCredential } from '../lib/vault.js'
import { CredentialStore } from '../lib/credentials.js'
import { authorizationUrl, credentialFromCallback } from '../lib/protocol.js'

const HOST = 'https://api.trae.cn'
const CLIENT_ID = 'ono9krqynydwx5'

/** A three-segment JWT with an unsigned payload, shaped like Trae's. */
function token(uid, exp = Math.floor(Date.now() / 1000) + 3600, idField = 'id') {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({ exp, data: { [idField]: uid, source_id: 'test-login-source', tenant_id: 'shared-platform-tenant', type: 'user' } }),
  ).toString('base64url')
  return `${header}.${payload}.fakeSignature`
}

const row = (uid, overrides = {}) => ({
  accessToken: token(uid),
  refreshToken: `test-refresh-${uid}`,
  userId: uid,
  accountName: `test-${uid}`,
  host: HOST,
  userRegion: 'CN',
  edition: 'cn',
  source: 'dsh',
  expiresAtMs: Date.now() + 3_600_000,
  ...overrides,
})

const callback = (uid, overrides = {}) =>
  new URLSearchParams({
    scope: 'solo',
    userJwt: JSON.stringify({
      Token: token(uid),
      RefreshToken: `test-refresh-${uid}`,
      RefreshExpireAt: new Date(Date.now() + 86_400_000).toISOString(),
    }),
    userInfo: JSON.stringify({ UserID: uid, ScreenName: `test-${uid}`, TenantID: 'shared-platform-tenant' }),
    ...overrides,
  })

/** A fetcher that answers only the two official paths, asserting the contract. */
function fakeFetch() {
  return async (url, options = {}) => {
    const parsed = new URL(url)
    assert.equal(parsed.origin, HOST)
    if (parsed.pathname.includes('ExchangeToken'))
      return new Response(
        JSON.stringify({
          Result: { Token: token('B'), RefreshToken: 'rotated-test-refresh-B', UserID: 'B', UserInfo: JSON.stringify({ UserID: 'B' }) },
        }),
      )
    assert.equal(parsed.pathname, '/trae/api/v2/pay/web_user_ent_usage')
    assert.equal(options.method, 'POST')
    assert.deepEqual(JSON.parse(options.body), { require_usage: true })
    assert.equal(options.headers.Origin, 'https://www.trae.cn')
    assert.match(options.headers.Authorization, /^Cloud-IDE-JWT /)
    return new Response(JSON.stringify({ code: 0, data: {} }))
  }
}

const folder = await mkdtemp(join(tmpdir(), 'dsh-trae-auth-test-'))
const vault = join(folder, '.trae-auth.cn.json')

try {
  // 1. A fresh vault is created by the first merge.
  let result = await mergeCredential(vault, row('A'))
  assert.equal(result.count, 1)
  assert.equal(result.updated, false)

  // 2. A second account is ADDED, not replaced, and the first keeps its exact bytes.
  const beforeSecond = await readFile(vault)
  result = await mergeCredential(vault, row('B'))
  assert.equal(result.count, 2)
  const afterSecond = await loadVault(vault)
  assert.deepEqual(
    afterSecond.document.credentials.find((item) => item.userId === 'A'),
    JSON.parse(beforeSecond.toString('utf8')).credentials[0],
  )
  assert.deepEqual(await readFile(result.backup), beforeSecond)

  // 3. Re-authorizing the SAME account UPDATES in place rather than appending.
  result = await mergeCredential(vault, row('A', { accountName: 'A-renamed' }))
  assert.equal(result.count, 2)
  assert.equal(result.updated, true)
  const afterThird = await loadVault(vault)
  assert.equal(afterThird.document.credentials.filter((item) => item.userId === 'A').length, 1)
  assert.equal(afterThird.document.credentials.find((item) => item.userId === 'A').accountName, 'A-renamed')
  assert.deepEqual(afterThird.document.credentials.map((item) => item.userId), ['A', 'B'])

  // A late response from a shared renewal cannot replace a newer browser login.
  const delayed = Promise.withResolvers()
  let exchanges = 0
  const store = new CredentialStore({ authFile: vault, fetchImpl: async () => { exchanges++; return delayed.promise } })
  const [previous] = await store.cnRows()
  const pending = Promise.all([store.refresh(previous), store.refresh(previous)])
  const login = row('A', { refreshToken: 'new-browser-authorization' })
  await store.save(login)
  store.reauthorized(accountKey(login))
  delayed.resolve(Response.json({ Result: { UserID: 'A', Token: token('A'), RefreshToken: 'stale-response' } }))
  await pending
  assert.equal(exchanges, 1)
  assert.equal((await store.cnRows())[0].refreshToken, login.refreshToken)

  // An unsuccessful renewal is not attempted on every settings read.
  const failed = new CredentialStore({ authFile: vault, fetchImpl: async () => { exchanges++; return new Response(null, { status: 503 }) } })
  await failed.refresh(login)
  await failed.refresh(login)
  assert.equal(exchanges, 2)

  // 4. The account key matches the sibling plugin's formula, so the pool sees one account.
  assert.equal(accountKey(row('A')), createHash('sha256').update('cn\0A').digest('hex').slice(0, 24))
  assert.match(accountKey(row('A')), /^[0-9a-f]{24}$/)

  // 5. No BOM is written: a BOM makes the sibling plugin refuse the file.
  const bytes = await readFile(vault)
  assert.notDeepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])

  // 6. The listed accounts carry no token material.
  const listed = await listAccounts(vault)
  assert.equal(listed.length, 2)
  assert.ok(listed.every((account) => !JSON.stringify(account).includes('test-refresh')))

  // 7. A torn file is refused, not treated as empty: merging onto "empty" would erase accounts.
  const broken = join(folder, 'broken.json')
  await writeFile(broken, '{broken')
  await assert.rejects(() => loadVault(broken), /格式不正确/)
  assert.equal(await readFile(broken, 'utf8'), '{broken')

  // 8. A BOM-prefixed file is refused for the same reason.
  const bom = join(folder, 'bom.json')
  await writeFile(bom, `\ufeff${JSON.stringify({ version: 2, credentials: [] })}`)
  await assert.rejects(() => loadVault(bom), /BOM/)

  // 9. A version-1 document is read as one credential and written back as version 2.
  const legacy = join(folder, 'legacy.json')
  await writeFile(legacy, JSON.stringify({ version: 1, credential: row('L') }))
  const legacyRead = await loadVault(legacy)
  assert.equal(legacyRead.document.version, 2)
  assert.equal(legacyRead.document.credentials.length, 1)
  assert.equal((await mergeCredential(legacy, row('M'))).count, 2)

  // 10. A credential whose host is not the CN gateway is refused before any write.
  const beforeReject = await readFile(vault)
  await assert.rejects(() => mergeCredential(vault, row('C', { host: 'https://example.invalid' })), /不完整/)
  assert.deepEqual(await readFile(vault), beforeReject)

  // 11. An expired credential is refused rather than saved as a dead account.
  await assert.rejects(() => mergeCredential(vault, row('D', { expiresAtMs: Date.now() + 1000 })), /已过期/)

  // 12. The callback parses into a credential filed under the token's own id.
  const parsed = await credentialFromCallback(callback('B'), fakeFetch())
  assert.equal(parsed.userId, 'B') // Desktop native data.id, not CLI data.user_id.
  assert.equal(parsed.edition, 'cn')
  assert.equal(parsed.host, HOST)
  assert.equal(parsed.userRegion, 'CN')
  assert.equal(parsed.tenantId, undefined) // Platform TenantID must not bill an enterprise tenant.

  // 13. Enterprise evidence is refused, in both shapes the sibling plugin checks.
  const saas = callback('B')
  saas.set('scope', 'saas')
  await assert.rejects(() => credentialFromCallback(saas, fakeFetch()), /企业租户/)
  const billingTenant = callback('B')
  billingTenant.set('userInfo', JSON.stringify({ UserID: 'B', account: { tenant_id: 'enterprise-billing-tenant' } }))
  await assert.rejects(() => credentialFromCallback(billingTenant, fakeFetch()), /企业租户/)

  // 14. A platform-only TenantID is NOT enterprise evidence and must pass.
  const platformOnly = callback('B')
  platformOnly.delete('scope')
  assert.equal((await credentialFromCallback(platformOnly, fakeFetch())).userId, 'B')

  // 15. A CLI-shaped JWT uses data.user_id and still resolves.
  const cli = callback('B')
  cli.set('userJwt', JSON.stringify({ Token: token('B', Math.floor(Date.now() / 1000) + 3600, 'user_id'), RefreshToken: 'test-refresh-B' }))
  assert.equal((await credentialFromCallback(cli, fakeFetch())).userId, 'B')

  // 16. source_id is a login source, not an account id: no id means no save.
  const missingId = callback('B')
  missingId.set('userJwt', JSON.stringify({ Token: token('B', Math.floor(Date.now() / 1000) + 3600, 'source_id'), RefreshToken: 'test-refresh-B' }))
  await assert.rejects(() => credentialFromCallback(missingId, fakeFetch()), /没有可识别的账号 ID/)

  // 17. A token and a UserInfo that disagree are refused.
  const mismatch = callback('B')
  mismatch.set('userInfo', JSON.stringify({ UserID: 'OTHER' }))
  await assert.rejects(() => credentialFromCallback(mismatch, fakeFetch()), /身份不一致/)

  // 18. A callback with no JWT is exchanged, and the callback's own Host is ignored.
  const legacyFlow = new URLSearchParams({ isRedirect: 'true', scope: 'solo', refreshToken: 'new-browser-test-refresh' })
  const exchanged = await credentialFromCallback(legacyFlow, fakeFetch())
  assert.equal(exchanged.refreshToken, 'rotated-test-refresh-B')
  assert.equal(exchanged.userId, 'B')
  const foreignHost = callback('B')
  foreignHost.set('host', 'http://127.0.0.1:9/never-contact-this')
  assert.equal((await credentialFromCallback(foreignHost, fakeFetch())).host, HOST)

  // 19. A rejected verification is a refusal, never a save.
  await assert.rejects(
    () => credentialFromCallback(callback('B'), async () => new Response(JSON.stringify({ code: 1001 }), { status: 401 })),
    /认证未通过/,
  )
  // A CN success may omit `code`; an unrecognised body may not.
  assert.equal(
    (await credentialFromCallback(callback('B'), async () => new Response(JSON.stringify({ usage_summary: {}, user_entitlement_pack_list: [] })))).userId,
    'B',
  )
  await assert.rejects(() => credentialFromCallback(callback('B'), async () => new Response('{}')), /无法确认认证成功/)

  // 20. An expired access token is refused before verification is even attempted.
  const expired = callback('B')
  expired.set('userJwt', JSON.stringify({ Token: token('B', 1), RefreshToken: 'test-refresh-B' }))
  await assert.rejects(() => credentialFromCallback(expired, fakeFetch()), /已过期/)

  // 21. The authorization URL points at the official site and carries this flow's trace.
  const url = new URL(
    authorizationUrl('http://127.0.0.1:65015/plugins/dsh-trae-suite/authorize/abc', { machineId: 'm', deviceId: 'd' }, 'trace-1'),
  )
  assert.equal(url.origin, 'https://www.trae.cn')
  assert.equal(url.pathname, '/authorization')
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID)
  assert.equal(url.searchParams.get('login_trace_id'), 'trace-1')
  assert.equal(url.searchParams.get('auth_callback_url'), 'http://127.0.0.1:65015/plugins/dsh-trae-suite/authorize/abc')
  assert.equal(url.searchParams.get('device_id'), 'd')

  console.log('PASS: additive merge, in-place update by the sibling account key, exact backup, no BOM, torn/BOM refusal,')
  console.log('      v1 upgrade, host/expiry guards, token-free listing, callback identity/enterprise/exchange/expiry checks,')
  console.log('      fixed official host, and the authorization URL contract.')
  console.log('Synthetic credentials and a temporary directory only. No real account or network authentication was used.')
} finally {
  const cleanup = resolve(folder)
  if (dirname(cleanup) !== resolve(tmpdir()) || !cleanup.split(/[\\/]/).at(-1).startsWith('dsh-trae-auth-test-'))
    throw new Error('Test cleanup path mismatch')
  await rm(cleanup, { recursive: true, force: true })
}
