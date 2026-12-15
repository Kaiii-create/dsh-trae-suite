#!/usr/bin/env node
/**
 * Why does the model picker show one model instead of the whole roster?
 *
 * `list_subagent_models` reported a single row (`deepseek-v4.1-flash`), which is
 * exactly one of the models the ORIGINAL connector advertises. That points at
 * one of three things, and this script tells them apart without guessing:
 *
 *   1. the roster never loaded (the warm read failed and stayed empty),
 *   2. the roster loaded but `listModels` was never asked,
 *   3. something downstream filters to one row.
 *
 * It prints what this plugin's own modules return for the same inputs the Host
 * would supply.
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveIdentity } from '../lib/identity.js'
import { readRoster } from '../lib/directory.js'
import { createAdapter } from '../lib/adapter.js'
import { CredentialStore } from '../lib/credentials.js'

const authFile = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, '.trae-auth.cn.json')
  : join(homedir(), '.dsh', '.trae-auth.cn.json')

const store = new CredentialStore({ authFile })
const rows = await store.accounts()
console.log(`vault: ${rows.length} account(s) — ${rows.map((row) => row.accountName).join(', ')}`)

const current = await store.current()
console.log(`current: ${current === undefined ? 'NONE' : `${current.accountName} · expires ${new Date(current.expiresAtMs).toISOString()}`}`)

const { identity, fallback } = await resolveIdentity()
console.log(`identity: ${fallback ? 'FALLBACK' : 'from install'} · device ${identity.deviceId}`)

if (current === undefined) {
  console.log('\nVERDICT: the store has no usable credential, so listModels returns [].')
  process.exit(1)
}

const roster = { models: [] }
const next = await readRoster({ credential: current, identity })
roster.models = next.models
console.log(`roster: ${next.models.length} models`)

const adapter = createAdapter({ roster, credentialOf: () => store.current(), identityOf: async () => identity })
const listed = await adapter.listModels()
console.log(`adapter.listModels(): ${listed.length} rows`)
console.log(`  first 5: ${listed.slice(0, 5).map((row) => row.id).join(', ')}`)

const resolved = await adapter.resolveModel(listed[0]?.id ?? 'glm-5.2')
console.log(`resolveModel(${resolved.id}): context ${resolved.context?.contextWindow} efforts ${resolved.reasoning?.efforts.length}`)

if (listed.length <= 1) {
  console.log('\nVERDICT: the adapter itself is wrong — it should have returned the whole roster.')
  process.exit(2)
}
console.log('\nVERDICT: the adapter returns the whole roster, so the one-row answer comes from')
console.log('something else (a stale warm read at activation, or a downstream filter).')
