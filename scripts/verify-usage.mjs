#!/usr/bin/env node
/**
 * Display one real Trae account's usage and check-in state.
 *
 * Read-only: it calls the credits snapshot and the check-in STATUS, never the
 * claim. This is the check that the parsers in `lib/usage.js` match what the
 * upstream actually sends — a nested field renamed upstream must show up here
 * rather than as a wrong number on the settings page.
 *
 *   node scripts/verify-usage.mjs [--account N]
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveIdentity } from '../lib/identity.js'
import { parseUsageSnapshot, readCheckin, readUsage, toCredits } from '../lib/usage.js'

const authFile = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, '.trae-auth.cn.json')
  : join(homedir(), '.dsh', '.trae-auth.cn.json')
const vault = JSON.parse(await readFile(authFile, 'utf8'))
const rows = (Array.isArray(vault.credentials) ? vault.credentials : []).filter(
  (row) => (row.edition ?? 'cn') === 'cn' && Number(row.expiresAtMs ?? 0) > Date.now(),
)
const at = process.argv.indexOf('--account')
const credential = rows[at >= 0 ? Number(process.argv[at + 1] ?? 0) : 0]
if (credential === undefined) {
  console.error('no unexpired CN credential')
  process.exit(1)
}
console.log(`account: ${credential.accountName} · uid ${credential.userId}`)

const { identity } = await resolveIdentity()
console.log(`device: ${identity.deviceId}`)

// 1. The credits snapshot, through the real parser.
try {
  const snapshot = await readUsage(credential, { identity })
  console.log('\n=== credits snapshot ===')
  console.log(`billing: credits=${snapshot.isCreditsBilling} dollar=${snapshot.isDollarUsageBilling} trial=${snapshot.inTrial}`)
  console.log(`summary: total=${snapshot.summary.totalAmount} consumed=${snapshot.summary.consumedAmount}`)
  console.log(`packs: ${snapshot.packs.length}`)
  for (const pack of snapshot.packs.slice(0, 6)) {
    console.log(
      `  - ${pack.displayDesc || '(no description)'} | limit=${pack.creditsLimit ?? '?'} used=${pack.consumedCredits ?? '?'} end=${pack.endTimeMs ? new Date(pack.endTimeMs).toISOString() : '-'}`,
    )
  }
  const credits = toCredits(snapshot)
  console.log(`projected: total=${credits.total} general=${credits.generalAvailable} work=${credits.workAvailable}`)
  if (credits.expiry.within7d !== undefined)
    console.log(`  expiring within 7d: ${credits.expiry.within7d.total} (earliest ${new Date(credits.expiry.within7d.earliestExpiresAtMs).toISOString()})`)
} catch (error) {
  console.log(`\ncredits snapshot FAILED: ${error.message}`)
}

// 2. Check-in STATUS only — never the claim.
try {
  const checkin = await readCheckin(credential, { identity })
  console.log('\n=== check-in status (read-only) ===')
  console.log(JSON.stringify(checkin))
  if (!checkin.enabled) console.log('check-in is not offered on this account')
  else if (checkin.checkedIn) console.log('this account already claimed today')
  else if (checkin.didCheckedIn) console.log('this DEVICE already used today\'s allowance')
  else console.log('claimable today')
} catch (error) {
  console.log(`\ncheck-in status FAILED: ${error.message}`)
}

console.log('\nNo claim was sent; this script only reads.')
void parseUsageSnapshot
