// Drive the usage/check-in/queue helpers the way the settings page does:
// read usage for every account (no credit spent) and report check-in state.
// Never claims unless `--claim <accountId>` is passed.
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveIdentity } from '../lib/identity.js'
import { CredentialStore } from '../lib/credentials.js'
import { readCheckin, readUsage, toCredits } from '../lib/usage.js'
import { readRoster } from '../lib/directory.js'
import { rankPool } from '../lib/pool.js'

const home = process.env.DSH_HOME || join(homedir(), '.dsh')
const store = new CredentialStore({ authFile: join(home, '.trae-auth.cn.json') })
const { identity } = await resolveIdentity()

const members = await store.members()
console.log(`members: ${members.length}`)
const rows = []
for (const member of members) {
  const credential = await store.usable(member.row)
  const row = { id: member.account.accountId, name: member.account.accountName }
  try {
    const snapshot = await readUsage(credential, { identity })
    row.credits = toCredits(snapshot)
    row.trial = snapshot.inTrial
  } catch (error) {
    row.creditsError = String(error?.message ?? error).slice(0, 140)
  }
  try {
    row.checkin = await readCheckin(credential, { identity })
  } catch (error) {
    row.checkinError = String(error?.message ?? error).slice(0, 120)
  }
  rows.push(row)
}

for (const row of rows) {
  console.log(
    `${row.name}: credits=${row.credits ? `${Math.round(row.credits.total)} (general ${Math.round(row.credits.generalAvailable)} / work ${Math.round(row.credits.workAvailable)})` : `ERR ${row.creditsError}`}` +
      ` | checkin=${row.checkin ? JSON.stringify(row.checkin) : `ERR ${row.checkinError}`}`,
  )
}

// Show the pool ranking with the facts it would use.
const ranked = rankPool(
  members.map((member, index) => ({
    ...member,
    credits: rows[index].credits
      ? { generalAvailable: rows[index].credits.generalAvailable, workAvailable: rows[index].credits.workAvailable, expiringSoon: rows[index].credits.expiry?.within7d?.total ?? 0, nearestExpiryMs: rows[index].credits.expiry?.within7d?.earliestExpiresAtMs }
      : undefined,
  })),
  Date.now(),
)
console.log('\npool order (if enabled):')
for (const row of ranked) console.log(`  ${row.account.accountName}${row.excludedBy ? ` [${row.excludedBy.kind}]` : ''}`)

const claimAt = process.argv.indexOf('--claim')
if (claimAt >= 0) {
  const id = process.argv[claimAt + 1]
  const member = members.find((entry) => entry.account.accountId === id || entry.account.accountName === id)
  if (member === undefined) {
    console.error('no such account')
    process.exit(1)
  }
  const { claimCheckin } = await import('../lib/usage.js')
  const result = await claimCheckin(await store.usable(member.row), { identity })
  console.log('\nclaim:', JSON.stringify(result))
}
void readFile
