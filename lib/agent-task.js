/**
 * Trae CN 3.4.x's encrypted `create_agent_task` chat transport.
 *
 * The older `llm_utils_chat` endpoint is not accepted for this client flow.
 * Keep this module small and wire-compatible with Trae's current task request:
 * sealed JSON, the task admission headers, and a JSON-encoded query with
 * text and optional uploaded image references.
 */
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { release } from 'node:os'
import { CN_CHAT_HOST, CREATE_AGENT_TASK_PATH } from './directory.js'
import { prepareTaskPrompt } from './task-prompt.js'
import { unsupportedImage } from './task-images.js'
export { estimateTokens } from './task-prompt.js'

const APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
const AGENT_VERSION = '3.4.42'
const AGENT_VERSION_CODE = '20261217'
const TASK_BASE_KEY = Buffer.from('6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955', 'hex')
const DISPATCH_TOOLS = new Set(['ToolSearch', 'DeferExecuteTool', 'Agent', 'SendMessage', 'new_context', 'run_mcp'])
// Trae requires the same 16 internal slots as its own CLI, including for text-only chats.
const MIN_TOOL_SLOTS = 16
const toolSlotName = (index) => `__trae_client_tool_slot_${index}`

const id = (bytes = 16) => randomBytes(bytes).toString('hex')
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== ''

/** The create_agent_task client binds X-Device-Id to a stable user-derived id. */
export function deriveTaskDeviceId(userId) {
  const prefix = `devid:${String(userId)}`
  const bytes = []
  for (let counter = 0; bytes.length < 15; counter++) {
    const index = Buffer.alloc(4)
    index.writeUInt32BE(counter >>> 0)
    const digest = createHash('sha256').update(prefix, 'utf8').update(index).digest()
    for (const byte of digest) {
      bytes.push(byte)
      if (bytes.length === 15) break
    }
  }
  return bytes.map((byte) => String(byte % 10)).join('')
}

function dayInfo(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long',
  }).formatToParts(now).map((part) => [part.type, part.value]))
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    stamp: `${parts.year}${parts.month}${parts.day} 00:00:00, ${parts.weekday}`,
  }
}

/** Map the current DSH tool schemas to the task's MCP declarations. */
function toolsOf(tools) {
  const offered = []
  const seen = new Set()
  for (const tool of Array.isArray(tools) ? tools : []) {
    const name = typeof tool?.name === 'string' ? tool.name.trim() : ''
    if (!name || seen.has(name)) continue
    seen.add(name)
    offered.push(tool)
  }
  if (!offered.length) return { list: [], names: {} }
  const declared = new Set(offered.map((tool) => tool.name))
  const entries = offered.map((tool) => {
    let label = tool.name
    if (DISPATCH_TOOLS.has(tool.name)) while (declared.has(label)) label = `client_${label}`
    const schema = tool.parameters ?? { type: 'object', properties: {} }
    return {
      name: tool.name,
      full_label: label,
      description: typeof tool.description === 'string' ? tool.description : '',
      input_schema: typeof schema === 'string' ? schema : JSON.stringify(schema),
    }
  })
  return {
    list: [{ server_name: 'client', tools: entries }],
    names: { client: entries.map((entry) => entry.name) },
  }
}

/**
 * Trae treats every declared client tool as deferred and expects its model to
 * fetch the schema with `ToolSearch` first. That lookup is a client duty this
 * adapter cannot answer mid-stream, so say plainly that the tools are already
 * callable and that the dispatch wrappers are not needed.
 */
const TOOL_READY_RULE = 'All tools listed for this session are already available and can be called directly by name. '
  + 'No schema lookup or deferred-execution step is required. Continue the latest User: request using the preceding dialogue. '
  + 'DSH context and tool results provide background for that request.'

function promptFor({ messages, system, tools, cachedImage }) {
  return prepareTaskPrompt(messages, system, tools?.length ? TOOL_READY_RULE : '', cachedImage)
}

/** Build the plaintext body before the protocol-required AES-GCM seal. */
export function buildTaskRequestBody(options, flat = promptFor(options), imageIds = []) {
  const { credential, identity, model, effort, conversationId, tools = [] } = options
  if (!nonEmpty(model)) throw new Error('Trae task requires a model id')
  if (!nonEmpty(credential?.accessToken) || credential?.userId === undefined || credential?.userId === null)
    throw new Error('Trae task requires an authorized account')
  if (!nonEmpty(identity?.machineId))
    throw new Error('Trae task requires a local device identity')

  const deviceId = deriveTaskDeviceId(credential.userId)
  if (imageIds.length !== flat.images.length) throw unsupportedImage()
  const day = dayInfo(new Date())
  const osName = identity.platform === 'win32' ? 'Windows' : identity.platform === 'darwin' ? 'macOS' : 'Linux'
  const osVersion = identity.osVersion ?? `${osName} ${release()}`
  const query = JSON.stringify([
    { type: 'text', data: { content: flat.prompt } },
    ...imageIds.map((image_id) => ({ type: 'image', data: { image_id } })),
  ])
  const variables = {
    agent_name: 'Agent', agent_type: 'solo_agent', is_solo_mode: true, is_in_chat_mode: false, is_in_plan_v2: true,
    finish_tool_name: 'finish', response_can_be_text: true, native_function_call: true, is_auto_mode: false,
    should_obey_role: true,
    powered_by: model, date: day.date, current_time: day.stamp, user_timezone: 'Asia/Shanghai',
    workspace_folder: '', workspace_folders: '', workspace_rule: '', global_rule: '', left_turns: null,
    enable_multi_agent_reader: false, sub_agents: null, parent_agent_instruction: null, user_auto_run_prompt: null,
    custom_agent_prompt: flat.system || null, system_type: osName, locale: 'zh-cn', language_settings: 'zh-cn',
    environment_context: '', os_version: osVersion, available_commands: null, actived_environments: '', supported_environments: '',
    init_env_enabled: 'true', has_terminal_info: true, max_terminals_count: 5, available_terminals_count: 0,
    available_terminals: '<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>',
    terminal_shell_type: identity.platform === 'win32' ? 'powershell7+' : 'bash',
    memory_info: null, project_chat_memory_folder: '', chat_memory_folder: '', project_id_for_chat_memory: '',
    enable_chat_memory_with_history: false, enable_todo_list: true, empty_todo_list: true,
    current_filename: '', brand: 'Trae', hash_workspace: false, hash_code: 0, hash_file: 0, hash_folder: 0,
    is_command: false, identifier: '', is_inline_chat: false, badge_clickable: true, workspace_path: '', file_path: null,
    is_workspace_folder_changed: false, is_worktree: false, home_dir: '', unique_user_id: deviceId, workspace_id: '',
    user_data_dir: '', skills_dir: null, vm_session_base_dir: null, work_dir: null, upload_dir: null, design_libraries_dir: null,
    enable_terminal_tool: null, enable_plan_mode: null, language: '', raw_input: flat.prompt, input: flat.prompt, doc_type: '',
    sandbox_mode_enabled: 'true', sandbox_filesystem_config: '', sandbox_network_config: null, ralph_loop_context: null,
    is_scheduled_task: null,
  }

  // Tool schemas travel outside the text transcript.
  const taskTools = toolsOf(tools)
  return {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: conversationId || randomUUID(),
    session_id: id(12),
    user_id: String(credential.userId),
    device_id: deviceId,
    ide_version: AGENT_VERSION,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: model,
    model_name: model,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    extra: { auth_token: credential.accessToken, user_scope: 'marscode' },
    query,
    user_input: {
      id: id(12),
      messages: [
        { type: 'text', text_content: flat.prompt },
        ...imageIds.map((image_id) => ({ type: 'image', image_id })),
      ],
      query,
    },
    history_id_list: [],
    missing_history: null,
    available_tool_list: Array.from({ length: MIN_TOOL_SLOTS }, (_, index) => toolSlotName(index)),
    mcp_tool_list: tools.length ? taskTools.list : [],
    mcp_tool_name: tools.length ? taskTools.names : {},
    render_context: { variables: JSON.stringify(variables), references: {} },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true, enable_todo_list: true, enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true, enable_init_command_user_config: false,
      enable_chat_memory_user_config: false, enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true, visible_session_ids: null, hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: flat.system ? [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: flat.system, rule_type: 'always_apply' }] : [],
    ...(nonEmpty(effort) ? { reasoning_effort_level: effort } : {}),
  }
}

function sealTaskBody(plain, now = Date.now()) {
  const salt = randomBytes(8)
  const nonce = randomBytes(12)
  const at = String(Math.floor(now / 1000))
  const key = Buffer.from(TASK_BASE_KEY)
  for (let index = 0; index < salt.length; index++) key[index] ^= salt[index]
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(at, 'ascii'))
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()])
  return { body: Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64'), pin: salt.toString('hex'), at }
}

function taskHeaders(credential, identity, sealed) {
  const traceId = `00-${id()}-${id()}-01`
  const requestId = `req_${id()}`
  const deviceId = deriveTaskDeviceId(credential.userId)
  return {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'User-Agent': 'TraeClient/TTNet',
    'X-Ide-Token': credential.accessToken,
    'X-Uid': String(credential.userId),
    'X-App-Id': APP_ID,
    'X-App-Version': AGENT_VERSION,
    'X-App-Version-Code': AGENT_VERSION_CODE,
    'X-Ide-Version': AGENT_VERSION,
    'X-Ide-Version-Code': AGENT_VERSION_CODE,
    'X-Ide-Version-Type': 'stable',
    'X-Plugin-Channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'X-Device-Type': 'windows',
    'X-Device-Brand': 'CREFG-XX',
    'X-Device-Cpu': 'Intel',
    'X-Device-Id': deviceId,
    'X-Machine-Id': identity.machineId,
    'X-Os-Version': 'Windows 11 Home China',
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'Request-Traffic-Type': 'prod',
    'X-Lgw-Req-Sdk-Type': '3',
    'X-Lscbd-Aid': '787976',
    'X-Lscbd-Platform': 'windows',
    'X-Ss-Dp': '787976',
    'X-Custom-Trace-Id': traceId.slice(0, 16),
    'X-Flow-Traceparent': `04-${traceId.slice(3, 35)}-${id()}-01`,
    'X-Tt-Trace-Id': traceId,
    'X-Request-Id': requestId,
    'X-Trae-Request-Id': id(),
    'X-Helios': `1:${traceId}`,
    'X-Medusa': `m${requestId}`,
    Referer: 'https://www.trae.cn/',
    'X-Request-Pin': sealed.pin,
    'X-Requested-At': sealed.at,
    'X-Requested-At-Ms': String(Date.now()),
  }
}

/** Send one encrypted task request and return its live SSE response. */
export async function openAgentTaskStream(options) {
  const { credential, identity, resolveImage, fetchImpl = fetch, signal } = options
  const flat = promptFor(options)
  const imageIds = []
  for (const image of flat.images) {
    signal?.throwIfAborted()
    const id = image.id || await resolveImage?.(image.block)
    if (!nonEmpty(id)) throw unsupportedImage()
    imageIds.push(id)
  }
  signal?.throwIfAborted()
  const body = buildTaskRequestBody(options, flat, imageIds)
  const sealed = sealTaskBody(JSON.stringify(body))
  return fetchImpl(`${CN_CHAT_HOST}${CREATE_AGENT_TASK_PATH}`, {
    method: 'POST',
    redirect: 'error',
    headers: taskHeaders(credential, identity, sealed),
    body: sealed.body,
    signal,
  })
}
