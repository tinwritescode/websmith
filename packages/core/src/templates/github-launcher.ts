import type { Manifest } from "../schemas.js";

export interface TemplateFile {
  readonly path: string;
  readonly content: string;
}

export const STARTER_GITHUB_LAUNCHER_MANIFEST: Manifest = {
  id: "github-launcher",
  name: "GitHub Launcher",
  version: "0.1.0",
  enabled: true,
  description: "Launch local apps (Zed, Git Tree Compare) from GitHub repository and PR pages.",
  matches: ["https://github.com/*"],
  runAt: "document_idle",
  capabilities: [
    "repos.find",
    "repos.pin",
    "repos.pickFolder",
    "repos.clone",
    "apps.open",
    "apps.list",
  ],
  entry: "index.ts",
};

const GITHUB_PAGE_TS = `import type { MountShadowPosition } from "@websmith/bridge";

export type GitHubPage =
  | { readonly kind: "none" }
  | {
      readonly kind: "repo";
      readonly repo: string;
      readonly owner: string;
      readonly repoName: string;
    }
  | {
      readonly kind: "pr";
      readonly repo: string;
      readonly owner: string;
      readonly repoName: string;
      readonly pr: number;
      readonly headBranch: string | null;
    };

export interface RepoMatch {
  readonly repo: string;
  readonly path: string;
  readonly name: string;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly headCommit: string | null;
  readonly isMainWorktree: boolean;
  readonly remoteName: string | null;
  readonly remoteUrl: string | null;
  readonly source: "discovered" | "manual";
  readonly isPinned: boolean;
  readonly exists: boolean;
}

export interface RepoFindResult {
  readonly repo: string;
  readonly matches: RepoMatch[];
  readonly pinnedPath: string | null;
  readonly cloneDefaults: {
    readonly protocol: "ssh" | "https" | "gh";
    readonly baseDir: string;
  };
}

export interface AppDefinition {
  readonly id: string;
  readonly name: string;
  readonly kind?: "editor" | "diff" | "terminal" | "finder" | "custom";
  readonly repoTarget?: {
    readonly command: string;
    readonly args: string[];
  };
  readonly prTarget?:
    | { readonly urlTemplate: string }
    | { readonly command: string; readonly args: string[] };
}

export interface AppsListResult {
  readonly apps: AppDefinition[];
}

export interface ReposPickFolderResult {
  readonly cancelled: boolean;
  readonly path: string | null;
  readonly linked: boolean;
  readonly repo: string | null;
}

export interface ReposCloneResult {
  readonly cloneId: string;
  readonly repo: string;
  readonly protocol: "ssh" | "https" | "gh";
  readonly path: string;
  readonly stage: "done";
}

export interface CloneProgressEvent {
  readonly type: "clone.progress";
  readonly cloneId: string;
  readonly repo: string;
  readonly stage: "starting" | "cloning" | "indexing" | "opening" | "done" | "error";
  readonly percent?: number;
  readonly message: string;
  readonly path?: string;
  readonly error?: string;
  readonly timestamp?: string;
}

export interface DocumentQueryLike {
  querySelector(
    selector: string,
  ): {
    textContent?: string | null;
    getAttribute?(name: string): string | null;
  } | null;
}

export interface MountPlacement {
  readonly target: Element;
  readonly position: MountShadowPosition;
}

const SLUG_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/;
const PR_NUMBER_PATTERN = /^\\d+$/;

const RESERVED_TOP_LEVEL_PATHS = new Set([
  "about",
  "account",
  "apps",
  "cli",
  "codesearch",
  "codespaces",
  "collections",
  "contact",
  "customer-stories",
  "dashboard",
  "desktop",
  "discussions",
  "edu",
  "enterprise",
  "events",
  "explore",
  "features",
  "git-guides",
  "integrations",
  "issues",
  "join",
  "login",
  "logout",
  "marketplace",
  "mobile",
  "new",
  "nonprofit",
  "notifications",
  "organizations",
  "orgs",
  "packages",
  "pricing",
  "pulls",
  "readme",
  "search",
  "security",
  "sessions",
  "settings",
  "signup",
  "site",
  "sponsors",
  "stars",
  "team",
  "topics",
  "trending",
  "users",
  "watching",
]);

function normalizeBranchText(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim().replace(/\\s+/g, " ");
  if (trimmed.length === 0) {
    return null;
  }
  const colonIndex = trimmed.indexOf(":");
  const branch = colonIndex >= 0 ? trimmed.slice(colonIndex + 1).trim() : trimmed;
  return branch.length > 0 ? branch : null;
}

export function extractPrHeadBranch(doc?: DocumentQueryLike | null): string | null {
  if (!doc) {
    return null;
  }

  const dataHeadRef = doc.querySelector("[data-head-ref]");
  if (dataHeadRef) {
    const attrVal = normalizeBranchText(dataHeadRef.getAttribute?.("data-head-ref"));
    if (attrVal) {
      return attrVal;
    }
    const textVal = normalizeBranchText(dataHeadRef.textContent);
    if (textVal) {
      return textVal;
    }
  }

  const selectors = [
    ".commit-ref.head-ref",
    ".head-ref",
    '[data-testid="head-ref"]',
    "clipboard-copy[aria-label*='branch']",
  ];

  for (const selector of selectors) {
    const el = doc.querySelector(selector);
    if (!el) {
      continue;
    }
    const fromText = normalizeBranchText(el.textContent);
    if (fromText) {
      return fromText;
    }
    const fromTitle = normalizeBranchText(el.getAttribute?.("title"));
    if (fromTitle) {
      return fromTitle;
    }
  }

  return null;
}

export function parseGitHubPage(url: URL, doc?: DocumentQueryLike | null): GitHubPage {
  const host = url.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") {
    return { kind: "none" };
  }

  const segments = url.pathname.split("/").filter((part) => part.length > 0);
  if (segments.length < 2) {
    return { kind: "none" };
  }

  const owner = segments[0] ?? "";
  const rawRepo = segments[1] ?? "";
  const repoName = rawRepo.replace(/\\.git$/i, "");

  if (
    RESERVED_TOP_LEVEL_PATHS.has(owner.toLowerCase()) ||
    !SLUG_SEGMENT_PATTERN.test(owner) ||
    !SLUG_SEGMENT_PATTERN.test(repoName)
  ) {
    return { kind: "none" };
  }

  const repo = \`\${owner}/\${repoName}\`;
  const section = segments[2]?.toLowerCase();
  const sectionId = segments[3];

  if (section === "pull" && sectionId && PR_NUMBER_PATTERN.test(sectionId)) {
    const pr = Number.parseInt(sectionId, 10);
    if (Number.isInteger(pr) && pr > 0) {
      return {
        kind: "pr",
        repo,
        owner,
        repoName,
        pr,
        headBranch: extractPrHeadBranch(doc),
      };
    }
  }

  return {
    kind: "repo",
    repo,
    owner,
    repoName,
  };
}

export interface ResolvableMatch {
  readonly path: string;
  readonly branch: string | null;
  readonly isPinned: boolean;
  readonly exists: boolean;
}

export function resolvePrimaryMatch<T extends ResolvableMatch>(
  matches: readonly T[],
  pinnedPath: string | null,
  headBranch?: string | null,
): T | null {
  const active = matches.filter((m) => m.exists);
  if (active.length === 0) {
    return null;
  }

  if (headBranch) {
    const branchMatches = active.filter((m) => m.branch === headBranch);
    if (branchMatches.length > 0) {
      const pinnedBranchMatch = branchMatches.find(
        (m) => m.isPinned || (pinnedPath !== null && m.path === pinnedPath),
      );
      return pinnedBranchMatch ?? branchMatches[0] ?? null;
    }
  }

  const pinnedMatch = active.find(
    (m) => m.isPinned || (pinnedPath !== null && m.path === pinnedPath),
  );
  if (pinnedMatch) {
    return pinnedMatch;
  }

  if (active.length === 1) {
    return active[0] ?? null;
  }

  return null;
}

export function resolveActiveMatch<T extends ResolvableMatch>(
  matches: readonly T[],
  pinnedPath: string | null,
  headBranch?: string | null,
): T | null {
  const primary = resolvePrimaryMatch(matches, pinnedPath, headBranch);
  if (primary) {
    return primary;
  }
  return matches.find((m) => m.exists !== false) ?? null;
}

export function findMountPlacement(
  page: Exclude<GitHubPage, { kind: "none" }>,
  doc: Document,
): MountPlacement | null {
  if (page.kind === "pr") {
    const prCandidates: Array<[string, MountShadowPosition]> = [
      [".gh-header-actions", "prepend"],
      [".gh-header-meta", "append"],
      ["#partial-discussion-header", "append"],
      ["main", "prepend"],
    ];
    for (const [selector, position] of prCandidates) {
      const el = doc.querySelector(selector);
      if (el) {
        return { target: el, position };
      }
    }
  } else {
    const repoCandidates: Array<[string, MountShadowPosition]> = [
      ['[data-testid="code-button"]', "before"],
      ["get-repo", "before"],
      [".file-navigation", "append"],
      [".pagehead-actions", "before"],
      ["#repository-container-header", "append"],
      ["main", "prepend"],
    ];
    for (const [selector, position] of repoCandidates) {
      const el = doc.querySelector(selector);
      if (el) {
        return { target: el, position };
      }
    }
  }

  if (doc.body) {
    return { target: doc.body, position: "prepend" };
  }
  return null;
}
`;

const STYLES_TS = `export const LAUNCHER_STYLES = \`
:host {
  all: initial;
  display: inline-flex;
  align-items: center;
  position: relative;
  vertical-align: middle;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
  font-size: 13px;
  line-height: 1.4;
  color: #1f2328;
  box-sizing: border-box;
  margin-right: 8px;
}

*, *::before, *::after {
  box-sizing: border-box;
}

.ws-controls {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  position: relative;
}

.ws-split-group {
  display: inline-flex;
  align-items: stretch;
  border-radius: 6px;
  box-shadow: 0 1px 0 rgba(31, 35, 40, 0.04);
}

.ws-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 11px;
  border: 1px solid #d0d7de;
  background-color: #f6f8fa;
  color: #1f2328;
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.ws-btn:hover:not(:disabled) {
  background-color: #eef1f4;
  border-color: #afb8c1;
}

.ws-btn:active:not(:disabled) {
  background-color: #e6eaef;
}

.ws-btn:focus-visible {
  outline: 2px solid #0969da;
  outline-offset: 1px;
  z-index: 2;
}

.ws-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.ws-btn-primary {
  border-top-left-radius: 6px;
  border-bottom-left-radius: 6px;
  border-right: none;
  background-color: #1f883d;
  border-color: rgba(31, 35, 40, 0.15);
  color: #ffffff;
}

.ws-btn-primary:hover:not(:disabled) {
  background-color: #1a7f37;
  border-color: rgba(31, 35, 40, 0.25);
}

.ws-btn-chevron {
  padding: 0 8px;
  border-top-right-radius: 6px;
  border-bottom-right-radius: 6px;
  background-color: #1f883d;
  border-color: rgba(31, 35, 40, 0.15);
  border-left: 1px solid rgba(255, 255, 255, 0.22);
  color: #ffffff;
}

.ws-btn-chevron:hover:not(:disabled) {
  background-color: #1a7f37;
  border-color: rgba(31, 35, 40, 0.25);
}

.ws-btn-secondary {
  border-radius: 6px;
}

.ws-count-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.2);
  font-size: 11px;
  font-weight: 600;
}

.ws-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  width: 340px;
  max-width: min(360px, 92vw);
  background: #ffffff;
  border: 1px solid #d0d7de;
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(31, 35, 40, 0.16);
  z-index: 2147483000;
  overflow: hidden;
  color: #1f2328;
}

.ws-popover-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid #d8dee4;
  background: #f6f8fa;
}

.ws-popover-title {
  font-size: 12px;
  font-weight: 600;
  color: #1f2328;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-popover-subtitle {
  font-size: 11px;
  color: #59636e;
  flex-shrink: 0;
}

.ws-section {
  padding: 8px 10px;
  border-bottom: 1px solid #eaeef2;
}

.ws-section:last-child {
  border-bottom: none;
}

.ws-section-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: #59636e;
  margin-bottom: 6px;
}

.ws-empty {
  font-size: 12px;
  color: #59636e;
  padding: 4px 2px;
}

.ws-match-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ws-match-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px;
  border: 1px solid #e1e4e8;
  border-radius: 6px;
  background: #ffffff;
}

.ws-match-row[data-ws-highlighted="true"] {
  border-color: #1f883d;
  background: #f0fff4;
}

.ws-match-open {
  appearance: none;
  border: none;
  background: transparent;
  padding: 0;
  margin: 0;
  flex: 1;
  min-width: 0;
  text-align: left;
  cursor: pointer;
  color: inherit;
  font-family: inherit;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.ws-match-open:hover .ws-match-name {
  color: #0969da;
  text-decoration: underline;
}

.ws-match-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.ws-match-name {
  font-size: 12px;
  font-weight: 600;
  color: #1f2328;
}

.ws-match-path {
  font-family: ui-monospace, SFMono-Regular, SF Mono, Menlo, Consolas, monospace;
  font-size: 11px;
  color: #59636e;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  line-height: 1.5;
}

.ws-badge-branch {
  background: #ddf4ff;
  color: #0969da;
}

.ws-badge-kind {
  background: #eff1f3;
  color: #59636e;
}

.ws-badge-pr {
  background: #dafbe1;
  color: #116329;
}

.ws-pin-btn {
  appearance: none;
  border: 1px solid #d0d7de;
  background: #f6f8fa;
  color: #59636e;
  border-radius: 6px;
  padding: 4px 7px;
  font-family: inherit;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}

.ws-pin-btn:hover {
  background: #eaeef2;
  color: #1f2328;
}

.ws-pin-btn[data-ws-pinned="true"] {
  background: #fff8c5;
  border-color: #d4a72c;
  color: #7d4e00;
}

.ws-action-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ws-action-btn {
  appearance: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 7px 10px;
  border: 1px solid #d0d7de;
  border-radius: 6px;
  background: #f6f8fa;
  color: #1f2328;
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  text-align: left;
}

.ws-action-btn:hover:not(:disabled) {
  background: #eef1f4;
  border-color: #afb8c1;
}

.ws-action-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.ws-action-meta {
  font-size: 11px;
  font-weight: 400;
  color: #59636e;
}

.ws-clone-progress {
  margin-top: 8px;
  padding: 8px;
  border-radius: 6px;
  border: 1px solid #d0d7de;
  background: #f6f8fa;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ws-clone-progress[data-ws-clone-stage="done"] {
  border-color: #4ac26b;
  background: #dafbe1;
}

.ws-clone-progress[data-ws-clone-stage="error"] {
  border-color: #ff8182;
  background: #ffebe9;
}

.ws-progress-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  font-weight: 600;
}

.ws-progress-track {
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: rgba(31, 35, 40, 0.12);
  overflow: hidden;
}

.ws-progress-bar {
  height: 100%;
  border-radius: 999px;
  background: #1f883d;
  transition: width 150ms ease;
}

.ws-progress-message {
  font-size: 11px;
  color: #59636e;
  word-break: break-word;
}

.ws-status {
  padding: 7px 10px;
  font-size: 12px;
  border-top: 1px solid #eaeef2;
  background: #f6f8fa;
  color: #1f2328;
}

.ws-status[data-ws-status-kind="error"] {
  background: #ffebe9;
  color: #cf222e;
}

.ws-status[data-ws-status-kind="success"] {
  background: #dafbe1;
  color: #116329;
}
\`;
`;

const UI_TS = `import {
  type AppDefinition,
  type CloneProgressEvent,
  type GitHubPage,
  type RepoMatch,
  resolveActiveMatch,
  resolvePrimaryMatch,
} from "./github-page";

export type ActiveGitHubPage = Exclude<GitHubPage, { kind: "none" }>;

export interface CloneProgressState {
  readonly cloneId: string;
  readonly stage: CloneProgressEvent["stage"];
  readonly percent?: number;
  readonly message: string;
  readonly path?: string;
  readonly error?: string;
}

export interface LauncherStatusMessage {
  readonly kind: "info" | "success" | "error";
  readonly text: string;
}

export interface LauncherState {
  readonly page: ActiveGitHubPage;
  readonly loading: boolean;
  readonly popoverOpen: boolean;
  readonly matches: readonly RepoMatch[];
  readonly pinnedPath: string | null;
  readonly apps: readonly AppDefinition[];
  readonly busyAction: string | null;
  readonly cloneProgress: CloneProgressState | null;
  readonly status: LauncherStatusMessage | null;
}

export interface LauncherCallbacks {
  onPrimaryOpen(): void;
  onTogglePopover(): void;
  onOpenPrDiff(): void;
  onOpenMatch(matchPath: string): void;
  onPinMatch(matchPath: string, currentlyPinned: boolean): void;
  onOpenApp(appId: string): void;
  onPickFolder(): void;
  onCloneRepo(): void;
}

const boundRoots = new WeakMap<HTMLElement, { current: LauncherCallbacks }>();

function ensureDelegatedClickHandler(root: HTMLElement, callbacks: LauncherCallbacks): void {
  const existing = boundRoots.get(root);
  if (existing) {
    existing.current = callbacks;
    return;
  }

  const ref = { current: callbacks };
  boundRoots.set(root, ref);

  root.addEventListener("click", (event: MouseEvent) => {
    const rawTarget = event.target;
    if (!(rawTarget instanceof Element)) {
      return;
    }
    const actionEl = rawTarget.closest<HTMLElement>("[data-ws-action]");
    if (!actionEl) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const action = actionEl.dataset.wsAction;
    const cb = ref.current;

    switch (action) {
      case "primary-open":
        cb.onPrimaryOpen();
        break;
      case "toggle-popover":
        cb.onTogglePopover();
        break;
      case "open-pr-diff":
        cb.onOpenPrDiff();
        break;
      case "open-match": {
        const matchPath = actionEl.dataset.wsMatchPath;
        if (matchPath) {
          cb.onOpenMatch(matchPath);
        }
        break;
      }
      case "pin-match": {
        const matchPath = actionEl.dataset.wsMatchPath;
        if (matchPath) {
          cb.onPinMatch(matchPath, actionEl.dataset.wsPinned === "true");
        }
        break;
      }
      case "open-app": {
        const appId = actionEl.dataset.wsAppId;
        if (appId) {
          cb.onOpenApp(appId);
        }
        break;
      }
      case "pick-folder":
        cb.onPickFolder();
        break;
      case "clone-repo":
        cb.onCloneRepo();
        break;
    }
  });
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function getZedName(apps: readonly AppDefinition[]): string {
  return apps.find((a) => a.id === "zed")?.name ?? "Zed";
}

function getGitTreeCompareApp(apps: readonly AppDefinition[]): AppDefinition | undefined {
  return apps.find((a) => a.id === "git-tree-compare");
}

function getExtraApps(apps: readonly AppDefinition[], pageKind: "repo" | "pr"): AppDefinition[] {
  return apps.filter((app) => {
    if (app.id === "zed" || app.id === "git-tree-compare") {
      return false;
    }
    if (pageKind === "pr") {
      return Boolean(app.prTarget || app.repoTarget);
    }
    return Boolean(app.repoTarget);
  });
}

function buildMatchRow(
  doc: Document,
  match: RepoMatch,
  isPrBranchMatch: boolean,
  isPrimary: boolean,
): HTMLElement {
  const row = el(doc, "div", "ws-match-row");
  row.dataset.wsMatchPath = match.path;
  if (isPrBranchMatch || isPrimary) {
    row.dataset.wsHighlighted = "true";
  }

  const openBtn = el(doc, "button", "ws-match-open");
  openBtn.type = "button";
  openBtn.dataset.wsAction = "open-match";
  openBtn.dataset.wsMatchPath = match.path;
  openBtn.title = \`Open \${match.path} in Zed\`;

  const topLine = el(doc, "div", "ws-match-top");
  topLine.appendChild(el(doc, "span", "ws-match-name", match.name));

  const branchText = match.detached ? "detached" : match.branch;
  if (branchText) {
    const branchBadge = el(doc, "span", "ws-badge ws-badge-branch", branchText);
    branchBadge.dataset.wsBadge = "branch";
    topLine.appendChild(branchBadge);
  }

  const kindLabel = match.isMainWorktree
    ? "main"
    : match.source === "manual"
      ? "manual"
      : "worktree";
  const kindBadge = el(doc, "span", "ws-badge ws-badge-kind", kindLabel);
  kindBadge.dataset.wsBadge = "kind";
  topLine.appendChild(kindBadge);

  if (isPrBranchMatch) {
    const prBadge = el(doc, "span", "ws-badge ws-badge-pr", "PR branch");
    prBadge.dataset.wsBadge = "pr-branch";
    topLine.appendChild(prBadge);
  }

  openBtn.appendChild(topLine);
  openBtn.appendChild(el(doc, "span", "ws-match-path", match.path));

  const pinBtn = el(doc, "button", "ws-pin-btn", match.isPinned ? "Pinned" : "Pin");
  pinBtn.type = "button";
  pinBtn.dataset.wsAction = "pin-match";
  pinBtn.dataset.wsMatchPath = match.path;
  pinBtn.dataset.wsPinned = match.isPinned ? "true" : "false";
  pinBtn.setAttribute("aria-pressed", match.isPinned ? "true" : "false");
  pinBtn.title = match.isPinned ? "Unpin default worktree" : "Pin as default for this repo";

  row.appendChild(openBtn);
  row.appendChild(pinBtn);
  return row;
}

function buildCloneProgress(doc: Document, progress: CloneProgressState): HTMLElement {
  const box = el(doc, "div", "ws-clone-progress");
  box.dataset.wsRole = "clone-progress";
  box.dataset.wsCloneStage = progress.stage;

  const header = el(doc, "div", "ws-progress-header");
  const stageLabel = el(doc, "span", undefined, \`Clone: \${progress.stage}\`);
  stageLabel.dataset.wsCloneStageLabel = "true";
  const pctValue = progress.percent ?? (progress.stage === "done" ? 100 : 0);
  const pctLabel = el(doc, "span", undefined, \`\${pctValue}%\`);
  pctLabel.dataset.wsClonePercent = String(pctValue);
  header.appendChild(stageLabel);
  header.appendChild(pctLabel);
  box.appendChild(header);

  const track = el(doc, "div", "ws-progress-track");
  const bar = el(doc, "div", "ws-progress-bar");
  bar.style.width = \`\${Math.max(0, Math.min(100, pctValue))}%\`;
  track.appendChild(bar);
  box.appendChild(track);

  const msg = el(doc, "div", "ws-progress-message", progress.message);
  msg.dataset.wsCloneMessage = "true";
  box.appendChild(msg);

  return box;
}

function buildPopover(doc: Document, state: LauncherState): HTMLElement {
  const headBranch = state.page.kind === "pr" ? state.page.headBranch : null;
  const primaryMatch = resolvePrimaryMatch(state.matches, state.pinnedPath, headBranch);
  const activeMatch = resolveActiveMatch(state.matches, state.pinnedPath, headBranch);

  const popover = el(doc, "div", "ws-popover");
  popover.dataset.wsRole = "popover";
  popover.setAttribute("role", "menu");

  // Header
  const header = el(doc, "div", "ws-popover-header");
  header.appendChild(el(doc, "span", "ws-popover-title", state.page.repo));
  const subtitleText = state.loading
    ? "Scanning..."
    : state.matches.length === 1
      ? "1 local clone"
      : \`\${state.matches.length} local clones\`;
  header.appendChild(el(doc, "span", "ws-popover-subtitle", subtitleText));
  popover.appendChild(header);

  // Section 1: Local clones & worktrees
  const matchesSection = el(doc, "div", "ws-section");
  matchesSection.dataset.wsSection = "matches";
  matchesSection.appendChild(el(doc, "div", "ws-section-label", "Local Clones & Worktrees"));

  if (state.loading && state.matches.length === 0) {
    matchesSection.appendChild(el(doc, "div", "ws-empty", "Scanning local Git repositories..."));
  } else if (state.matches.length === 0) {
    matchesSection.appendChild(
      el(doc, "div", "ws-empty", "No local clones found. Link an existing folder or clone below."),
    );
  } else {
    const list = el(doc, "div", "ws-match-list");
    for (const match of state.matches) {
      const isPrBranchMatch = Boolean(headBranch && match.branch === headBranch);
      const isPrimary = primaryMatch?.path === match.path;
      list.appendChild(buildMatchRow(doc, match, isPrBranchMatch, isPrimary));
    }
    matchesSection.appendChild(list);
  }
  popover.appendChild(matchesSection);

  // Section 2: Local Apps (Git Tree Compare + config-driven extra apps)
  const gtcApp = getGitTreeCompareApp(state.apps);
  const extraApps = getExtraApps(state.apps, state.page.kind);
  const showGtcInPopover = Boolean(
    gtcApp &&
      (state.page.kind === "repo" ? Boolean(gtcApp.repoTarget) : Boolean(gtcApp.prTarget)),
  );

  if (showGtcInPopover || extraApps.length > 0) {
    const appsSection = el(doc, "div", "ws-section");
    appsSection.dataset.wsSection = "apps";
    appsSection.appendChild(el(doc, "div", "ws-section-label", "Open In App"));

    const appList = el(doc, "div", "ws-action-list");

    if (showGtcInPopover && gtcApp) {
      const gtcBtn = el(doc, "button", "ws-action-btn");
      gtcBtn.type = "button";
      gtcBtn.dataset.wsAction = state.page.kind === "pr" ? "open-pr-diff" : "open-app";
      gtcBtn.dataset.wsAppId = gtcApp.id;
      const needsLocalPath = state.page.kind === "repo";
      gtcBtn.disabled = needsLocalPath && !activeMatch;
      gtcBtn.appendChild(el(doc, "span", undefined, \`Open in \${gtcApp.name}\`));
      gtcBtn.appendChild(
        el(
          doc,
          "span",
          "ws-action-meta",
          state.page.kind === "pr"
            ? \`PR #\${state.page.pr}\`
            : activeMatch
              ? activeMatch.name
              : "No local clone",
        ),
      );
      appList.appendChild(gtcBtn);
    }

    for (const app of extraApps) {
      const appBtn = el(doc, "button", "ws-action-btn");
      appBtn.type = "button";
      appBtn.dataset.wsAction = "open-app";
      appBtn.dataset.wsAppId = app.id;
      const usesPrTarget = state.page.kind === "pr" && Boolean(app.prTarget);
      appBtn.disabled = !usesPrTarget && !activeMatch;
      appBtn.appendChild(el(doc, "span", undefined, \`Open in \${app.name}\`));
      appBtn.appendChild(
        el(
          doc,
          "span",
          "ws-action-meta",
          usesPrTarget ? \`PR #\${state.page.pr}\` : activeMatch ? activeMatch.name : "No local clone",
        ),
      );
      appList.appendChild(appBtn);
    }

    appsSection.appendChild(appList);
    popover.appendChild(appsSection);
  }

  // Section 3: Repo Management Actions
  const repoActionsSection = el(doc, "div", "ws-section");
  repoActionsSection.dataset.wsSection = "repo-actions";
  repoActionsSection.appendChild(el(doc, "div", "ws-section-label", "Manage Local Repo"));

  const actionList = el(doc, "div", "ws-action-list");

  const linkBtn = el(doc, "button", "ws-action-btn");
  linkBtn.type = "button";
  linkBtn.dataset.wsAction = "pick-folder";
  linkBtn.disabled = state.busyAction === "pick-folder";
  linkBtn.appendChild(
    el(
      doc,
      "span",
      undefined,
      state.busyAction === "pick-folder" ? "Choosing folder…" : "Link existing folder…",
    ),
  );
  linkBtn.appendChild(el(doc, "span", "ws-action-meta", "Finder"));
  actionList.appendChild(linkBtn);

  const cloneBtn = el(doc, "button", "ws-action-btn");
  cloneBtn.type = "button";
  cloneBtn.dataset.wsAction = "clone-repo";
  cloneBtn.disabled = state.busyAction === "clone-repo";
  cloneBtn.appendChild(
    el(
      doc,
      "span",
      undefined,
      state.busyAction === "clone-repo" ? "Cloning…" : "Clone to Mac…",
    ),
  );
  cloneBtn.appendChild(el(doc, "span", "ws-action-meta", "git clone"));
  actionList.appendChild(cloneBtn);

  repoActionsSection.appendChild(actionList);

  if (state.cloneProgress) {
    repoActionsSection.appendChild(buildCloneProgress(doc, state.cloneProgress));
  }

  popover.appendChild(repoActionsSection);

  if (state.status) {
    const statusBar = el(doc, "div", "ws-status", state.status.text);
    statusBar.dataset.wsRole = "status";
    statusBar.dataset.wsStatusKind = state.status.kind;
    popover.appendChild(statusBar);
  }

  return popover;
}

export function renderLauncher(
  root: HTMLElement,
  state: LauncherState,
  callbacks: LauncherCallbacks,
): void {
  ensureDelegatedClickHandler(root, callbacks);

  const doc = root.ownerDocument ?? document;
  const headBranch = state.page.kind === "pr" ? state.page.headBranch : null;
  const primaryMatch = resolvePrimaryMatch(state.matches, state.pinnedPath, headBranch);
  const zedName = getZedName(state.apps);
  const gtcApp = getGitTreeCompareApp(state.apps);

  const wrapper = el(doc, "div", "ws-controls");
  wrapper.dataset.wsPageKind = state.page.kind;
  wrapper.dataset.wsRepo = state.page.repo;
  wrapper.dataset.wsLoaded = state.loading ? "false" : "true";
  if (state.page.kind === "pr") {
    wrapper.dataset.wsPr = String(state.page.pr);
    if (state.page.headBranch) {
      wrapper.dataset.wsHeadBranch = state.page.headBranch;
    }
  }

  // Split button for Zed
  const splitGroup = el(doc, "div", "ws-split-group");

  const primaryBtn = el(doc, "button", "ws-btn ws-btn-primary");
  primaryBtn.type = "button";
  primaryBtn.dataset.wsAction = "primary-open";
  primaryBtn.appendChild(el(doc, "span", undefined, \`Open in \${zedName}\`));

  if (primaryMatch) {
    const branchNote = primaryMatch.branch ? \` (\${primaryMatch.branch})\` : "";
    primaryBtn.title = \`Open \${primaryMatch.name}\${branchNote} in \${zedName}\`;
  } else if (state.matches.length > 1) {
    primaryBtn.title = \`Choose among \${state.matches.length} local clones & worktrees\`;
    primaryBtn.appendChild(el(doc, "span", "ws-count-pill", String(state.matches.length)));
  } else {
    primaryBtn.title = \`Link or clone \${state.page.repo}\`;
  }

  const chevronBtn = el(doc, "button", "ws-btn ws-btn-chevron", "▾");
  chevronBtn.type = "button";
  chevronBtn.dataset.wsAction = "toggle-popover";
  chevronBtn.setAttribute("aria-haspopup", "menu");
  chevronBtn.setAttribute("aria-expanded", state.popoverOpen ? "true" : "false");
  chevronBtn.setAttribute("aria-label", "Toggle local launcher options");

  splitGroup.appendChild(primaryBtn);
  splitGroup.appendChild(chevronBtn);
  wrapper.appendChild(splitGroup);

  // Direct PR diff button on Pull Request pages
  if (state.page.kind === "pr" && (!gtcApp || gtcApp.prTarget)) {
    const prDiffName = gtcApp?.name ?? "Git Tree Compare";
    const prDiffBtn = el(doc, "button", "ws-btn ws-btn-secondary", \`Open in \${prDiffName}\`);
    prDiffBtn.type = "button";
    prDiffBtn.dataset.wsAction = "open-pr-diff";
    prDiffBtn.dataset.wsAppId = "git-tree-compare";
    prDiffBtn.title = \`Open PR #\${state.page.pr} in \${prDiffName}\`;
    wrapper.appendChild(prDiffBtn);
  }

  if (state.popoverOpen) {
    wrapper.appendChild(buildPopover(doc, state));
  }

  root.replaceChildren(wrapper);
}
`;

const INDEX_TS = `import {
  bridge,
  createBridge,
  installGlobalErrorHandlers,
  type MountedShadow,
  mountShadow,
  onNavigate,
} from "@websmith/bridge";
import {
  type AppDefinition,
  type AppsListResult,
  type CloneProgressEvent,
  extractPrHeadBranch,
  findMountPlacement,
  parseGitHubPage,
  type RepoFindResult,
  type ReposCloneResult,
  type ReposPickFolderResult,
  resolveActiveMatch,
  resolvePrimaryMatch,
} from "./github-page";
import { LAUNCHER_STYLES } from "./styles";
import {
  type ActiveGitHubPage,
  type LauncherCallbacks,
  type LauncherState,
  renderLauncher,
} from "./ui";

const SHADOW_ID = "github-launcher:controls";
const CLEANUP_GLOBAL_KEY = "__WEBSMITH_GITHUB_LAUNCHER_CLEANUP__";

function isCloneProgressEvent(value: unknown): value is CloneProgressEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === "clone.progress" &&
    typeof candidate.cloneId === "string" &&
    typeof candidate.repo === "string" &&
    typeof candidate.stage === "string" &&
    typeof candidate.message === "string"
  );
}

function createCloneId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return \`clone-\${Date.now()}-\${rand}\`;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function initGithubLauncher(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  const globalObj = globalThis as Record<string, unknown>;
  if (typeof globalObj[CLEANUP_GLOBAL_KEY] === "function") {
    (globalObj[CLEANUP_GLOBAL_KEY] as () => void)();
  }

  document.documentElement.dataset.websmithGithubLauncher = "ready";

  const launcherBridge =
    bridge.scriptId === "unknown" ? createBridge({ scriptId: "github-launcher" }) : bridge;
  const detachErrorHandlers = installGlobalErrorHandlers(launcherBridge);

  let disposed = false;
  let syncSeq = 0;
  let mounted: MountedShadow | null = null;
  let currentTarget: Element | null = null;
  let currentUrl: string | null = null;
  let currentPageKey: string | null = null;
  let inflightLoad: Promise<void> | null = null;
  let state: LauncherState | null = null;
  let mutationScheduled = false;

  const unmountUi = (): void => {
    if (mounted) {
      mounted.unmount();
      mounted = null;
    }
    currentTarget = null;
  };

  const renderCurrent = (): void => {
    if (disposed || !state) {
      return;
    }

    const placement = findMountPlacement(state.page, document);
    if (!placement) {
      return;
    }

    if (mounted && (!mounted.host.isConnected || currentTarget !== placement.target)) {
      mounted.unmount();
      mounted = null;
    }

    if (!mounted) {
      mounted = mountShadow({
        id: SHADOW_ID,
        target: placement.target,
        position: placement.position,
        styles: LAUNCHER_STYLES,
      });
      currentTarget = placement.target;
    }

    renderLauncher(mounted.root, state, callbacks);
  };

  const updateState = (patch: Partial<LauncherState>): void => {
    if (!state || disposed) {
      return;
    }
    state = { ...state, ...patch };
    renderCurrent();
  };

  const fetchRepoAndApps = async (
    page: ActiveGitHubPage,
    token: number,
    refresh: boolean,
  ): Promise<void> => {
    const load = (async () => {
      try {
        const [repoRes, appsRes] = await Promise.all([
          launcherBridge.call<RepoFindResult>("repos.find", {
            repo: page.repo,
            ...(refresh ? { refresh: true } : {}),
          }),
          launcherBridge.call<AppsListResult>("apps.list", {}),
        ]);

        if (disposed || token !== syncSeq || !state || state.page.repo !== page.repo) {
          return;
        }

        const latestHeadBranch =
          state.page.kind === "pr"
            ? extractPrHeadBranch(document) ?? state.page.headBranch
            : null;
        const nextPage: ActiveGitHubPage =
          state.page.kind === "pr"
            ? { ...state.page, headBranch: latestHeadBranch }
            : state.page;

        updateState({
          page: nextPage,
          loading: false,
          matches: repoRes.matches,
          pinnedPath: repoRes.pinnedPath,
          apps: appsRes.apps,
        });
      } catch (error) {
        if (disposed || token !== syncSeq || !state) {
          return;
        }
        launcherBridge.log("error", \`Failed to load launcher state: \${getErrorMessage(error)}\`, {
          repo: page.repo,
        });
        updateState({
          loading: false,
          status: { kind: "error", text: getErrorMessage(error) },
        });
      }
    })();

    inflightLoad = load;
    await load;
    if (inflightLoad === load) {
      inflightLoad = null;
    }
  };

  const openPathInApp = async (appId: string, repoPath: string, repo: string): Promise<void> => {
    try {
      await launcherBridge.call("apps.open", {
        appId,
        target: { kind: "repo", path: repoPath, repo },
      });
      if (!disposed && state) {
        updateState({ status: null });
      }
    } catch (error) {
      launcherBridge.log("error", \`Failed to open \${appId}: \${getErrorMessage(error)}\`, {
        appId,
        repo,
      });
      if (!disposed && state) {
        updateState({
          popoverOpen: true,
          status: { kind: "error", text: getErrorMessage(error) },
        });
      }
    }
  };

  const openPrInApp = async (appId: string, page: Extract<ActiveGitHubPage, { kind: "pr" }>): Promise<void> => {
    const activeMatch = state
      ? resolveActiveMatch(state.matches, state.pinnedPath, page.headBranch)
      : null;
    try {
      await launcherBridge.call("apps.open", {
        appId,
        target: {
          kind: "pr",
          repo: page.repo,
          pr: page.pr,
          ...(activeMatch && activeMatch.exists !== false ? { path: activeMatch.path } : {}),
          ...(page.headBranch ? { branch: page.headBranch } : {}),
        },
      });
      if (!disposed && state) {
        updateState({ status: null });
      }
    } catch (error) {
      launcherBridge.log("error", \`Failed to open PR in \${appId}: \${getErrorMessage(error)}\`, {
        appId,
        repo: page.repo,
        pr: page.pr,
      });
      if (!disposed && state) {
        updateState({
          popoverOpen: true,
          status: { kind: "error", text: getErrorMessage(error) },
        });
      }
    }
  };

  const callbacks: LauncherCallbacks = {
    onPrimaryOpen() {
      void (async () => {
        if (inflightLoad) {
          await inflightLoad;
        }
        if (disposed || !state) {
          return;
        }
        const headBranch =
          state.page.kind === "pr"
            ? extractPrHeadBranch(document) ?? state.page.headBranch
            : null;
        const primary = resolvePrimaryMatch(state.matches, state.pinnedPath, headBranch);
        if (primary) {
          updateState({ popoverOpen: false, status: null });
          await openPathInApp("zed", primary.path, state.page.repo);
          return;
        }
        updateState({ popoverOpen: !state.popoverOpen, status: null });
      })();
    },

    onTogglePopover() {
      if (!state) {
        return;
      }
      updateState({ popoverOpen: !state.popoverOpen });
    },

    onOpenPrDiff() {
      void (async () => {
        if (inflightLoad) {
          await inflightLoad;
        }
        if (disposed || !state || state.page.kind !== "pr") {
          return;
        }
        await openPrInApp("git-tree-compare", state.page);
      })();
    },

    onOpenMatch(matchPath: string) {
      if (!state) {
        return;
      }
      const repo = state.page.repo;
      updateState({ popoverOpen: false, status: null });
      void openPathInApp("zed", matchPath, repo);
    },

    onPinMatch(matchPath: string, currentlyPinned: boolean) {
      void (async () => {
        if (!state) {
          return;
        }
        const repo = state.page.repo;
        const token = syncSeq;
        const nextPinnedPath = currentlyPinned ? null : matchPath;
        try {
          await launcherBridge.call("repos.pin", {
            repo,
            path: nextPinnedPath,
          });
          if (disposed || token !== syncSeq || !state) {
            return;
          }
          const updatedMatches = state.matches.map((m) => ({
            ...m,
            isPinned: nextPinnedPath !== null && m.path === nextPinnedPath,
          }));
          updateState({
            pinnedPath: nextPinnedPath,
            matches: updatedMatches,
            status: null,
          });
          await fetchRepoAndApps(state.page, token, false);
        } catch (error) {
          if (!disposed && token === syncSeq && state) {
            updateState({ status: { kind: "error", text: getErrorMessage(error) } });
          }
        }
      })();
    },

    onOpenApp(appId: string) {
      void (async () => {
        if (inflightLoad) {
          await inflightLoad;
        }
        if (disposed || !state) {
          return;
        }
        const app: AppDefinition | undefined = state.apps.find((entry) => entry.id === appId);
        if (state.page.kind === "pr" && app?.prTarget) {
          updateState({ popoverOpen: false, status: null });
          await openPrInApp(appId, state.page);
          return;
        }
        const headBranch =
          state.page.kind === "pr"
            ? extractPrHeadBranch(document) ?? state.page.headBranch
            : null;
        const activeMatch = resolveActiveMatch(state.matches, state.pinnedPath, headBranch);
        if (!activeMatch) {
          updateState({
            popoverOpen: true,
            status: { kind: "error", text: "Link or clone this repository first." },
          });
          return;
        }
        updateState({ popoverOpen: false, status: null });
        await openPathInApp(appId, activeMatch.path, state.page.repo);
      })();
    },

    onPickFolder() {
      void (async () => {
        if (!state) {
          return;
        }
        const page = state.page;
        const token = syncSeq;
        updateState({ busyAction: "pick-folder", status: null });
        try {
          const result = await launcherBridge.call<ReposPickFolderResult>("repos.pickFolder", {
            repo: page.repo,
          });
          if (disposed || token !== syncSeq || !state) {
            return;
          }
          if (result.cancelled) {
            updateState({ busyAction: null });
            return;
          }
          updateState({
            busyAction: null,
            status: {
              kind: "success",
              text: \`Linked \${result.path ?? "folder"}\`,
            },
          });
          await fetchRepoAndApps(page, token, true);
        } catch (error) {
          if (!disposed && token === syncSeq && state) {
            updateState({
              busyAction: null,
              status: { kind: "error", text: getErrorMessage(error) },
            });
          }
        }
      })();
    },

    onCloneRepo() {
      void (async () => {
        if (!state) {
          return;
        }
        const page = state.page;
        const token = syncSeq;
        const cloneId = createCloneId();
        const shouldOpenZed =
          state.apps.length === 0 || state.apps.some((app) => app.id === "zed");

        updateState({
          busyAction: "clone-repo",
          status: null,
          cloneProgress: {
            cloneId,
            stage: "starting",
            percent: 0,
            message: \`Starting clone for \${page.repo}...\`,
          },
        });

        try {
          const result = await launcherBridge.call<ReposCloneResult>("repos.clone", {
            repo: page.repo,
            cloneId,
            ...(shouldOpenZed ? { openAppId: "zed" } : {}),
          });
          if (disposed || token !== syncSeq || !state) {
            return;
          }
          updateState({
            busyAction: null,
            cloneProgress: {
              cloneId,
              stage: "done",
              percent: 100,
              message: \`Cloned \${result.repo} to \${result.path}\`,
              path: result.path,
            },
            status: {
              kind: "success",
              text: \`Cloned to \${result.path}\`,
            },
          });
          await fetchRepoAndApps(page, token, true);
        } catch (error) {
          if (!disposed && token === syncSeq && state) {
            const message = getErrorMessage(error);
            updateState({
              busyAction: null,
              cloneProgress: {
                cloneId,
                stage: "error",
                message,
                error: message,
              },
              status: { kind: "error", text: message },
            });
          }
        }
      })();
    },
  };

  const syncPage = (): void => {
    if (disposed) {
      return;
    }

    currentUrl = window.location.href;

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(currentUrl);
    } catch {
      unmountUi();
      state = null;
      currentPageKey = null;
      return;
    }

    const page = parseGitHubPage(parsedUrl, document);
    if (page.kind === "none") {
      syncSeq += 1;
      currentPageKey = null;
      state = null;
      unmountUi();
      return;
    }

    const pageKey =
      page.kind === "pr" ? \`pr:\${page.repo.toLowerCase()}#\${page.pr}\` : \`repo:\${page.repo.toLowerCase()}\`;

    if (currentPageKey === pageKey && state) {
      if (
        page.kind === "pr" &&
        state.page.kind === "pr" &&
        page.headBranch &&
        page.headBranch !== state.page.headBranch
      ) {
        state = { ...state, page: { ...state.page, headBranch: page.headBranch } };
      }
      renderCurrent();
      return;
    }

    syncSeq += 1;
    const token = syncSeq;
    currentPageKey = pageKey;
    const preserveApps = state?.apps ?? [];

    state = {
      page,
      loading: true,
      popoverOpen: false,
      matches: [],
      pinnedPath: null,
      apps: preserveApps,
      busyAction: null,
      cloneProgress: null,
      status: null,
    };

    renderCurrent();
    void fetchRepoAndApps(page, token, false);
  };

  const detachNavigate = onNavigate(() => {
    syncPage();
  });

  const detachCloneEvents = launcherBridge.onEvent("clone.progress", (rawEvent) => {
    if (disposed || !state || !isCloneProgressEvent(rawEvent)) {
      return;
    }
    const activeCloneId = state.cloneProgress?.cloneId;
    if (activeCloneId && rawEvent.cloneId !== activeCloneId) {
      return;
    }
    if (!activeCloneId && rawEvent.repo.toLowerCase() !== state.page.repo.toLowerCase()) {
      return;
    }
    updateState({
      cloneProgress: {
        cloneId: rawEvent.cloneId,
        stage: rawEvent.stage,
        percent: rawEvent.percent ?? state.cloneProgress?.percent,
        message: rawEvent.message,
        path: rawEvent.path ?? state.cloneProgress?.path,
        error: rawEvent.error,
      },
    });
  });

  const handleOutsideClick = (event: MouseEvent): void => {
    if (!state?.popoverOpen || !mounted) {
      return;
    }
    const pathNodes = typeof event.composedPath === "function" ? event.composedPath() : [];
    if (pathNodes.includes(mounted.host)) {
      return;
    }
    updateState({ popoverOpen: false });
  };

  const handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && state?.popoverOpen) {
      updateState({ popoverOpen: false });
    }
  };

  document.addEventListener("click", handleOutsideClick);
  document.addEventListener("keydown", handleKeyDown);

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    observer = new MutationObserver(() => {
      if (disposed || mutationScheduled) {
        return;
      }
      mutationScheduled = true;
      queueMicrotask(() => {
        mutationScheduled = false;
        if (disposed) {
          return;
        }
        if (window.location.href !== currentUrl) {
          syncPage();
          return;
        }
        if (!state) {
          const maybePage = parseGitHubPage(new URL(window.location.href), document);
          if (maybePage.kind !== "none") {
            syncPage();
          }
          return;
        }

        const placement = findMountPlacement(state.page, document);
        const hostDetached = !mounted || !mounted.host.isConnected;
        const targetChanged = Boolean(placement && placement.target !== currentTarget);

        let branchUpdated = false;
        if (state.page.kind === "pr") {
          const latestBranch = extractPrHeadBranch(document);
          if (latestBranch && latestBranch !== state.page.headBranch) {
            state = { ...state, page: { ...state.page, headBranch: latestBranch } };
            branchUpdated = true;
          }
        }

        if (hostDetached || targetChanged || branchUpdated) {
          renderCurrent();
        }
      });
    });

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  }

  syncPage();

  const cleanup = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    detachNavigate();
    detachCloneEvents();
    detachErrorHandlers();
    document.removeEventListener("click", handleOutsideClick);
    document.removeEventListener("keydown", handleKeyDown);
    observer?.disconnect();
    observer = null;
    unmountUi();
    if (globalObj[CLEANUP_GLOBAL_KEY] === cleanup) {
      delete globalObj[CLEANUP_GLOBAL_KEY];
    }
  };

  globalObj[CLEANUP_GLOBAL_KEY] = cleanup;
  return cleanup;
}

initGithubLauncher();
`;

export const STARTER_GITHUB_LAUNCHER_FILES: readonly TemplateFile[] = [
  { path: "github-page.ts", content: GITHUB_PAGE_TS },
  { path: "styles.ts", content: STYLES_TS },
  { path: "ui.ts", content: UI_TS },
  { path: "index.ts", content: INDEX_TS },
];
