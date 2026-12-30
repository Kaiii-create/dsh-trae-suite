/**
 * The Trae model directory.
 *
 * Trae does not publish one model list. It publishes a SEPARATE list per SOLO
 * function, and a model is only callable through the function that lists it.
 * Reading one function therefore silently hides models the others serve — on a
 * live CN account, `solo_work_remote` alone missed rows that `chat_v3` and
 * `inline_chat` carry. The roster is the union, with the first function to list
 * a name owning it.
 *
 * Reading is free: this endpoint spends no credit.
 */
import { buildHeaders } from './identity.js'

/** The CN chat gateway used by the model directory and task stream. */
export const CN_CHAT_HOST = 'https://trae-api-cn.mchost.guru'
/** The directory endpoint (measured, not guessed). */
export const DIRECTORY_PATH = '/api/ide/v1/get_detail_param'
/** The current Trae CN task-stream endpoint. */
export const CREATE_AGENT_TASK_PATH = '/api/agent/v3/create_agent_task'

/**
 * Every function group the CN gateway serves, in priority order.
 *
 * Order matters: the first function to list a `config_name` owns it, and that
 * function is what the chat request must name. Listing them most-capable first
 * keeps a model bound to the channel that actually serves it.
 */
export const CN_DIRECTORY_FUNCTIONS = [
  'solo_work_remote',
  'solo_work_lite',
  'solo_agent_remote',
  'solo_agent',
  'chat_v3',
  'solo_coder',
  'builder_v3',
  'chat',
  'inline_chat',
  'solo_agent_lite',
  'solo_design_lite',
  'solo_design_remote',
]

/**
 * Whether a directory row is a model a user should see.
 *
 * THE UPSTREAM SIGNALS, not a name blocklist. The directory mixes real chat
 * models with the IDE's own helpers and with the account's custom models, and
 * only some of those are things this plugin can call:
 *
 * - `usage === 'chat_completion'` — the definitive test. A real account showed
 *   37 of 55 rows pass it; the rest were `custom_model` (a model the user
 *   configured with their own endpoint and key, which this plugin does not
 *   host) or `summary`.
 * - `config_source`: `1` is a Trae preset, `2` a tenant-configured model. `3`
 *   carries the user's own base_url and key, so offering it would promise a
 *   billing path that does not exist here.
 * - a REAL display name: not empty, not the placeholder `-`, not a bare config
 *   identifier (`search_agent_qwen_fast`, `computer_use_subagent`).
 *
 * A blocklist of known helper names (what this replaced) passes every new
 * helper the day upstream adds one — that is how 28 non-models ended up in the
 * picker. These three signals are properties of the ROW, so they hold for rows
 * nobody has seen yet.
 */
export function isChatModel(row) {
  if (row === null || typeof row !== 'object') return false
  const id = typeof row.config_name === 'string' ? row.config_name.trim() : ''
  if (id === '') return false
  // Only a chat model is offered. A tool config or a custom endpoint is not.
  if (row.usage !== undefined && row.usage !== 'chat_completion') return false
  // Respect Trae's own visibility flags: retired or hidden rows are omitted from Trae IDE.
  if (row.config_switch === false) return false
  if (row.is_invisible_to_user === true) return false
  const source = row.config_source
  if (source !== undefined && source !== 1 && source !== 2) return false
  const displayName = typeof row.display_config?.display_name === 'string' ? row.display_config.display_name.trim() : ''
  if (displayName === '' || displayName === '-') return false
  // A tenant-configured row (2) publishes its own config name as the display
  // name — that is its normal shape, so the identity clauses would reject
  // precisely the rows this path exists to surface. Its other tests still hold.
  if (source !== 2) {
    // A display name identical to the id is only a RED FLAG when the id is a
    // bare CONFIG IDENTIFIER. `DeepSeek-V4-Pro` naming itself is a perfectly
    // readable model name — rejecting "display === id" outright dropped real
    // models while keeping their `-Official` twins. The underscore test below
    // is what actually catches a config identifier like
    // `computer_use_subagent`; a hyphenated name passes.
    if (displayName === id && !id.includes('-')) return false
    if (!displayName.includes(' ') && displayName.includes('_')) return false
  }
  return true
}

/** A finite positive number, or `undefined`. */
const positive = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined)

/** Parse the `display_contact_config` string into its nested document. */
function contactConfig(row) {
  const raw = row?.display_contact_config
  if (typeof raw !== 'string' || raw === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** The post-discount credit multiplier, when the row publishes one. */
function creditMultiplier(row) {
  const consumption = contactConfig(row).consumption_rate
  if (consumption?.enable !== true) return undefined
  const rate = consumption?.data?.rate
  return rate === 0 ? 0 : positive(rate)
}

/** The context window the row advertises. */
function contextWindow(row) {
  const raw = row?.context_window_tokens
  if (typeof raw === 'number') return positive(raw)
  if (raw !== null && typeof raw === 'object') {
    for (const value of Object.values(raw)) {
      const size = positive(value)
      if (size !== undefined) return size
    }
  }
  return undefined
}

/** Whether the row accepts images. */
function multimodal(row) {
  return row?.display_config?.multimodal === true
}

/** Reasoning options published by the selected model, kept in Trae's spelling. */
function reasoning(row) {
  const config = row?.reasoning_effort_config
  if (config === null || typeof config !== 'object' || config.support_thinking === false) return undefined
  const options = Array.isArray(config.options)
    ? [...new Set(config.options.filter((value) => typeof value === 'string' && value.trim() !== '').map((value) => value.trim()))]
    : []
  if (!options.length) return undefined
  const preferred = typeof config.default_level === 'string' ? config.default_level.trim() : ''
  return { options, default: options.includes(preferred) ? preferred : options[0] }
}

/**
 * One directory row, reduced to what the model selector needs.
 *
 * `function` is the channel that owns the row: the chat request must name it, or
 * the gateway answers `4001`/`4011` for a model that exists.
 */
export function toModel(row, fn) {
  const id = typeof row?.config_name === 'string' ? row.config_name.trim() : ''
  if (id === '') return undefined
  const displayName = typeof row?.display_config?.display_name === 'string' ? row.display_config.display_name.trim() : ''
  const window = contextWindow(row)
  const efforts = reasoning(row)
  return {
    id,
    name: displayName !== '' ? displayName : id,
    function: fn,
    ...(window === undefined ? {} : { contextWindow: window }),
    ...(creditMultiplier(row) === undefined ? {} : { creditMultiplier: creditMultiplier(row) }),
    ...(efforts === undefined ? {} : { reasoning: efforts }),
    multimodal: multimodal(row),
  }
}

/** Read one function group's rows. */
async function readFunction(fn, { credential, identity, fetchImpl = fetch, signal, host = CN_CHAT_HOST }) {
  const response = await fetchImpl(`${host}${DIRECTORY_PATH}`, {
    method: 'POST',
    redirect: 'error',
    headers: buildHeaders(credential, identity, { accept: 'application/json' }),
    body: JSON.stringify({
      function: fn,
      config_names: null,
      need_prompt: false,
      current_config_info: null,
      poly_prompt: true,
    }),
    signal,
  })
  if (!response.ok) throw new Error(`directory ${fn} answered HTTP ${response.status}`)
  const body = await response.json()
  const code = body?.code ?? body?.Code
  if (code !== undefined && String(code) !== '0') throw new Error(`directory ${fn} answered code ${code}`)
  const list = body?.config_info_list ?? body?.data?.config_info_list
  if (!Array.isArray(list)) throw new Error('invalid directory response')
  return list
}

/**
 * Read the whole roster.
 *
 * A failing function does not fail the read: one group answering 5xx must not
 * hide the models the other groups serve. When EVERY group fails the call
 * throws, because an empty roster and an unreachable gateway are different
 * facts and the UI must not present the first as the second.
 */
export async function readRoster(options) {
  const byId = new Map()
  const failures = []
  // Fetch in fours, commit in priority order (not in network completion order).
  const deadline = AbortSignal.timeout(20_000)
  const overall = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline
  const results = []
  for (let i = 0; i < CN_DIRECTORY_FUNCTIONS.length; i += 4) {
    const batch = CN_DIRECTORY_FUNCTIONS.slice(i, i + 4)
    const signal = AbortSignal.any([overall, AbortSignal.timeout(6500)])
    results.push(...await Promise.allSettled(batch.map((fn) => readFunction(fn, { ...options, signal }))))
    overall.throwIfAborted()
  }
  for (const [i, result] of results.entries()) {
    const fn = CN_DIRECTORY_FUNCTIONS[i]
    if (result.status === 'rejected') {
      failures.push({ fn })
      continue
    }
    const rows = result.value
    for (const row of rows) {
      // The signal test needs the ROW (usage, config_source, display name), not
      // just its id, so it runs before the projection.
      if (!isChatModel(row)) continue
      const model = toModel(row, fn)
      if (model === undefined) continue
      if (!byId.has(model.id)) byId.set(model.id, model)
    }
  }
  if (failures.length === results.length) throw new Error('the Trae directory is unreachable')
  // Keep cached routes for failed groups only. An entirely empty response is
  // not a refresh: the caller keeps the whole last known good catalog instead.
  if (byId.size && failures.length) {
    const unavailable = new Set(failures.map(({ fn }) => fn))
    for (const model of options.previous ?? []) {
      if (unavailable.has(model.function) && !byId.has(model.id)) byId.set(model.id, { ...model })
    }
  }
  return { models: dedupeByName([...byId.values()], new Set(options.enabledModelIds)), failures }
}

/**
 * Collapse rows that DISPLAY as the same model.
 *
 * WHY THIS EXISTS: the directory lists the same model several times under
 * different config ids, and a picker showing "GLM-5.2" three times is lying
 * about having three models. Measured duplicates on a live account:
 * `glm-4.6` vs `glm-4.6-auto` (identical metadata), `glm-5.2_advisor_*`
 * (internal re-routing of a model the user already has in full),
 * `minimax-m2` vs `minimax-m2-auto`, the `-Official` twins.
 *
 * THE RULE, transcribed from the connector this replaces (its
 * `mergeTraeModelSources`): a name collision skips the row UNLESS the new row
 * claims a STRICTLY LARGER context window — a bigger window is capability the
 * equally-named row does not have, and hiding it would cost the user something
 * real. Names are tracked with their best window so the comparison is always
 * against the strongest claimant, whatever the order.
 *
 * A surviving collision gets the id APPENDED to its display name, because the
 * whole point is that the user can TELL IT APART: two rows rendering as
 * `MiniMax-M2` is a picker that lies.
 *
 * Collisions where both rows are window-less are treated as equal (skip), not
 * as strictly-larger, so an unknown duplicate cannot sneak through.
 */
function dedupeByName(models, enabled) {
  const displayKey = (name) => String(name).trim().toLowerCase()
  const kept = []
  const claimed = new Map()
  for (const model of models) {
    const key = displayKey(model.name)
    if (key === '') continue
    const existing = claimed.get(key)
    const window = model.contextWindow ?? 0
    if (existing !== undefined) {
      // Strictly larger wins; equal or smaller (including two unknowns) skips.
      if (!(window > existing) && !enabled.has(model.id)) continue
      // The survivor is genuinely stronger than the row already shown: keep
      // BOTH, disambiguated by id, so nothing the user could reach disappears.
      const previous = kept.find((entry) => displayKey(entry.name) === key)
      if (previous !== undefined && !previous.name.includes('(')) previous.name = `${previous.name} (${previous.id})`
      model.name = `${model.name} (${model.id})`
    } else {
      claimed.set(key, window)
    }
    claimed.set(key, Math.max(claimed.get(key) ?? 0, window))
    kept.push(model)
  }
  return kept
}
