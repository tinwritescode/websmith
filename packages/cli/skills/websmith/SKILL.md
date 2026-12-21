---
name: websmith
description: >
  Author, validate, build, deploy, toggle, and debug browser Scripts and
  Workspace Custom Actions with the websmith CLI. Use when the user asks to
  customize a web page, scaffold or edit a websmith Script, add a Workspace
  Custom Action, configure Workspace apps, or inspect Script runtime logs.
---

# websmith

Use the `websmith` CLI with `--json` to author, validate, deploy, and debug browser Scripts inside a user's Git-tracked Workspace without manual browser clicks.

## Guardrails

- **Explicit user-requested deploys only.** Edit Scripts, Custom Actions, or `config.json`, toggle Scripts, or run `websmith deploy` only when the user explicitly asks. Never perform unasked background Script mutations or deployments.
- **Least-privilege Capabilities only.** Declare only the exact Capability IDs a Script calls in `scripts/<id>/manifest.json`. Never add unused Capabilities, and never attempt arbitrary shell execution from a browser Script.
- **Keep Local Config private.** Machine-local state (`~/.config/websmith/local.json`, Pairing Token, `manualLinks`, `pinnedDefaults`) stays out of the Git-tracked Workspace, Script code, and chat responses.

## Agent Workflow

Follow these steps in order whenever the user asks to create, update, or debug a Script:

1. **Inspect Workspace and target page.**
   Run `websmith status --json` and `websmith list --json` to confirm the Workspace path, Daemon reachability, and existing Scripts. Inspect the target page URL pattern and DOM structure before writing selectors.
   _Done when:_ you know the Workspace path, whether the Daemon is running, and the exact match pattern + DOM anchor.
2. **Scaffold or edit the Script.**
   Create a new Script with `websmith new <id> --match <pattern> [--capability <cap>] --json`, or edit `scripts/<id>/manifest.json` and `scripts/<id>/index.ts`.
   Use `@websmith/bridge` (`mountShadow`, `onNavigate`, `installGlobalErrorHandlers`, `bridge`) so UI is isolated in Shadow DOM, survives SPA navigation, and forwards uncaught errors to the Daemon.
   _Done when:_ `manifest.json` declares minimal `matches` and least-privilege `capabilities`, and the entry module handles re-entry idempotently.
3. **Validate before deploying.**
   Run `websmith validate [id] --json` (omit `[id]` if you also changed `config.json` or `actions/`).
   _Done when:_ exit code is `0` and JSON returns `"ok": true, "valid": true, "errors": []`.
4. **Deploy on explicit user request.**
   Run `websmith deploy [id] --json` (add `--reload` if open matching tabs should reload immediately).
   The Daemon re-validates, re-bundles via `esbuild`, hot-reloads `actions/`, increments `revision`, and pushes a `scripts.updated` SSE event to the MV3 Extension (`userScripts` API, no `eval()`).
   _Done when:_ exit code is `0` and `"ok": true` with the deployed Script ID in `scripts`.
5. **Inspect live runtime logs.**
   Run `websmith logs --script <id> --limit 50 --json` (or `--level error` to filter failures).
   _Done when:_ expected info logs appear and no unexpected `error` entries exist.
6. **Fix and redeploy.**
   If `websmith logs` reports runtime errors or missing DOM anchors, fix the Script, re-run `websmith validate <id> --json`, re-run `websmith deploy <id> --json`, and re-check `websmith logs --script <id> --json`.

## CLI Reference

Global options accepted by commands:

- `--workspace <path>` — Override Workspace path (Workspace commands: `init`, `new`, `validate`, `build`, `list`, `status`, `daemon`; Daemon-routed `deploy`, `toggle`, and `logs` use Local Config)
- `--local-config <path>` — Override Local Config path (also `WEBSMITH_LOCAL_CONFIG`)
- `--json` — Machine-readable JSON output
- `-h, --help` / `-v, --version`

Exit codes: `0` success, `1` runtime error (e.g., Daemon unreachable), `2` usage or validation error.

Error JSON envelope (all commands):

```json
{
  "ok": false,
  "command": "<cmd>",
  "code": "USAGE_ERROR | VALIDATION_ERROR | RUNTIME_ERROR",
  "error": "<message>"
}
```

| Command                     | Flags                                                                                                                                                                             | `--json` Contract                                                                                                                                                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `websmith init [path]`      | `--port <1..65535>`, `--scan-root <path>` (repeatable)                                                                                                                            | `{ ok, command: "init", workspacePath, localConfigPath, createdWorkspaceConfig, createdStarterScript, createdLocalConfig, scripts: string[] }`                                                                                                  |
| `websmith new <id>`         | `--name <str>`, `--match <pattern>` (repeatable, default `https://example.com/*`), `--capability <id>` (repeatable), `--description <str>`, `--entry <file>` (default `index.ts`) | `{ ok, command: "new", id, scriptDir, manifestPath, entryPath, manifest }`                                                                                                                                                                      |
| `websmith validate [id]`    | — (validates `config.json`, Scripts, and when `[id]` is omitted, `actions/`)                                                                                                      | `{ ok, command: "validate", workspacePath, valid, configValid, scriptCount, scripts, actionCount, actions, errors }`                                                                                                                            |
| `websmith build [id]`       | `--out-dir <path>` (default `<workspace>/dist`), `--minify`                                                                                                                       | `{ ok, command: "build", workspacePath, scripts: [{ id, hash, byteLength, outPath, metaPath, warnings }] }`                                                                                                                                     |
| `websmith deploy [id]`      | `--reload`                                                                                                                                                                        | `{ ok, command: "deploy", revision, reload, scripts: [{ id, enabled, hash, byteLength, warnings }], actions?, actionErrors? }`                                                                                                                  |
| `websmith list`             | —                                                                                                                                                                                 | `{ ok, command: "list", source: "daemon" \| "workspace", revision?, workspacePath?, scripts: [{ id, name, version, enabled, matches, capabilities, hash?, byteLength? }] }`                                                                     |
| `websmith toggle <id>`      | `--on` or `--off` (omit both to flip)                                                                                                                                             | `{ ok, command: "toggle", id, enabled, revision, manifest }`                                                                                                                                                                                    |
| `websmith logs`             | `--script <id>`, `--level <debug\|info\|warn\|error>`, `--limit <N>`                                                                                                              | `{ ok, command: "logs", entries: [{ id, timestamp, scriptId, level, message, meta?, url?, stack? }], total }`                                                                                                                                   |
| `websmith status`           | `--plist-dir <dir>`                                                                                                                                                               | `{ ok, command: "status", workspacePath, localConfigPath, localConfigExists, daemon: { running, url, port, version?, revision?, scriptCount?, enabledScriptCount?, sseClients?, logCount?, uptimeMs?, actions?, actionErrors? }, launchAgent }` |
| `websmith daemon start`     | `--port <0..65535>`                                                                                                                                                               | `{ ok, command: "daemon start", host, port, url, revision, workspacePath, localConfigPath }`                                                                                                                                                    |
| `websmith daemon status`    | `--plist-dir <dir>`                                                                                                                                                               | `{ ok, command: "daemon status", running, url, port, version?, revision?, workspacePath?, scriptCount?, enabledScriptCount?, sseClients?, logCount?, uptimeMs?, launchAgent }`                                                                  |
| `websmith daemon install`   | `--port <1..65535>`, `--plist-dir <dir>`                                                                                                                                          | `{ ok, command: "daemon install", label, plistPath, stdoutLogPath, stderrLogPath, loaded, launchctlSkipped }`                                                                                                                                   |
| `websmith daemon uninstall` | `--plist-dir <dir>`                                                                                                                                                               | `{ ok, command: "daemon uninstall", label, plistPath, removed, unloaded, launchctlSkipped }`                                                                                                                                                    |
| `websmith skill install`    | `--target <claude\|codex\|antigravity\|cursor\|all>` (repeatable), `--dir <path>`, `--home <path>`, `--link`                                                                      | `{ ok, command: "skill install", skillName: "websmith", mode: "copy" \| "link", sourcePath, installed: [{ target, targetDir, skillPath, mode }] }`                                                                                              |

## Manifest Schema (`scripts/<id>/manifest.json`)

```json
{
  "id": "my-script",
  "name": "My Script",
  "version": "0.1.0",
  "enabled": true,
  "matches": ["https://github.com/*"],
  "excludeMatches": ["https://github.com/settings/*"],
  "runAt": "document_idle",
  "capabilities": ["storage.get", "storage.set"],
  "description": "Short summary of what the Script does.",
  "entry": "index.ts"
}
```

Rules enforced by `ManifestSchema`:

- `id`: `/^[a-z0-9][a-z0-9-]*$/`, must exactly match the folder name under `scripts/<id>/`.
- `name`, `version`: non-empty strings.
- `enabled`: boolean (default `true`).
- `matches`: non-empty array of WebExtension match patterns (`<all_urls>` or `<scheme>://<host>/<path>`).
- `excludeMatches`: optional array of WebExtension match patterns.
- `runAt`: `"document_start" | "document_end" | "document_idle"` (default `"document_idle"`).
- `capabilities`: array of allowlisted Capability IDs (default `[]`).
- `description`: optional string.
- `entry`: relative path inside `scripts/<id>/` (default `"index.ts"`; no leading `/` or `..`).

## Capability Allowlist

The Daemon rejects any `bridge.call(capability, payload)` not listed in the calling Script's `manifest.json` `capabilities` array.

Built-in Capabilities:

- **Repos:** `repos.find` (`{ repo, refresh? }`), `repos.link` (`{ repo, path, pin? }`), `repos.unlink` (`{ repo, path? }`), `repos.pin` (`{ repo, path: string | null }`), `repos.pickFolder` (`{ repo?, prompt?, pin? }`), `repos.clone` (`{ repo, cloneId?, parentDir?, directoryName?, protocol?, openAppId? }`).
- **Apps:** `apps.list` (`{}`), `apps.open` (`{ appId, target: { kind: "repo", path, repo? } | { kind: "pr", repo, pr, path?, branch? } }`).
- **HTTP:** `http.fetch` (`{ url, method?, headers?, body?, timeoutMs? }`, `http:`/`https:` only, returns `{ status, statusText, ok, headers, body }`).
- **Storage:** `storage.get` (`{ key, namespace? }`), `storage.set` (`{ key, value, namespace? }`), `storage.delete` (`{ key, namespace? }`). Default namespace is private `script:<self>`; pass `"shared:<name>"` for cross-script state. Stored outside the Git Workspace under Local Config state.
- **Custom Actions:** `action.<name>` matching `/^action\.[a-z][a-z0-9-]*$/`.

## Bridge SDK (`@websmith/bridge`)

`esbuild` resolves `@websmith/bridge` automatically when bundling Workspace Scripts.

```ts
import { bridge, installGlobalErrorHandlers, mountShadow, onNavigate } from "@websmith/bridge";

installGlobalErrorHandlers(bridge);

function render(url: URL): void {
  const { root } = mountShadow({
    id: "my-script-panel",
    target: document.body,
    position: "append",
    styles: `.badge { font: 12px/1.4 system-ui; }`,
  });
  const badge = document.createElement("div");
  badge.className = "badge";
  badge.textContent = `Active on ${url.pathname}`;
  root.replaceChildren(badge);
}

onNavigate(render, { emitInitial: true });
```

Exports:

- `bridge.call<T>(capability, payload?)` — Invokes a declared Daemon Capability; throws `BridgeError` (`code`, `message`, `details`) on denial or error.
- `bridge.log(level, message, meta?)` — Forwards structured logs (`"debug" | "info" | "warn" | "error"`) to the Daemon buffer (`websmith logs`).
- `bridge.onEvent(type, handler)` — Subscribes to Daemon SSE events forwarded by the Extension to authorized Scripts (`"clone.progress"` for Scripts declaring `"repos.clone"`, or `"*"`); returns `() => void` unsubscribe.
- `mountShadow({ id, target?, position?, styles?, mode? })` — Idempotently mounts or reuses a Shadow DOM host (`position`: `"append" | "prepend" | "before" | "after"`); returns `{ host, shadow, root, unmount() }`.
- `onNavigate(callback, { emitInitial? })` — Hooks `pushState`, `replaceState`, `popstate`, `hashchange`, `navigation` (`navigatesuccess`), `turbo:load`, `turbo:render`, `pjax:end`, and a `MutationObserver` URL check fallback; returns teardown `() => void`.
- `installGlobalErrorHandlers(bridge)` — Captures deduplicated `error` and `unhandledrejection` events and sends them via `bridge.log("error", ...)`; returns teardown `() => void`.

## Workspace Custom Actions (`actions/<name>.ts`)

Add typed local capabilities under `<workspace>/actions/` (`.ts`, `.js`, or `.mjs`) using `defineCustomAction` from `@websmith/daemon` and Zod schemas:

```ts
import { defineCustomAction } from "@websmith/daemon";
import { z } from "zod";

export default defineCustomAction({
  name: "hello",
  description: "Return a greeting from the local Daemon.",
  inputSchema: z.object({ who: z.string().min(1) }),
  outputSchema: z.object({ greeting: z.string() }),
  async handler(input, _ctx) {
    return { greeting: `Hello, ${input.who}!` };
  },
});
```

- Export via `export default` or `export const action`.
- `name` must match `/^[a-z][a-z0-9-]*$/` and is exposed as capability `action.<name>`.
- Add `"action.<name>"` to a Script's `manifest.json` `capabilities` array before calling `bridge.call("action.<name>", payload)`.
- Run `websmith validate --json` to verify all Custom Actions, then `websmith deploy --json` to hot-reload them in the Daemon.
