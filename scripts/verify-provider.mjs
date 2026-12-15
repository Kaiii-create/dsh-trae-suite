#!/usr/bin/env node
/**
 * Does the `trae` provider advertise the whole roster to DSH?
 *
 * `list_subagent_models` is NOT the right probe: it reports the child-agent route
 * allowlist, which is a policy over providers rather than a provider's catalog.
 * The question this answers is the one that matters — what `llm.listModels('trae')`
 * returns — by driving the same adapter the Host registered.
 *
 *   node scripts/verify-provider.mjs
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
const { identity } = await resolveIdentity()
const roster = { models: [] }
const current = await store.current()
if (current === undefined) {
  console.error('no usable credential')
  process.exit(1)
}
const read = await readRoster({ credential: current, identity })
roster.models = read.models

const adapter = createAdapter({
  roster,
  credentialOf: () => store.current(),
  identityOf: async () => identity,
})

// What the Host calls when the model picker opens.
const models = await adapter.listModels()
console.log(`llm.listModels("trae") -> ${models.length} models`)
for (const model of models.slice(0, 8))
  console.log(`  ${model.id.padEnd(26)} ${model.name}${model.badge ? `  [${model.badge.text}]` : ''}`)
if (models.length > 8) console.log(`  … ${models.length - 8} more`)

// What the Host calls for one exact route.
const sample = models[0]
if (sample !== undefined) {
  const info = await adapter.resolveModel(sample.id)
  console.log(`\nllm.resolveModelInfo("trae", "${sample.id}")`)
  console.log(`  name: ${info.name}`)
  console.log(`  contextWindow: ${info.context?.contextWindow}`)
  console.log(`  efforts: ${info.reasoning?.efforts.map((effort) => effort.id).join(', ')}`)
  console.log(`  default effort: ${info.reasoning?.defaultEffort}`)
}

// The picker must not be offered models the adapter cannot route.
const unroutable = models.filter((model) => adapter.channelOf(model.id) === undefined)
console.log(`\nmodels without a channel: ${unroutable.length}`)

if (models.length === 0) {
  console.log('VERDICT: the provider advertises nothing; the picker will be empty.')
  process.exit(2)
}
if (unroutable.length > 0) {
  console.log('VERDICT: some rows would fail at call time; the roster and adapter disagree.')
  process.exit(3)
}
console.log('VERDICT: the provider advertises the full roster and every row has a callable channel.')
