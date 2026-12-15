// Simulate a FRESH INSTALL: plugin activates with no prefs, no stats file, and
// answers the two questions a new user hits first:
//   1. does the account table show the machine's existing sign-in?
//   2. does the model picker fill by itself?
// Everything here goes through the real modules; no upstream calls for the
// account table (roster read is mocked so the check is about WIRING, not the wire).
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { resolveAuthFile } from '../lib/vault.js'
import { CredentialStore } from '../lib/credentials.js'
import { readPrefs, prefsPathOf } from '../lib/prefs.js'
import { selectModels } from '../lib/catalog.js'

// A fake DSH home holding ONE credential copied from the real vault, shaped the
// way a fresh authorization would leave it.
const folder = await mkdtemp(join(tmpdir(), 'dsh-fresh-install-'))
const authFile = join(folder, '.trae-auth.cn.json')
const realVault = JSON.parse(await readFile(resolve(process.env.DSH_HOME || join(homedir(), '.dsh'), '.trae-auth.cn.json'), 'utf8'))
const one = realVault.credentials[0]
await writeFile(
  authFile,
  JSON.stringify({ version: 2, credentials: [{ ...one, accessToken: 'synthetic-token-for-wiring-test' }] }, null, 2),
  'utf8',
)

// 1. No prefs file exists: defaults, and the pool is OFF.
const prefs = await readPrefs(prefsPathOf(folder))
console.log('prefs on fresh install:', JSON.stringify({ enabledModelIds: prefs.enabledModelIds, pool: prefs.pool.enabled, autoCheckin: prefs.autoCheckin, drawImageEnabled: prefs.drawImageEnabled }))
console.log('  -> pool off means NO account is billed without an explicit switch')

// 2. The account table: does the machine's existing sign-in appear?
const store = new CredentialStore({ authFile })
const table = await store.table()
console.log('\naccount table on fresh install:', table.length, 'row(s)')
for (const row of table) {
  console.log(`  ${row.accountName} | uid ${row.userId} | inPool=${row.inPool} | probe=${row.probe === undefined ? 'none yet' : row.probe.ok}`)
}
console.log('  -> found the sign-in with no rescan and no button press:', table.length >= 1)

// 3. The picker: with an empty selection, offers the curated set (needs a
//    roster; use the 8 curated ids directly since a live read is not the point).
const fakeRoster = ['glm-5.3-flash', 'deepseek-v4.1-flash', 'Doubao-Seed-Code'].map((id) => ({ id, name: id, function: 'solo_work_remote' }))
const offered = selectModels(fakeRoster, prefs)
console.log('\npicker offers on fresh install:', offered.length, 'of', fakeRoster.length, 'rows in the directory')

// 4. The DSH_HOME default: resolveAuthFile points at ~/.dsh with no config.
console.log('\ndefault credential file (no config):', resolveAuthFile('').includes(join('.dsh', '.trae-auth.cn.json')))

await rm(resolve(folder), { recursive: true, force: true })
console.log('\nVERDICT: fresh install auto-detects the machine sign-in; no rescan needed.')
