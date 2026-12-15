// Round-trip: write a selection, see the offered list change, then restore.
import { readPrefs, updatePrefs, prefsPathOf } from '../lib/prefs.js'
import { selectModels } from '../lib/catalog.js'
import { readRoster } from '../lib/directory.js'
import { resolveIdentity } from '../lib/identity.js'
import { CredentialStore } from '../lib/credentials.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

const home = process.env.DSH_HOME || join(homedir(), '.dsh')
const prefsFile = prefsPathOf(home)
const store = new CredentialStore({ authFile: join(home, '.trae-auth.cn.json') })
const { identity } = await resolveIdentity()
const roster = await readRoster({ credential: await store.current(), identity })

const before = await readPrefs(prefsFile)
console.log('before:', JSON.stringify(before.enabledModelIds), '-> offers', selectModels(roster.models, before).length)

// Choose exactly two models.
const two = ['glm-5.3-flash', 'DeepSeek-V4-Pro']
await updatePrefs(prefsFile, (value) => ({ ...value, enabledModelIds: two }))
const after = await readPrefs(prefsFile)
const offered = selectModels(roster.models, after)
console.log('after :', JSON.stringify(after.enabledModelIds), '-> offers', offered.length, offered.map((m) => m.id).join(', '))

// Restore the previous selection so the user's file is as it was.
await updatePrefs(prefsFile, (value) => ({ ...value, enabledModelIds: before.enabledModelIds }))
const restored = await readPrefs(prefsFile)
console.log('restored:', JSON.stringify(restored.enabledModelIds), '-> offers', selectModels(roster.models, restored).length)
