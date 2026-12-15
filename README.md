# dsh-trae-suite

Trae CN models and account management for DeepSeek Harness — **self-contained**.
Install this one plugin and you get the whole Trae experience: models in the
model picker, an account pool, daily check-in, text-to-image, usage, and
in-app authorization. No other plugin is required, and nothing is imported from
another plugin's code.

## What it provides

| Feature | What it does |
|---|---|
| **Models** | Reads the live Trae directory (58 real chat models on a typical CN account, filtered to `usage: chat_completion`) and streams answers as native DSH `StreamChunk`s. Tool calling works. |
| **Model selection** | Shows only the models you ticked — 8 curated by default instead of 58. Saved in a prefs file, applied without a restart. |
| **Account pool** | When enabled, rotates to the next account on an account-level refusal (rate limit / drained quota / rejected credential), at most 3 accounts per request. Off by default: switching accounts changes who is billed. |
| **Usage** | Per-account credit balances (general / Work, expiring buckets) read from the official endpoint. Reading costs nothing. |
| **Check-in** | Per-account daily claim, plus an optional daily automatic check-in. Trae's allowance is per DEVICE, so only one account per machine gets a reward each day. |
| **Text-to-image** | `trae_draw_image` (model `seedream_5`), opt-in: ~8.8 credits per 1920x1920 image. Saves the picture to `trae-images/` in the session directory. |
| **Authorization** | Generate the official link in the settings page, copy it, watch the callback, review the account, save it. |

## Where it lives

**Settings → Trae authorization**. The page has four tabs:

| Tab | Content |
|---|---|
| **Accounts** | Pool switch + account table (pool membership checkbox, why an account is excluded) |
| **Models** | Catalog table with a filter and an "only enabled" toggle, plus refresh |
| **Automation** | Daily auto check-in, text-to-image, pool switch |
| **Usage** | Balances and per-account check-in state, with a claim button |

The authorization flow stays above the tabs, because every tab depends on it.

### Adding an account

1. Press **Generate authorization link**.
2. Press **Copy link** and open it in another browser, profile, or private window
   on the same computer.
3. Finish the sign-in on the official site. The page polls, so the verified
   account appears by itself.
4. Check the account name and UID, then press **Confirm and save**.
5. Open the **Models** tab and press **Refresh models** so the picker shows that
   account's roster.

The link is valid for 10 minutes and only ever exists on this page. It is not
written to the conversation, the session log, or a plugin log.

### Using the features

- **Models**: tick the ones you want in the **Models** tab; the conversation
  model picker offers exactly those under the **Trae** provider.
- **Pool**: enable it on the **Accounts** tab to rotate on account failures.
  When off, the bound account serves and a failure stays a failure.
- **Usage / check-in**: on the **Usage** tab press **Read usage**; it shows
  balances and whether each account can claim today. **Claim** is the only
  state-changing call.
- **Text-to-image**: on the **Automation** tab turn on **Let the model draw
  images**, then the agent may call `trae_draw_image`.

## First install: zero setup

The bundle activates and finds your machine's existing Trae sign-in by itself —
no rescan, no button press. The credential file it reads is
`$DSH_HOME/.trae-auth.cn.json` (created automatically on the first
authorization); if you were already using another connector, its accounts are
read from the same file.

What a fresh install looks like:

- the account table lists every CN account the machine holds, each with its
  credit balance and today's check-in state,
- the model picker offers 8 curated models (a directory refresh widens the
  list to everything the account serves),
- the account pool, automatic check-in and text-to-image are all **off**:
  every one of them changes who is billed or spends credit, so each is an
  explicit switch.

## How it works

```text
DSH agent
  -> llm service -> registered `trae` adapter
  -> POST trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat
  -> SSE frames (event:output / event:error / event:done)
  -> StreamChunk  (text-delta, reasoning-delta, tool-call-delta, block-end, finish)
```

The directory (`/api/ide/v1/get_detail_param`) is read across every SOLO function
group, because a model is only callable through the function that lists it. The
rows are then filtered by the row's own signals (`usage`, `config_source`, a
readable display name) and deduplicated by display name, so the IDE's helper
configs, the account's custom endpoint models, and the same model listed under
several config ids (`-auto` / `-Official` / advisor re-routings) do not reach
the picker — what remains matches the Trae IDE's own list.

Usage and check-in use the CN pay endpoints on `api.trae.cn`; text-to-image uses
`tool_text_to_image` and `get_resource_url` on the chat gateway. Token counts
per turn come from Trae's own `token_usage` stream frame — exact, not estimated.

## What it touches

| Item | Behaviour |
|---|---|
| `$DSH_HOME/.trae-auth.cn.json` | The CN credential file. One credential merged per authorization; other accounts preserved byte for byte. |
| `$DSH_HOME/.trae-prefs.cn.json` | The plugin's own preferences: enabled models, pool policy, opt-in flags. Holds no token. |
| `$DSH_HOME/.trae-stats.cn.json` | Per-account token totals (lifetime and per-day), recorded from the provider's own usage frames. Holds no token. |
| Backup | `*.before-auth-<timestamp>-<random>` beside the credential file, before every write. |
| Trae desktop app | Read for its device identity only. Never modified, never signed out. |
| Existing accounts | Never removed. An expired token is refreshed in place when it can be. |

## Compatibility

Declared in `engines.dsh` as `>=0.3.0-rc.2 <0.4.0`: a runtime outside the range
is refused at install with the reason, rather than loading and failing later.
Details — Trae clients, platforms, account kinds — are in
[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Limits worth knowing

- **Trae CN personal accounts only.** Enterprise tenants and other regions are
  refused instead of written.
- **Text in, text out.** Tool calling works; images are not forwarded to a chat
  model (text-only is advertised so DSH will not attach one that would be
  dropped). Text-to-image is a separate tool.
- **The device identity matters.** The gateway binds a request to a device; the
  numeric `iCubeAuthInfo://icube-dc:` entry is the one it judges.
- **One provider route.** This plugin and `dsh-connect-trae` both claim `trae`;
  DSH allows one adapter per route, so disable the original in **Plugins** for
  this provider to take it.
- **The pool changes who is billed.** Off by default. The `credential-rejected`
  outcome has no cooldown (waiting cannot help), and an excluded account is not
  retried within the same request.
- **A callback cannot save on its own** — the write needs a separate press.
- **No token ever leaves the Host.**

## Verify

```powershell
npm test
```

Five suites, all driving the real modules with synthetic credentials in a
temporary directory — no real account, no network:

| Suite | Covers |
|---|---|
| `scripts/self-test.mjs` | credential merge, locking, atomic write, no BOM, torn-file refusal |
| `scripts/route-test.mjs` | every HTTP route, admission rules, the full authorization flow |
| `scripts/client-test.mjs` | the settings page loads, registers, renders every state and tab |
| `scripts/provider-test.mjs` | device-id selection, request shaping, SSE decoding, tool-call folding, the adapter contract |
| `scripts/features-test.mjs` | preferences, model selection, pool ranking, usage parsing, image guards |

Live checks (these do use the network; image generation spends credit):

```powershell
node scripts/verify-provider.mjs     # what the provider advertises
node scripts/verify-through-dsh.mjs  # routes mounted + a real streamed turn
node scripts/verify-tools.mjs        # a real tool call and its round-trip
node scripts/verify-usage-all.mjs    # balances + check-in state (read-only)
node scripts/verify-image.mjs --go   # one real image (~8.8 credits)
```

## Licence

MIT
