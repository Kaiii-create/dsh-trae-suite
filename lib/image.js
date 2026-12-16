/**
 * Trae text-to-image.
 *
 * THE PROTOCOL, measured against a live CN account:
 *   1. POST /api/ide/v1/tool_text_to_image  with ONLY `{prompt, image_size?}`
 *      — any extra field (mode_type, session_id, image_urls, watermark, …) is
 *      answered 400 with an empty body. The answer is a flat
 *      `{message, uri}` (no `{code,data}` envelope).
 *   2. POST /api/ide/v1/get_resource_url  with ONLY `{uri_list:[uri]}`
 *      — the answer is `{url_map:{[uri]: <signed CDN url>}}`. Other shapes
 *      (`{uri}`, `{path}`, `{uris:[…]}`, a GET) return 200 with an EMPTY url_map,
 *      which is why the body must be exactly this.
 *   3. GET the signed URL with NO Trae headers: the signature is in the query.
 *      This step does NOT generate again and costs nothing.
 *
 * A single image at 1920x1920 costs roughly 8.8 credits on a CN personal account.
 * That price is why a failure has a cooldown: retrying a failed generation buys
 * another image.
 */

/** The generation endpoint. */
const TEXT_TO_IMAGE_PATH = '/api/ide/v1/tool_text_to_image'
/** The signed-URL resolver. */
const RESOURCE_URL_PATH = '/api/ide/v1/get_resource_url'
/** The image model the service uses. */
const IMAGE_MODEL = 'seedream_5'
/** A generous timeout: a real generation takes 15-45 seconds. */
const TIMEOUT_MS = 180_000
/** After a billable failure, wait this long before trying again. */
const FAILURE_COOLDOWN_MS = 30_000

/** An image failure carrying a stable code the caller can switch on. */
export class ImageError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'ImageError'
    this.code = code
  }
}

/** Total pixels must land in this range or upstream refuses the request. */
const MIN_PIXELS = 3_686_400
const MAX_PIXELS = 16_777_216
/** Named presets the service accepts. */
const PRESETS = { '2k': '2048x2048', '3k': '3072x3072', '4k': '4096x4096' }

/**
 * Validate and normalise a requested size.
 *
 * Checked here, before any request: a too-small size is refused by upstream
 * AFTER the request, and the error reads like an account problem. Catching it
 * locally costs nothing and explains itself.
 */
export function normalizeSize(size) {
  if (size === undefined || size === null || size === '') return '1920x1920'
  const raw = String(size).trim().toLowerCase()
  if (Object.hasOwn(PRESETS, raw)) return PRESETS[raw]
  const match = /^(\d{3,5})x(\d{3,5})$/.exec(raw)
  if (match === null) throw new ImageError(`图片尺寸格式不正确：${size}（用 宽x高，如 2048x2048，或 2k/3k/4k）`, 'INVALID_ARGS')
  const width = Number(match[1])
  const height = Number(match[2])
  const pixels = width * height
  if (pixels < MIN_PIXELS || pixels > MAX_PIXELS)
    throw new ImageError(`图片尺寸 ${width}x${height} 的总像素 ${pixels} 不在 ${MIN_PIXELS}~${MAX_PIXELS} 之间；过小会被上游拒绝。`, 'INVALID_ARGS')
  return `${width}x${height}`
}

/**
 * Turn the generation response into its uri and optional credit figure.
 *
 * The success response is flat (`{message, uri}`) — there is no `{code,data}`
 * envelope — so a `code` field means a business refusal.
 */
export function parseImageResponse(json) {
  if (json === null || typeof json !== 'object') throw new ImageError('Trae 生图应答不是对象。', 'EMPTY_RESULT')
  const code = json.code ?? json.Code
  if (code !== undefined && String(code) !== '0') throw new ImageError('Trae 拒绝了生图请求。', 'REJECTED')
  const uri = typeof json.uri === 'string' ? json.uri.trim() : ''
  if (uri === '') throw new ImageError('生图结果不确定，请先确认积分，勿重复提交。', 'EMPTY_RESULT')
  const credit = typeof json.credit === 'number' && Number.isFinite(json.credit) ? json.credit : undefined
  return { uri, ...(credit === undefined ? {} : { credit }) }
}

/**
 * The signed URL for one image object key.
 *
 * `uri_list` must be the ONLY key in the body: every other shape returns an
 * empty `url_map` without an error, which looks like "no image" rather than
 * "wrong request".
 */
export function signedUrlOf(body, uri) {
  const map = body?.url_map
  if (map === null || typeof map !== 'object') throw new ImageError('取图应答里没有 url_map。', 'IMAGE_UNAVAILABLE')
  const url = map[uri]
  if (typeof url !== 'string' || !url.startsWith('https://')) throw new ImageError('图片已生成，但没有有效的下载地址。', 'IMAGE_UNAVAILABLE')
  return url
}

/** A fetch that keeps its error message short and safe. */
async function requestJson(fetchImpl, url, options) {
  try {
    const response = await fetchImpl(url, { ...options, redirect: 'error' })
    if (response.ok) return await response.json()
    await response.body?.cancel().catch(() => {})
    const code = [401, 403].includes(response.status) ? 'AUTH' : response.status === 429 ? 'RATE_LIMIT' : 'UPSTREAM'
    throw new ImageError(`Trae 生图接口返回 HTTP ${response.status}。`, code)
  } catch (error) {
    if (error instanceof ImageError) throw error
    throw new ImageError('生图请求中断，扣费状态未知，请先核对积分，勿重复提交。', 'EMPTY_RESULT')
  }
}

/**
 * Generate one image and bring its bytes back.
 *
 * Three steps, each with its own error code so the caller can tell "the
 * generation was refused (nothing charged)" from "the image exists but could
 * not be downloaded (charged, no pixels)" — the second must NEVER be retried the
 * same way, because that buys another image.
 */
export async function generateImage({ prompt, size, credential, identity, buildHeaders, fetchImpl = fetch, signal }) {
  if (typeof prompt !== 'string' || prompt.trim() === '') throw new ImageError('prompt 不能为空。', 'INVALID_ARGS')
  const imageSize = normalizeSize(size)
  const base = 'https://trae-api-cn.mchost.guru'
  const headers = buildHeaders(credential, identity)
  const deadline = (ms) => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
  signal?.throwIfAborted()

  // 1. Generate. Body carries prompt and size only.
  const generated = await requestJson(fetchImpl, `${base}${TEXT_TO_IMAGE_PATH}`, {
    method: 'POST', headers, body: JSON.stringify({ prompt: prompt.trim(), image_size: imageSize }), signal: deadline(TIMEOUT_MS),
  })
  const { uri, credit } = parseImageResponse(generated)

  // 2. Resolve the signed URL. `uri_list` is the only key the upstream accepts.
  try {
    const body = await requestJson(fetchImpl, `${base}${RESOURCE_URL_PATH}`, {
      method: 'POST', headers, body: JSON.stringify({ uri_list: [uri] }), signal: deadline(60_000),
    })
    // 3. Download without Trae headers. Never expose a signed URL on failure.
    const response = await fetchImpl(signedUrlOf(body, uri), { headers: { Accept: 'image/*' }, signal: deadline(120_000) })
    if (!response.ok) throw new Error()
    const bytes = Buffer.from(await response.arrayBuffer())
    const mimeType = sniffMime(bytes)
    if (!mimeType) throw new Error()
    return { uri, bytes, mimeType, size: imageSize, prompt: prompt.trim(), model: IMAGE_MODEL, ...(credit === undefined ? {} : { credit }) }
  } catch {
    throw new ImageError('图片已生成，但未能取回有效图片，可能已扣费，勿重复提交。', 'IMAGE_UNAVAILABLE')
  }
}

/** The image type from its magic bytes, when the CDN does not say. */
function sniffMime(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer.toString('hex', 0, 8) === '89504e470d0a1a0a') return 'image/png'
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (/^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6))) return 'image/gif'
}

/** The file extension for a media type. */
export function extensionOf(mimeType) {
  if (mimeType === 'image/png') return 'png'
  if (mimeType === 'image/webp') return 'webp'
  if (mimeType === 'image/gif') return 'gif'
  return 'jpg'
}

/** The cooldown after a failure that may have already spent credit. */
export function cooldownAfter(code) {
  return ['IMAGE_UNAVAILABLE', 'EMPTY_RESULT', 'UPSTREAM'].includes(code) ? FAILURE_COOLDOWN_MS : 0
}
