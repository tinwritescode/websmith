# AGENTS.md

Repository guidance for AI coding agents working on `websmith`.

## Stack & Guardrails

- **Stack:** Unified TypeScript monorepo (Node 22+, pnpm, `esbuild`, Zod, Vitest, Playwright).
- **OS & Browser Targets:** macOS first on a cross-platform stack; Chromium-based browsers (Ardia, Chrome, Arc, Brave, Edge, Vivaldi) and Firefox via MV3 `userScripts` WebExtension API.
- **Security Invariants:**
  - The local Daemon binds exclusively to loopback (`127.0.0.1`) and authenticates all state-changing/sensitive routes with a per-install Pairing Token.
  - Never allow arbitrary shell execution from injected browser scripts; every local capability must be explicitly allowlisted and validated with Zod schemas.
  - Enforce least-privilege per-script capability allowlists declared in each Script's Manifest.
  - Keep machine-local state (pairing token, scan roots, manual folder links, pinned defaults) in `~/.config/websmith/local.json`, never in the Git-tracked Workspace.
- **Testing:**
  - Prefer high-level behavioral seams (real loopback Daemon on `127.0.0.1:0`, real temp Git repos/worktrees, real CLI invocations, Extension harness, Playwright DOM fixtures).
  - Inject/stub only OS GUI boundaries (`zed`, `open -a`, Finder `osascript`, LaunchAgent plist path) so the full suite runs deterministically in CI.
  - Keep every PR green on typecheck, lint/check, unit/integration tests, and Playwright tests.

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues on `tinwritescode/websmith` via `gh`. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context repo (`GLOSSARY.md` + `docs/adr/`). See `docs/agents/domain.md`.
