/** Chat input uses a Trae resource id. Image generation is a separate API. */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { CN_CHAT_HOST } from './directory.js'
import { buildHeaders } from './identity.js'
import { TaskInputError } from './task-prompt.js'

const failed = (stage) => new TaskInputError('IMAGE_UPLOAD_FAILED',
  'Trae 图片' + stage + '失败，已停止本次提问，没有在缺图的情况下请求模型。')

export const unsupportedImage = () => new TaskInputError('UNSUPPORTED_CONTENT',
  '当前请求无法读取图片，请选择支持图片的 Trae 模型并通过 DSH 重新附图。')

const MAX_BYTES = 1048576
const CACHE_TTL_MS = 30 * 60_000

async function readImage(block, attachments, signal) {
  const ref = block.attachment
  if (!ref || typeof attachments?.readImageRequest !== 'function') throw unsupportedImage()
  const target = {
    width: ref.width || 1568, height: ref.height || 1568,
    maxImageBytes: MAX_BYTES, imageTargetBytes: MAX_BYTES / 2,
  }
  try {
    const image = await attachments.readImageRequest(ref, target, signal)
    return {
      data: Buffer.from(image.data, typeof image.data === 'string' ? 'base64' : undefined),
      width: image.width ?? ref.width, height: image.height ?? ref.height,
      mediaType: image.mediaType ?? ref.mediaType,
    }
  } catch {
    signal?.throwIfAborted()
    throw failed('读取')
  }
}

/** Share only confirmed resource ids, never file bytes, across steps of one DSH session. */
export function taskImageResolver({ cache, sessionId, enabled, resolveAttachments, ...request }) {
  const entries = sessionId ? cache : new Map()
  function keyOf(block) {
    const id = block.attachment?.attachmentId
    return id && JSON.stringify([String(request.credential.userId), sessionId, id])
  }
  function cachedImage(block) {
    const key = keyOf(block)
    const saved = enabled && key && entries.get(key)
    if (saved && saved.expires > Date.now()) return saved.id
    if (saved) entries.delete(key)
  }
  async function resolveImage(block) {
    if (!enabled) throw unsupportedImage()
    const saved = cachedImage(block)
    if (saved) return saved
    const image = await readImage(block, resolveAttachments?.(), request.signal)
    const id = await uploadTaskImage({ ...request, image })
    const key = keyOf(block)
    if (key) {
      entries.set(key, { id, expires: Date.now() + CACHE_TTL_MS })
      if (entries.size > 64) entries.delete(entries.keys().next().value)
    }
    return id
  }
  return { cachedImage, resolveImage }
}

// The CN personal ImageX endpoint uses AWS Signature V4 with a temporary grant.
// Sign exactly the query and body we send. No user account header goes here.
const imageHost = 'imagex.bytedanceapi.com'
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const hmac = (key, value) => createHmac('sha256', key).update(value).digest()

function imageRequest(grant, action, key, payload) {
  const method = payload ? 'POST' : 'GET'
  const body = payload ? JSON.stringify(payload) : ''
  const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
  const fields = { Action: action, ServiceId: grant.service_id, Version: '2018-08-01' }
  if (key) fields.StoreKeys = key
  const query = Object.keys(fields).sort().map((name) => name + '=' + encodeURIComponent(fields[name])).join('&')
  const digest = sha256(body)
  const headers = {
    'content-type': 'application/json', host: imageHost,
    'x-amz-content-sha256': digest, 'x-amz-date': date, 'x-amz-security-token': grant.session_token,
  }
  const names = Object.keys(headers).sort()
  const signed = names.join(';')
  const lines = names.map((name) => name + ':' + headers[name] + '\n').join('')
  const request = [method, '/', query, lines, signed, digest].join('\n')
  const scope = [date.slice(0, 8), 'cn-north-1', 'imagex', 'aws4_request']
  const stringToSign = ['AWS4-HMAC-SHA256', date, scope.join('/'), sha256(request)].join('\n')
  const signature = hmac(scope.reduce(hmac, 'AWS4' + grant.secret_access_key), stringToSign).toString('hex')
  headers.Authorization = 'AWS4-HMAC-SHA256 Credential=' + grant.access_key_id + '/' + scope.join('/') +
    ', SignedHeaders=' + signed + ', Signature=' + signature
  return { url: 'https://' + imageHost + '/?' + query, init: { method, headers, ...(body && { body }) } }
}

export async function uploadTaskImage({ credential, identity, image, fetchImpl = fetch, signal }) {
  const { data, mediaType, width, height } = image
  if (!Buffer.isBuffer(data) || !data.length || data.length > MAX_BYTES ||
      !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType) ||
      !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw failed('读取')
  }
  let stage = '申请上传凭据'
  async function post(path, body) {
    const response = await fetchImpl(CN_CHAT_HOST + '/api/ide/v1/' + path, {
      method: 'POST', headers: buildHeaders(credential, identity), body: JSON.stringify(body), redirect: 'error', signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw failed(stage)
    }
    const result = await response.json()
    if (!result || (result.code !== undefined && Number(result.code) !== 0)) throw failed(stage)
    return result.data ?? result
  }
  try {
    const grant = await post('get_resource_upload_token', {})
    if (!grant.access_key_id || !grant.secret_access_key || !grant.session_token || !grant.service_id) throw failed(stage)
    async function imageX(action, key, payload) {
      const { url, init } = imageRequest(grant, action, key, payload)
      const response = await fetchImpl(url, { ...init, redirect: 'error', signal })
      const json = await response.json()
      if (!response.ok || !json.Result || json.ResponseMetadata?.Error) throw failed(stage)
      return json.Result
    }
    stage = '申请上传地址'
    const extension = mediaType.split('/')[1]
    const target = 'cn/' + credential.userId + '/image/' + Date.now() + '_' +
      randomBytes(6).toString('hex') + '_' + extension + '_' + width + 'x' + height
    const address = (await imageX('ApplyImageUpload', target)).UploadAddress
    const host = address?.UploadHosts?.[0]
    const store = address?.StoreInfos?.[0]
    const uri = store?.StoreUri
    if (typeof host !== 'string' || !/^tos-[a-z0-9-]+\.bytedancevod\.com$/i.test(host) ||
        typeof uri !== 'string' || !/^\/?[\w.-]+\/[\w./-]+$/.test(uri) || uri.split('/').includes('..') ||
        !address.SessionKey || !store.Auth) throw failed(stage)
    // Only the per-object grant goes to storage, never the account headers.
    stage = '上传'
    const stored = await fetchImpl('https://' + host + '/' + uri.replace(/^\//, ''), {
      method: 'PUT', redirect: 'error', signal, body: data,
      headers: { 'Content-Type': mediaType, 'Content-CRC32': crc32(data).toString(16).padStart(8, '0'), Authorization: store.Auth },
    })
    await stored.body?.cancel()
    if (!stored.ok) throw failed(stage)
    stage = '提交'
    const commit = await imageX('CommitImageUpload', undefined, {
      SessionKey: address.SessionKey, SuccessOids: [uri],
    })
    const imageId = commit.Results?.[0]?.Uri
    if (!imageId || imageId !== uri) throw failed(stage)
    stage = '内容检查'
    const checked = await post('check_content', { uri: imageId })
    if (checked.pass !== true) throw failed(stage)
    return imageId
  } catch {
    signal?.throwIfAborted()
    throw failed(stage)
  }
}
