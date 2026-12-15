// What the picker sees now: the roster filtered by the saved prefs.
import { readRoster } from '../lib/directory.js'
import { resolveIdentity } from '../lib/identity.js'
import { CredentialStore } from '../lib/credentials.js'
import { readPrefs } from '../lib/prefs.js'
import { selectModels } from '../lib/catalog.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

const home = process.env.DSH_HOME || join(homedir(), '.dsh')
const store = new CredentialStore({ authFile: join(home, '.trae-auth.cn.json') })
const credential = await store.current()
const { identity } = await resolveIdentity()
const roster = await readRoster({ credential, identity })
const prefs = await readPrefs(join(home, '.trae-prefs.cn.json'))
const offered = selectModels(roster.models, prefs)
console.log('roster:', roster.models.length, 'models')
console.log('offered with current prefs:', offered.length)
console.log('offered ids:', offered.map((model) => model.id).join(', '))
console.log('prefs enabledModelIds:', JSON.stringify(prefs.enabledModelIds))
