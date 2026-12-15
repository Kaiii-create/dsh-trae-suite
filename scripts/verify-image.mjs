#!/usr/bin/env node
/**
 * Generate one real image through the rewritten image module and write it to
 * disk, so the whole three-step protocol is exercised against the live service.
 *
 * THIS SPENDS CREDIT (roughly 8.8 on a CN personal account at 1920x1920).
 * It is the only script here that does, and it is opt-in: pass `--go`.
 *
 *   node scripts/verify-image.mjs --go [--prompt "…"] [--size 1920x1920]
 */
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { resolveIdentity, buildHeaders } from '../lib/identity.js'
import { CredentialStore } from '../lib/credentials.js'
import { extensionOf, generateImage } from '../lib/image.js'

if (!process.argv.includes('--go')) {
  console.log('This script spends credit (~8.8 per 1920x1920 image). Re-run with --go to confirm.')
  process.exit(0)
}

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback
}
const prompt = arg('prompt', 'a calm lake at sunrise, minimal landscape painting')
const size = arg('size', '1920x1920')

const authFile = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, '.trae-auth.cn.json')
  : join(homedir(), '.dsh', '.trae-auth.cn.json')
const store = new CredentialStore({ authFile })
const credential = await store.current()
if (credential === undefined) {
  console.error('no usable credential')
  process.exit(1)
}
const { identity } = await resolveIdentity()
console.log(`account: ${credential.accountName}`)
console.log(`prompt: ${prompt}`)
console.log(`size: ${size}`)

const started = Date.now()
try {
  const image = await generateImage({
    prompt,
    size,
    credential,
    identity,
    buildHeaders,
    log: (line) => console.log(line),
  })
  const dir = resolve(process.cwd(), 'trae-images')
  await mkdir(dir, { recursive: true })
  const name = `verify-${new Date().toISOString().replace(/[:.]/g, '-')}.${extensionOf(image.mimeType)}`
  const file = join(dir, name)
  await writeFile(file, image.bytes)
  console.log(`\nOK: ${image.bytes.length} bytes, ${image.mimeType}, ${Date.now() - started}ms`)
  console.log(`saved: ${file}`)
  console.log(`uri (object key, not a URL): ${image.uri}`)
  if (image.credit !== undefined) console.log(`credit reported by upstream: ${image.credit}`)
} catch (error) {
  console.log(`\nFAILED after ${Date.now() - started}ms: [${error.code ?? 'ERROR'}] ${error.message}`)
  process.exit(2)
}
