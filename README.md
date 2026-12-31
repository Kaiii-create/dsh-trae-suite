# dsh-trae-suite

[![CI](https://github.com/Kaiii-create/dsh-trae-suite/actions/workflows/ci.yml/badge.svg)](https://github.com/Kaiii-create/dsh-trae-suite/actions/workflows/ci.yml)

Trae CN models and account management for DeepSeek Harness — **self-contained**.
Install this one plugin and you get the whole Trae experience: models in the
model picker, an account pool, daily check-in, text-to-image, usage, and
in-app authorization. No other plugin is required, and nothing is imported from
another plugin's code.

## What it provides

| Feature | What it does |
|---|---|
| **Models** | Reuses the last valid directory during startup and refreshes it in the background. Streams text and reasoning through Trae's encrypted task API; DSH tool-call support is experimental and not yet verified end to end. |
| **Model selection** | Defaults to up to 8 common models from the available directory. Select your own set in settings. If all selected IDs disappear, the common set is offered again. |
| **Account pool** | Off by default. Automatic mode may switch only on specific account refusals before output or usage, up to 3 distinct accounts per adapter call. Manual mode never switches on failure. |
| **Usage** | Per-account balances from Trae and local daily/lifetime token counts from completed calls that reported usage. |
| **Check-in** | Per-account daily claim, plus an optional daily automatic check-in. Trae's allowance is per DEVICE, so only one account per machine gets a reward each day. |
| **Text-to-image** | `trae_draw_image` (model `seedream_5`), opt-in: ~8.8 credits per 1920x1920 image. Saves the picture to `trae-images/` in the session directory. |
| **Authorization** | An in-app dialog generates the official link, copies it, listens for the callback, shows the verified account, and saves only on your confirmation. |

## Where it lives

**Settings → Trae authorization**. The page has four tabs:

| Tab | Content |
|---|---|
| **Accounts** | Pool membership, manual binding, balances, daily claims and an optional real chat test (may spend credits) |
| **Models** | Catalog table with a filter and an "only enabled" toggle, plus refresh |
| **Automation** | Daily auto check-in, text-to-image, pool switch |
| **Usage** | Per-account token counts, including today in the machine's time zone |

The page itself keeps only the status of the authorization flow. The flow runs
in a dialog, so a link that is valid for ten minutes cannot scroll out of view.

### Adding an account

1. Press **Generate authorization link**. The authorization dialog opens.
2. Press **Copy link** and open it in another browser, profile, or private window
   on the same computer.
3. Finish the sign-in on the official site. The dialog listens for the
   callback, so the verified account appears by itself.
4. Check the account name and UID, then press **Confirm and save**.
5. The plugin refreshes the directory automatically for the active billing
   selection. If the refresh fails, check the status in **Models** and retry.

Closing the dialog — Escape, **Close**, or a click on the dimmed page — does not
stop the authorization. The page then shows **Show authorization progress** to
reopen it, and the dialog reopens by itself when the callback arrives.

The link is valid for 10 minutes and is rendered only inside the dialog. It is
not written to the conversation, the session log, or a plugin log.

### Using the features

- **Models**: tick the ones you want in the **Models** tab; the conversation
  model picker offers exactly those under the **Trae** provider.
- **Pool**: with the pool off, the bound account (or first CN account when
  unbound) serves requests. Automatic mode ranks eligible members using the
  latest available general-credit snapshot, preferring expiring credits. Manual
  mode uses the bound member, or the first pool member if no binding is set. The
  initial membership policy includes all accounts. A damaged preferences file
  pauses billing rather than silently reverting to a different account.
- **Usage / check-in**: claim on **Accounts**. Optional automatic check-in
  checks the selected account after startup and around local midnight. The
  device allowance is shared, so manual and automatic claims cannot overlap.
- **Text-to-image**: on the **Automation** tab turn on **Let the model draw
  images**, then the agent may call `trae_draw_image`. The tool checks the
  output directory first. If generation may have been charged but the result
  is unavailable, check the balance before retrying; there is a 30s cooldown.

## First install

The plugin reads existing CN accounts from `$DSH_HOME/.trae-auth.cn.json`.
It does **not** import desktop sign-ins. If the file has no usable account,
authorize one in settings. Only one plugin may register the `trae` provider;
the settings page reports a conflict if another plugin owns that route.

What a fresh install looks like:

- the account table shows saved CN accounts, including those outside the pool,
- the picker needs an account and a cached or freshly fetched directory,
- the account pool, automatic check-in and text-to-image are all **off**:
  every one of them changes who is billed or spends credit, so each is an
  explicit switch.

## How it works

```text
DSH agent
  -> llm service -> registered `trae` adapter
  -> encrypted POST trae-api-cn.mchost.guru/api/agent/v3/create_agent_task
  -> SSE frames (event:thought / event:message / event:token_usage / event:turn_completion)
  -> StreamChunk  (text-delta, reasoning-delta, tool-call-delta, block-end, finish)
```

The task request follows Trae CN 3.4.x's AES-GCM envelope and admission headers.
The older `llm_utils_chat` route is not used for chat.

### Conversation history and screenshots

DSH supplies the conversation for each call. The adapter keeps the latest user
request intact, even when DSH appends time, workspace or skill snapshots after
it. Each replaceable snapshot supersedes only its own source. Repeated human
messages stay in order. When the combined system text and transcript exceed
the plugin's estimated 24,000-token input budget, the adapter first shortens
tool output and marks omissions. If the current request itself cannot fit, it
reports a context error before submitting it.

On vision models, the plugin uploads DSH image previews to Trae's ImageX
storage and checks the result before sending the resource IDs in both
`query` and `user_input.messages`. A failed upload stops the request.
The adapter caches up to 64 confirmed IDs in memory for 30 minutes, scoped
by account and DSH session. Tool steps and the next text follow-up can reuse
the image. Reattach older screenshots when they matter. The plugin does not
fetch arbitrary image URLs from message text.

### Tools, MCP and skills

The provider keeps DSH's execution loop intact; it does not try to execute tools
inside the Trae adapter.

| DSH feature | Compatibility | Wire behaviour |
|---|---|---|
| Native DSH tools | Experimental | The adapter sends schemas in `mcp_tool_list` and tool names in `mcp_tool_name`. DSH handles execution. End-to-end dispatch depends on the selected model. |
| MCP server tools | Experimental; unverified | Tools registered by `dsh-mcp-client` (for example `mcp__server__tool`) use the same unverified path. The MCP client, not this provider, owns server/session execution. |
| MCP resources | Supported through DSH resource tools | Resource listing/reading remains a separate DSH operation; resources are not converted into function tools or embedded blindly in every Trae request. |
| Skills | Prompt/resource guidance, not function tools | A skill contributes instructions and/or discoverable resources. It must not be placed in `tools`; any callable operation exposed by a skill must be registered as a real DSH tool first. |

Incomplete tool calls are rejected even when Trae says `finish_reason: stop`;
dispatching a partial JSON argument would strand the DSH agent loop. The adapter
accepts `tool_call`, `tool_calls`, `tool_call_delta` and `function_call` as
candidate event spellings only; the reference client does not establish them.

The directory (`/api/ide/v1/get_detail_param`) is read across every SOLO function
group, because a model is only callable through the function that lists it. The
rows are then filtered by the row's own signals (`usage`, `config_source`, a
readable display name) and deduplicated by display name, so the IDE's helper
configs and custom endpoint models are filtered out. Explicit selections and
larger context variants can survive a name collision. The resulting list may
differ from the IDE and varies by account.

Usage and check-in use the CN pay endpoints on `api.trae.cn`; text-to-image uses
`tool_text_to_image` and `get_resource_url` on the chat gateway. Token counts
per turn come from Trae's own `token_usage` stream frame — exact, not estimated.

## What it touches

| Item | Behaviour |
|---|---|
| `$DSH_HOME/.trae-auth.cn.json` | The CN credential file. One credential merged per authorization, preserving the other accounts and their order. |
| `$DSH_HOME/.trae-catalog.cn.json` | Last non-empty model catalog, with no credentials. |
| `$DSH_HOME/.trae-prefs.cn.json` | The plugin's own preferences: enabled models, pool policy, opt-in flags. Holds no token. |
| `$DSH_HOME/.trae-stats.cn.json` | Per-account token totals (lifetime and per-day), recorded from the provider's own usage frames. Holds no token. |
| Backup | `*.before-auth-<timestamp>-<random>` before replacing an existing credential file. These backups contain credentials: keep them private. |
| Trae desktop app | Read for its device identity only. Never modified, never signed out. |
| Existing accounts | Never removed. An expired token is refreshed in place when it can be. |

## Compatibility

Declared in `engines.dsh` as `>=0.3.0-rc.2 <0.5.0`: a runtime outside the range
is refused at install with the reason, rather than loading and failing later.
Details — Trae clients, platforms, account kinds — are in
[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Limits worth knowing

- **Trae CN personal accounts only.** Enterprise tenants and other regions are
  refused instead of written.
- **Image inputs** need a vision-capable model and DSH attachments. A request
  can carry up to five previews, each up to 1 MiB. Text-to-image is a separate
  opt-in tool.
- **The device identity matters.** The gateway binds a request to a device; the
  numeric `iCubeAuthInfo://icube-dc:` entry is the one it judges.
- **One provider route.** This plugin and `dsh-connect-trae` both claim `trae`;
  DSH allows one adapter per route, so disable the original in **Plugins** for
  this provider to take it.
- **The pool changes who is billed.** Off by default. An invalid binding stops
  a manual call. The adapter does not automatically replay a request after a
  network interruption, a risk restriction, output or a usage frame.
- **A callback cannot save on its own** — the write needs a separate press.
- **The callback path is fixed.** The official page matches the whole
  `auth_callback_url` against `http://127.0.0.1:<port>/authorize`, so the
  plugin answers that one root path and cannot use a per-flow path. See
  [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md#the-authorization-callback-path).
- **Credentials** are sent to Trae to authenticate requests, not returned in
  account summaries or sent to the image download URL.

## Verify

```powershell
npm test
```

Seven offline suites in the source checkout (tested with Node 24). Synthetic
accounts and mocked services only; this is not a live DSH cold-start test:

| Suite | Covers |
|---|---|
| `scripts/self-test.mjs` | credential merge, locking, atomic write, no BOM, torn-file refusal |
| `scripts/route-test.mjs` | every HTTP route, admission rules, the full authorization flow |
| `scripts/client-test.mjs` | the settings page loads, registers, renders every state and tab |
| `scripts/provider-test.mjs` | device identity, SSE decoding, refusal handling, tool-call folding, the adapter contract |
| `scripts/agent-task-test.mjs` | encrypted task request, headers, user-derived device id and task SSE events |
| `scripts/features-test.mjs` | preferences, model selection, pool ranking, usage parsing, image guards |
| `scripts/verify-fresh-install.mjs` | simulated Host lifecycle, first authorization, directory outage, billing, claims, image preflight and teardown |

Live checks (these do use the network; image generation spends credit):

```powershell
node scripts/verify-provider.mjs     # what the provider advertises
node scripts/verify-through-dsh.mjs  # real adapter turn; not proof of Host routing
 # Live tool-schema probing is unverified and may spend credits; run only by explicit choice.
node scripts/verify-usage-all.mjs    # balances + check-in state (read-only)
node scripts/verify-image.mjs --go   # one real image (~8.8 credits)
```

## Licence

MIT

## Maintenance and releases

Every push to `main` and every pull request runs the offline test suites in
GitHub Actions (`CI`). Once a week, the `dsh-compatibility` workflow runs the
DSH API contract check (`node test/dsh-contract.mjs`) against the latest
published DSH, so a DSH change that moves an API this plugin relies on is
reported before users hit it.

Releases are published from a version tag with npm Trusted Publishing (OIDC):
the `release` workflow checks that the tag matches `package.json`, runs the
offline checks and `npm publish --access public` with provenance — no
long-lived npm token is stored in the repository.

```sh
npm version patch        # or minor / major — bumps, commits, tags
git push --follow-tags   # release workflow publishes it
```

The maintainer handbook — architecture, upgrade checklist, live checks, DSH
contract surfaces, trusted-publishing setup and market/catalog mechanics — is
in [docs/MAINTAINER.md](docs/MAINTAINER.md).
