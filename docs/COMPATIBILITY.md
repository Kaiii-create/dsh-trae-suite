# Compatibility

## DeepSeek Harness versions

| Range | Status |
|---|---|
| `>=0.3.0-rc.2 <0.4.0` | Declared range. API reference: Desktop `0.3.0-rc.2` (Windows). Other releases have not been individually verified. |
| `<0.3.0-rc.2` | Rejected at install. |
| `>=0.4.0` | Rejected until re-tested — service names can change in a minor. |

The range is declared in `engines.dsh`, which alone decides compatibility
(DSH peer-dependency ranges are ignored when it is present). On a runtime
outside the range, installation reports `incompatible-version` with the
runtime's version and the unmet requirement rather than loading and failing
later.

### Why this range and not something looser

The main service dependencies are:

| Service | Used for |
|---|---|
| `llm` | registers the `trae` provider adapter (`ctx.inject(['llm'])`) |
| `webServer` | mounts the authorization callback and the settings API routes |
| `tools` | registers `trae_draw_image` when the switch is on |
| `workingDirectory` | resolves the session directory for saved images |
| `attachments` (optional) | resolves image references for multimodal inputs |
| Client: UI renderer, slots, locale | the settings page, composer placement and translations |

A rename in any of these between minor versions would break the bundle at
runtime rather than at install time, so the upper bound is honest: untested
minors are refused until verified.

## Trae clients

Local installations supply device identity and version information, not
sign-ins. Credentials come from confirmed browser authorization or an existing
CN credential file. A fallback identity may not be accepted by Trae.

| Client | Identity | Sign-in mirror | Notes |
|---|---|---|---|
| Trae CN (Windows / macOS / Linux) | yes | no | the primary target |
| TRAE SOLO CN | yes | no | same storage shape under its own app name |
| International clients | no | no | not served |

## Platforms

| Platform | Device identity | Credential file | Notes |
|---|---|---|---|
| Windows | `%APPDATA%\<app>\User\globalStorage\storage.json` | `$DSH_HOME\.trae-auth.cn.json` | primary; tested |
| macOS | `~/Library/Application Support/<app>/…` | same | path handled, not tested here |
| Linux | `$XDG_CONFIG_HOME/<app>/…` (else `~/.config`) | same | path handled, not tested here |

`DSH_HOME` defaults to `~/.dsh`. `authFile` overrides the credential file only,
not the preferences, catalog cache or statistics location.

## Trae accounts

| Kind | Status |
|---|---|
| Personal CN (`chat_completion` rows, `config_source` 1) | served |
| Tenant-configured (`config_source` 2) | served |
| Account custom models (`config_source` 3, own base_url/key) | excluded — the plugin does not host them |
| Enterprise tenants (`scope=saas`, a billing `account.tenant_id`) | refused at authorization |
| US / other regions | refused |
