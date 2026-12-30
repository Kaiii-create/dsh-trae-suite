# Maintainer handbook

This is the working guide for whoever maintains `dsh-trae-suite` next — a
person or an AI agent on a fresh checkout. It records facts that are not
obvious from the source alone. No credentials live in this file or in the
repository.

## Quick facts

- Package: `dsh-trae-suite` (npm, MIT, author `Kaiii-create`).
- Repository: `https://github.com/Kaiii-create/dsh-trae-suite` (public).
- Runtime: DSH plugin, ESM only, **no npm dependencies**. Node 22 and 24 are
  exercised in CI; the README's local runs used Node 24.
- Declared DSH compatibility: `engines.dsh = ">=0.3.0-rc.2 <0.5.0"`. The range
  decides install admission; anything outside it is refused with
  `incompatible-version`.
- Entry points (`package.json` `exports` and `dsh` fields):
  - `lib/index.js` — host (server) entry: `name`, `Config`, `apply(ctx, config)`.
  - `lib/client.js` — browser entry: settings page, tabs, authorization dialog.
  - `cordis.patch.yml` — bundle patch inserting plugin id `dsh-trae-suite`.
  - `locale/zh.json`, `locale/en.json` — UI strings.

## Where things live

| File | Role |
|---|---|
| `lib/index.js` | Registers the `trae` LLM provider, web routes, the optional `trae_draw_image` tool; preference/catalog/stats wiring. |
| `lib/client.js` | Settings UI (Accounts / Models / Automation / Usage) and the authorization dialog; talks to the plugin's own HTTP routes. |
| `lib/flow.js` | Authorization lifecycle, link generation, callback handling, save/cancel. |
| `lib/protocol.js`, `lib/protocol-solo.js`, `lib/agent-task.js` | Token claims, credential verification, authorization URL building, encrypted task request shaping, SSE frame decoding, tool-call folding, account-refusal classification. |
| `lib/adapter.js` | DSH `llm` provider adapter (`createAdapter`); streaming and tool-call integration. |
| `lib/directory.js` | Model directory fetch (`get_detail_param`) and row filtering/normalisation. |
| `lib/catalog.js` | Model selection policy (defaults, user picks, collision handling). |
| `lib/identity.js` | Device identity discovery (CN Trae / SOLO storage) and version code fallback. |
| `lib/credentials.js`, `lib/vault.js` | Credential file reading/merging/atomic writes, locking, public error mapping. |
| `lib/pool.js` | Account pool ranking, choosing, switching decisions. |
| `lib/prefs.js`, `lib/stats.js` | Local preferences, catalog cache, token statistics. |
| `lib/usage.js` | Balances, check-in read/claim. |
| `lib/image.js` | Text-to-image request, guards, signed URL handling. |

## Host services the plugin needs

`llm`, `webServer`, `tools`, `workingDirectory`, and optionally `attachments`;
on the client side the UI renderer, slots and locale services. A rename or
behaviour change in any of these is the main reason a DSH upgrade can break
the plugin. See `docs/COMPATIBILITY.md` for the compatibility matrix.

## Tests and live checks

Offline (safe, mocked, run in CI):

```powershell
npm test
# self-test, route-test, client-test, provider-test, agent-task-test, features-test,
# verify-fresh-install — all must pass
```

CI (`ci.yml`) also runs `node --check` on every `lib/*.js`. Offline tests do
not prove the Host actually loaded the built client bundle or that Trae's
live pages still match.

API contract (network; installs a real `@deepseek-ai/dsh` release in a temp
directory and reads the published bundles):

```powershell
node test/dsh-contract.mjs              # latest DSH on npm
node test/dsh-contract.mjs 0.3.0-rc.3   # one exact version
node test/dsh-contract.mjs --json       # machine-readable report
```

The daily `dsh-compatibility` workflow runs it against the latest DSH; a red
run names the exact surface in `test/dsh-contract.mjs` that moved. A contract
pass only proves the API shape exists — for a new DSH line also run the live
checks.

Live checks (network; the image one spends credits — do not run casually):

```powershell
node scripts/verify-provider.mjs
node scripts/verify-through-dsh.mjs
# Do not run verify-tools.mjs until DSH tool schemas are mapped into task requests.
node scripts/verify-usage-all.mjs
node scripts/verify-image.mjs --go   # spends ~8.8 credits per image
```

## Upgrading for a new DSH release

1. Read the DSH release notes / upgrade guide for the new version. Watch for
   changes to `llm` (provider registration), `webServer` (route admission,
   `webserver/request` waterfall), `tools`, `workingDirectory`, attachments,
   client renderer/slots/locale APIs, and the client bundle loading/rev
   mechanism.
2. Install the new DSH, then check the plugin really loads: enable it in the
   profile, confirm no plugin error is reported, and open the settings page.
3. Run `npm test`, then the live checks above (the image one only when needed).
4. Widen or adjust `engines.dsh` only after the above passes; record the new
   verified range in `package.json` and `docs/COMPATIBILITY.md`.
5. Bump the version and tag it: `npm version patch` (or `minor` / `major`) then
   `git push --follow-tags`; the `release` workflow publishes to npm via
   Trusted Publishing (OIDC). Check the `release` run and
   `npm view dsh-trae-suite version`.
6. If the live Trae authorization page changed (the dialog never receives a
   callback, or the site rejects the callback URL), inspect `lib/flow.js` and
   `docs/COMPATIBILITY.md#the-authorization-callback-path` first.
7. For a new DSH line, first check the contract against the candidate version
   (`node test/dsh-contract.mjs <version>`), then widen `engines.dsh` only
   after the contract and live checks pass.

### DSH contract surfaces

`test/dsh-contract.mjs` reads the published bundles of a real DSH release and
checks these surfaces:

| Surface | What the check guards |
|---|---|
| `dsh-llm` adapter registration | `registerAdapter(providers, adapter)` exists |
| `dsh-tools` registration | `tools.register(tool)` exists |
| `dsh-host-webserver` | `webServer` service, `getOrigin()`, `register(route)`, `webserver/request` |
| `dsh-working-directory` | `workingDirectory` service |
| `dsh-attachment` | `attachments` service and `saveImages` |
| `dsh-client-ui-renderer` | `slots` service: `inject` / `register` / `registerFactory` |
| `dsh-client-locale` | `register` / `bind` / `getLocale` |
| `dsh-client-ui-settings-general` | `settings.section` and `settings.section.icon` slots |
| `dsh-client-ui-conversation` | `conversation.input.right` and `conversation.composer.dock` slots |
| `dsh-client-modules` | `window.__ModuleLoader__.load` |

If a check fails, the needle that moved is listed in
`test/dsh-contract.mjs`; inspect the new DSH bundle, then adapt the plugin or
narrow `engines.dsh` (currently `< 0.4.0`, so a 0.4.0 release is out of range
until the contract and live checks pass and the range is widened).

### Pitfalls that have already cost time

- The official authorization page matches the **whole** `auth_callback_url`
  against `http://127.0.0.1:<port>/authorize`. The path cannot carry a
  per-flow token; the 0.1.x path layout is incompatible with 0.2.0 links.
- The callback is answered from the `webserver/request` waterfall (loopback
  peers only) because the browser arrives cross-site with no DSH session;
  registered routes are refused before routing. A plugin answering `/authorize`
  would compete — the first listener that does not call `next()` wins.
- The settings page is served as a versioned client module chunk
  (`/plugins/??<id>/client.js&rev=<rev>`). A plain `/plugins/<id>/client.js`
  request can 404; verify the exact URL DSH advertises, and remember the
  cached bundle is keyed by a rev derived from the artifact's mtime/size, so
  rebuild/copying the file changes it.
- Closing the authorization dialog must not cancel the authorization flow;
  the page offers "Show authorization progress" to reopen it and the dialog
  reopens automatically when the callback arrives.
- Only one plugin can own the `trae` provider route. If `dsh-connect-trae` (or
  any other `trae` owner) is enabled, the settings page reports a conflict;
  disable the other plugin rather than editing routes.
- The Trae device identity is read from the local CN desktop installation;
  the desktop app is never modified. Do not commit or log identity/credential
  files: `$DSH_HOME/.trae-auth.cn.json` and its
  `*.before-auth-<timestamp>-<random>` backups contain secrets.
- The account pool is off by default and changes who is billed; auto check-in
  and text-to-image are opt-in. Don't flip defaults casually.

## Release and publish flow (automated)

- CI: `.github/workflows/ci.yml` — on push to `main` and pull requests, Node 22
  and 24; syntax-checks every `lib/*.js` and runs `npm test`.
- Compatibility: `.github/workflows/dsh-compatibility.yml` — every day
  03:17 UTC (and manual dispatch with a `versions` input) runs
  `node test/dsh-contract.mjs` against the latest published DSH (or the given
  versions). A failure names the changed surface in the job summary.
- Release: `.github/workflows/release.yml` — triggered by a pushed `v*` tag. It
  checks tag == `package.json` version, runs syntax checks and `npm test`, then
  `npm publish --access public` using **npm Trusted Publishing (OIDC)**; there
  is no long-lived npm token in the repository, and provenance is recorded
  automatically.
- Trusted Publishing needs a one-time setup on npmjs.com:
  package `dsh-trae-suite` → Settings → Trusted Publisher → GitHub Actions,
  repository `Kaiii-create/dsh-trae-suite`, workflow `release.yml`; or run
  once as the package owner:
  `npm trust github dsh-trae-suite --file release.yml --repo Kaiii-create/dsh-trae-suite --allow-publish --allow-stage-publish`.
  After that, routine releases need no configuration change.
- Release steps:

  ```powershell
  npm version patch   # or minor / major: bumps package.json, commits, tags vX.Y.Z
  git push --follow-tags
  ```

  Watch the `release` workflow run, then verify with
  `npm view dsh-trae-suite version` and `npm view dsh-trae-suite dist-tags`.
- The published file set comes from the `files` field in `package.json`; check
  `npm pack --dry-run` when adding a new top-level directory.
- Breaking changes (DSH compatibility range bumps, changed Trae flows) are
   checked manually with `npm test`, `test/dsh-contract.mjs` and the live checks
  before tagging; a tag publish is immediate and has no pre-merge guard.
- Anyone may open a PR or fork; only a maintainer merges to `main` and pushes
  tags. Only trusted collaborators should have write access to the repository.

## Community plugin market

- The listing lives in the registry repository
  `awesome-dsh-plugin/awesome-dsh-plugin` at
  `data/plugins/Kaiii-create__dsh-trae-suite.yml` (category `model`).
- The site builds `https://awesome-dsh-plugin.com/plugins.json` from the
  registry on push; this is the source read by the market's **global** region.
- The market's **China** region reads the npm-mirror package
  `dsh-plugin-catalog`, rebuilt by a nightly schedule (roughly 02:23 UTC,
  historically taking several hours) and synced to npmmirror. A freshly merged
  registry entry can therefore be invisible in China for up to about a day;
  switching `设置 → 插件 → 插件配置 → 下载区域` to 全球 shows the source
  immediately, then switch back.
- If the source entry lacks `version` / `npm`, the entry was approved before
  the catalog's npm probe filled them; installation still works via the
  listed install spec, and the fields fill in on a later build.
- Changes to the listing (description, category, install command) go through a
  PR to that registry repository. Package releases themselves need no new
  registry PR.

## Handy commands (local dev, Windows)

```powershell
# run the offline tests
npm test

# install the current workspace build into a DSH profile for manual testing
# (equivalent to the market's install; prefer the plugin manager/CLI)
dsh plugin --profile desktop add dsh-trae-suite@0.2.0
# or a local link for development:
dsh plugin --profile desktop add link:D:/path/to/dsh-trae-suite

# inspect the published package
npm view dsh-trae-suite version
```
