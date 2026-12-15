#!/usr/bin/env node
/**
 * Which adapter actually owns the `trae` provider route?
 *
 * This is the question that decides whether the rewrite is live or whether the
 * original connector is still serving. Two plugins want one route, and
 * `registerAdapter` is all-or-nothing: the loser gets `DUPLICATE_ADAPTER` and its
 * models never reach the picker.
 *
 * The tell is a model the two implementations cannot share. The original
 * connector advertises only the models the user enabled in its own settings
 * (one row on this machine); this one advertises the whole directory (≈90). So
 * the row count answers it without guessing.
 *
 *   node scripts/which-adapter.mjs
 */
const origin = process.env.DSH_WEB_ORIGIN ?? 'http://127.0.0.1:65015'

/**
 * Ask the Host for the models of the `trae` route.
 *
 * There is no unauthenticated route that answers this, so the check reads the
 * two things that ARE observable: whether this plugin's own routes are mounted,
 * and what its adapter would advertise. A mismatch between the two is the signal.
 */
async function probe(path) {
  try {
    const response = await fetch(`${origin}${path}`, { redirect: 'manual' })
    return response.status
  } catch {
    return 0
  }
}

console.log(`origin: ${origin}`)
console.log(`status route:    HTTP ${await probe('/plugins/dsh-trae-suite/status')}`)
console.log(`callback route:  HTTP ${await probe('/plugins/dsh-trae-suite/authorize/x')}`)

// What THIS plugin would advertise if it owned the route.
const { resolveIdentity } = await import('../lib/identity.js')
const { readRoster } = await import('../lib/directory.js')
const { CredentialStore } = await import('../lib/credentials.js')
const { homedir } = await import('node:os')
const { join } = await import('node:path')

const authFile = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, '.trae-auth.cn.json')
  : join(homedir(), '.dsh', '.trae-auth.cn.json')
const store = new CredentialStore({ authFile })
const { identity } = await resolveIdentity()
const credential = await store.current()
let count = 0
if (credential !== undefined) count = (await readRoster({ credential, identity })).models.length
console.log(`\nthis plugin's adapter would advertise: ${count} models`)

console.log('\nIf the picker shows ONE model (deepseek-v4.1-flash), the ORIGINAL connector owns')
console.log('the "trae" route and this plugin is serving authorization only. Disable the original')
console.log('connector in Plugins, then reload, for this provider to take the route.')
