# Compatibility

## DeepSeek Harness versions

| Range | Status |
|---|---|
| `>=0.3.0-rc.2 <0.4.0` | Supported. Tested against `0.3.0-rc.2` (Desktop, Windows). |
| `<0.3.0-rc.2` | Rejected at install. |
| `>=0.4.0` | Rejected until re-tested — service names can change in a minor. |

The range is declared in `engines.dsh`, which alone decides compatibility
(DSH peer-dependency ranges are ignored when it is present). On a runtime
outside the range, installation reports `incompatible-version` with the
runtime's version and the unmet requirement rather than loading and failing
later.

### Why this range and not something looser

The bundle injects six Host services and two Client services, and every one is
part of the compatibility contract:

| Service | Used for |
|---|---|
| `llm` | registers the `trae` provider adapter (`ctx.inject(['llm'])`) |
| `webServer` | mounts the authorization callback and the settings API routes |
| `tools` | registers `trae_draw_image` when the switch is on |
| `workingDirectory` | resolves the session directory for saved images |
| `configEditor` | not used for writes (prefs live in a plugin-owned file) but still part of the mounted surface |
| `logger` | diagnostics |
| Client: `slots`, `locale` | the settings page and its translations |

A rename in any of these between minor versions would break the bundle at
runtime rather than at install time, so the upper bound is honest: untested
minors are refused until verified.

## Trae clients

The machine's Trae install is read for a device identity and an optional
sign-in; credentials themselves come from the authorization flow or the
credential file.

| Client | Identity | Sign-in mirror | Notes |
|---|---|---|---|
| Trae CN (Windows / macOS / Linux) | yes | yes | the primary target |
| TRAE SOLO CN | yes | yes | same storage shape under its own app name |
| Trae (international) | detected | detected but NOT served | personal CN only; an international sign-in is listed but refused rather than billed through the wrong gateway |
| TRAE SOLO (international) | detected | detected but NOT served | same |

## Platforms

| Platform | Device identity | Credential file | Notes |
|---|---|---|---|
| Windows | `%APPDATA%\<app>\User\globalStorage\storage.json` | `$DSH_HOME\.trae-auth.cn.json` | primary; tested |
| macOS | `~/Library/Application Support/<app>/…` | same | path handled, not tested here |
| Linux | `$XDG_CONFIG_HOME/<app>/…` (else `~/.config`) | same | path handled, not tested here |

`DSH_HOME` defaults to `~/.dsh`; a relocated home works through the
`authFile` setting.

## Trae accounts

| Kind | Status |
|---|---|
| Personal CN (`chat_completion` rows, `config_source` 1) | served |
| Tenant-configured (`config_source` 2) | served |
| Account custom models (`config_source` 3, own base_url/key) | excluded — the plugin does not host them |
| Enterprise tenants (`scope=saas`, a billing `account.tenant_id`) | refused at authorization |
| US / other regions | refused |
