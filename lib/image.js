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
  if (PRESETS[raw] !== undefined) return PRESETS[raw]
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
  if (code !== undefined && String(code) !== '0')
    throw new ImageError(`Trae 生图被拒绝（code ${code}${typeof json.message === 'string' ? `：${String(json.message).slice(0, 160)}` : ''}）`, 'REJECTED')
  const uri = typeof json.uri === 'string' ? json.uri.trim() : ''
  if (uri === '')
    throw new ImageError(
      `Trae 生图应答里没有图片地址（message=${typeof json.message === 'string' ? json.message.slice(0, 120) : '—'}）`,
      'EMPTY_RESULT',
    )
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
  if (typeof url !== 'string' || url === '') throw new ImageError(`url_map 里没有这个 key（${uri}）；图片已生成，但它没有给出下载地址。`, 'IMAGE_UNAVAILABLE')
  return url
}

/** A fetch that keeps its error message short and safe. */
async function requestJson(url, options, label, timeoutMs = TIMEOUT_MS) {
  let response
  try {
    response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    throw new ImageError(`${label}：请求发不出去（${String(error?.message ?? error).slice(0, 160)}）`, 'NO_ROUTE')
  }
  const text = await response.text()
  if (!response.ok) {
    const tail = text === '' ? '' : `：${text.slice(0, 200)}`
    // A 401/403 on the GENERATION hop is a credential problem; 429 is a limit.
    const code = response.status === 401 || response.status === 403 ? 'AUTH' : response.status === 429 ? 'RATE_LIMIT' : 'UPSTREAM'
    throw new ImageError(`${label} 返回 HTTP ${response.status}${tail}`, code)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new ImageError(`${label} 的应答不是 JSON（HTTP 200）：${text.slice(0, 200)}`, 'UPSTREAM')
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
export async function generateImage({ prompt, size, credential, identity, buildHeaders, fetchImpl = fetch, log = () => {} }) {
  if (typeof prompt !== 'string' || prompt.trim() === '') throw new ImageError('prompt 不能为空。', 'INVALID_ARGS')
  const imageSize = normalizeSize(size)
  const base = 'https://trae-api-cn.mchost.guru'
  const headers = buildHeaders(credential, identity)

  // 1. Generate. Body carries prompt and size only.
  const generated = await requestJson(
    `${base}${TEXT_TO_IMAGE_PATH}`,
    { method: 'POST', headers, body: JSON.stringify({ prompt: prompt.trim(), image_size: imageSize }) },
    'Trae 生图',
  )
  const { uri, credit } = parseImageResponse(generated)
  log(`[image] generated ${uri.slice(0, 24)}… size=${imageSize}`)

  // 2. Resolve the signed URL. `uri_list` is the only key the upstream accepts.
  let body
  try {
    body = await requestJson(
      `${base}${RESOURCE_URL_PATH}`,
      { method: 'POST', headers, body: JSON.stringify({ uri_list: [uri] }) },
      'Trae 取图地址',
      60_000,
    )
  } catch (error) {
    throw new ImageError(`图片已生成（积分已扣），但解析下载地址失败：${error.message}`, 'IMAGE_UNAVAILABLE')
  }
  const signed = signedUrlOf(body, uri)

  // 3. Download. No Trae headers: the signature travels in the query string.
  let imageResponse
  try {
    imageResponse = await fetchImpl(signed, { method: 'GET', headers: { Accept: 'image/*' }, signal: AbortSignal.timeout(120_000) })
  } catch (error) {
    throw new ImageError(`图片已生成（积分已扣），但下载失败：${String(error?.message ?? error).slice(0, 160)}`, 'IMAGE_UNAVAILABLE')
  }
  if (!imageResponse.ok) throw new ImageError(`图片已生成（积分已扣），但下载返回 HTTP ${imageResponse.status}`, 'IMAGE_UNAVAILABLE')
  const buffer = Buffer.from(await imageResponse.arrayBuffer())
  if (buffer.length === 0) throw new ImageError('图片已生成，但字节为空。', 'IMAGE_UNAVAILABLE')
  const mimeType = imageResponse.headers.get('content-type') || sniffMime(buffer)
  return { uri, bytes: buffer, mimeType, size: imageSize, prompt: prompt.trim(), model: IMAGE_MODEL, ...(credit === undefined ? {} : { credit }) }
}

/** The image type from its magic bytes, when the CDN does not say. */
function sniffMime(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg'
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png'
  if (buffer[0] === 0x52 && buffer[1] === 0x49) return 'image/webp'
  return 'application/octet-stream'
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
  return code === 'IMAGE_UNAVAILABLE' || code === 'EMPTY_RESULT' ? FAILURE_COOLDOWN_MS : 0
}
