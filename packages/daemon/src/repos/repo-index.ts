import { execFile } from "node:child_process";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { type CloneProtocol, expandHome, type LocalConfig } from "@websmith/core";
import { normalizeGitHubRemoteUrl, normalizeRepoSlug } from "./remote-url.js";

const execFileAsync = promisify(execFile);

const DEFAULT_SCAN_DEPTH = 3;
const GIT_TIMEOUT_MS = 10_000;
const SKIPPED_DIR_NAMES = new Set(["node_modules"]);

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
    readonly protocol: CloneProtocol;
    readonly baseDir: string;
  };
}

export interface RepoFindOptions {
  readonly refresh?: boolean;
}

interface ParsedRemote {
  readonly name: string;
  readonly url: string;
  readonly repo: string;
}

interface ParsedWorktree {
  readonly path: string;
  readonly headCommit: string | null;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly prunable: boolean;
  readonly isMainWorktree: boolean;
}

interface DiscoveredWorktreeEntry {
  readonly repo: string;
  readonly path: string;
  readonly name: string;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly headCommit: string | null;
  readonly isMainWorktree: boolean;
  readonly remoteName: string | null;
  readonly remoteUrl: string | null;
}

interface IndexCache {
  readonly key: string;
  readonly scannedAt: number;
  readonly byRepo: Map<string, DiscoveredWorktreeEntry[]>;
}

export async function canonicalizeExistingPath(inputPath: string): Promise<string> {
  const resolved = path.resolve(expandHome(inputPath));
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

export async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function runGit(args: readonly string[], cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      shell: false,
      timeout: GIT_TIMEOUT_MS,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    return stdout;
  } catch {
    return null;
  }
}

function parseGitRemotes(stdout: string): ParsedRemote[] {
  const byRepo = new Map<string, ParsedRemote & { readonly kind: string }>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const match = /^(\S+)\s+(\S+)(?:\s+\((fetch|push)\))?$/.exec(line);
    if (!match?.[1] || !match[2]) {
      continue;
    }
    const name = match[1];
    const url = match[2];
    const kind = match[3] ?? "fetch";
    const repo = normalizeGitHubRemoteUrl(url);
    if (!repo) {
      continue;
    }

    const existing = byRepo.get(repo);
    if (!existing) {
      byRepo.set(repo, { name, url, repo, kind });
      continue;
    }

    // Prefer `origin` over other remotes, and `(fetch)` over `(push)`.
    const candidateIsOrigin = name === "origin";
    const existingIsOrigin = existing.name === "origin";
    if (
      (candidateIsOrigin && !existingIsOrigin) ||
      (candidateIsOrigin === existingIsOrigin && kind === "fetch" && existing.kind !== "fetch")
    ) {
      byRepo.set(repo, { name, url, repo, kind });
    }
  }

  return [...byRepo.values()].map(({ name, url, repo }) => ({ name, url, repo }));
}

function parseFirstRemote(stdout: string): { name: string; url: string } | null {
  let fallback: { name: string; url: string } | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^(\S+)\s+(\S+)(?:\s+\((fetch|push)\))?$/.exec(line);
    if (!match?.[1] || !match[2]) {
      continue;
    }
    const candidate = { name: match[1], url: match[2] };
    if (candidate.name === "origin" && (match[3] ?? "fetch") === "fetch") {
      return candidate;
    }
    if (!fallback) {
      fallback = candidate;
    }
  }
  return fallback;
}

function parseWorktreePorcelain(stdout: string): ParsedWorktree[] {
  const stanzas = stdout
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);

  const worktrees: ParsedWorktree[] = [];

  for (const [index, block] of stanzas.entries()) {
    let wtPath: string | null = null;
    let headCommit: string | null = null;
    let branch: string | null = null;
    let detached = false;
    let bare = false;
    let prunable = false;

    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("worktree ")) {
        wtPath = line.slice("worktree ".length);
      } else if (line.startsWith("HEAD ")) {
        headCommit = line.slice("HEAD ".length);
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length);
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "detached") {
        detached = true;
      } else if (line === "bare") {
        bare = true;
      } else if (line.startsWith("prunable")) {
        prunable = true;
      }
    }

    if (wtPath && !bare) {
      worktrees.push({
        path: wtPath,
        headCommit,
        branch: detached ? null : branch,
        detached,
        bare,
        prunable,
        isMainWorktree: index === 0,
      });
    }
  }

  return worktrees;
}

async function discoverGitRepoDirs(
  scanRoots: readonly string[],
  scanDepth: number,
): Promise<string[]> {
  const repoDirs: string[] = [];
  const visitedDirs = new Set<string>();
  const maxDepth = Math.max(0, scanDepth);

  async function walk(currentDir: string, depth: number): Promise<void> {
    const canonicalDir = await canonicalizeExistingPath(currentDir);
    if (visitedDirs.has(canonicalDir)) {
      return;
    }
    visitedDirs.add(canonicalDir);

    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(canonicalDir, { withFileTypes: true });
    } catch {
      return;
    }

    const hasGitMarker = entries.some((entry) => entry.name === ".git");
    if (hasGitMarker) {
      repoDirs.push(canonicalDir);
      return;
    }

    if (depth >= maxDepth) {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name.startsWith(".") || SKIPPED_DIR_NAMES.has(entry.name)) {
        continue;
      }
      await walk(path.join(canonicalDir, entry.name), depth + 1);
    }
  }

  for (const rawRoot of scanRoots) {
    const expanded = path.resolve(expandHome(rawRoot));
    if (await isExistingDirectory(expanded)) {
      await walk(expanded, 0);
    }
  }

  return repoDirs;
}

async function inspectManualFolder(repo: string, rawPath: string): Promise<RepoMatch> {
  const canonicalPath = await canonicalizeExistingPath(rawPath);
  const exists = await isExistingDirectory(canonicalPath);
  const name = path.basename(canonicalPath);

  if (!exists) {
    return {
      repo,
      path: canonicalPath,
      name,
      branch: null,
      detached: false,
      headCommit: null,
      isMainWorktree: false,
      remoteName: null,
      remoteUrl: null,
      source: "manual",
      isPinned: false,
      exists: false,
    };
  }

  let branch: string | null = null;
  let detached = false;
  let headCommit: string | null = null;
  let isMainWorktree = false;
  let remoteName: string | null = null;
  let remoteUrl: string | null = null;

  const topLevelRaw = await runGit(["rev-parse", "--show-toplevel"], canonicalPath);
  if (topLevelRaw) {
    const topLevelCanonical = await canonicalizeExistingPath(topLevelRaw.trim());
    if (topLevelCanonical === canonicalPath) {
      const [worktreeOut, remotesOut] = await Promise.all([
        runGit(["worktree", "list", "--porcelain"], canonicalPath),
        runGit(["remote", "-v"], canonicalPath),
      ]);

      if (worktreeOut) {
        const worktrees = parseWorktreePorcelain(worktreeOut);
        for (const wt of worktrees) {
          const canonicalWt = await canonicalizeExistingPath(wt.path);
          if (canonicalWt === canonicalPath) {
            branch = wt.branch;
            detached = wt.detached;
            headCommit = wt.headCommit;
            isMainWorktree = wt.isMainWorktree;
            break;
          }
        }
      }

      if (remotesOut) {
        const matched = parseGitRemotes(remotesOut).find((r) => r.repo === repo);
        if (matched) {
          remoteName = matched.name;
          remoteUrl = matched.url;
        } else {
          const first = parseFirstRemote(remotesOut);
          if (first) {
            remoteName = first.name;
            remoteUrl = first.url;
          }
        }
      }
    }
  }

  return {
    repo,
    path: canonicalPath,
    name,
    branch,
    detached,
    headCommit,
    isMainWorktree,
    remoteName,
    remoteUrl,
    source: "manual",
    isPinned: false,
    exists: true,
  };
}

function getManualPathsForRepo(localConfig: LocalConfig, normalizedRepo: string): string[] {
  const results: string[] = [];
  for (const [key, paths] of Object.entries(localConfig.manualLinks)) {
    if (key.toLowerCase() === normalizedRepo) {
      results.push(...paths);
    }
  }
  return results;
}

async function getPinnedPathForRepo(
  localConfig: LocalConfig,
  normalizedRepo: string,
): Promise<string | null> {
  for (const [key, pinned] of Object.entries(localConfig.pinnedDefaults)) {
    if (key.toLowerCase() === normalizedRepo) {
      return canonicalizeExistingPath(pinned);
    }
  }
  return null;
}

function sortMatches(matches: RepoMatch[]): RepoMatch[] {
  return [...matches].sort((a, b) => {
    if (a.isPinned !== b.isPinned) {
      return a.isPinned ? -1 : 1;
    }
    if (a.isMainWorktree !== b.isMainWorktree) {
      return a.isMainWorktree ? -1 : 1;
    }
    if (a.source !== b.source) {
      return a.source === "discovered" ? -1 : 1;
    }
    return a.path.localeCompare(b.path);
  });
}

function buildCacheKey(localConfig: LocalConfig): string {
  return JSON.stringify({
    scanRoots: localConfig.scanRoots.map((root) => path.resolve(expandHome(root))),
    scanDepth: localConfig.scanDepth ?? DEFAULT_SCAN_DEPTH,
  });
}

export class RepoIndex {
  private cache: IndexCache | null = null;
  private inflightScan: { key: string; promise: Promise<IndexCache> } | null = null;
  private readonly clonedRepoHints = new Map<string, string>();

  recordClonedRepoHint(repo: string, canonicalPath: string): void {
    this.clonedRepoHints.set(canonicalPath, normalizeRepoSlug(repo));
  }

  invalidate(): void {
    this.cache = null;
  }

  async refresh(localConfig: LocalConfig): Promise<void> {
    this.cache = null;
    await this.ensureScanned(localConfig, true);
  }

  async find(
    rawRepo: string,
    localConfig: LocalConfig,
    options: RepoFindOptions = {},
  ): Promise<RepoFindResult> {
    const repo = normalizeRepoSlug(rawRepo);
    const scanned = await this.ensureScanned(localConfig, Boolean(options.refresh));
    const pinnedPath = await getPinnedPathForRepo(localConfig, repo);

    const byPath = new Map<string, RepoMatch>();

    const discovered = scanned.byRepo.get(repo) ?? [];
    for (const entry of discovered) {
      byPath.set(entry.path, {
        ...entry,
        source: "discovered",
        isPinned: pinnedPath !== null && entry.path === pinnedPath,
        exists: true,
      });
    }

    const manualPaths = getManualPathsForRepo(localConfig, repo);
    for (const rawManualPath of manualPaths) {
      const canonicalManual = await canonicalizeExistingPath(rawManualPath);
      if (byPath.has(canonicalManual)) {
        continue;
      }
      const manualMatch = await inspectManualFolder(repo, canonicalManual);
      byPath.set(canonicalManual, {
        ...manualMatch,
        isPinned: pinnedPath !== null && canonicalManual === pinnedPath,
      });
    }

    return {
      repo,
      matches: sortMatches([...byPath.values()]),
      pinnedPath,
      cloneDefaults: {
        protocol: localConfig.cloneDefaults.protocol,
        baseDir: localConfig.cloneDefaults.baseDir,
      },
    };
  }

  private async ensureScanned(
    localConfig: LocalConfig,
    forceRefresh: boolean,
  ): Promise<IndexCache> {
    const key = buildCacheKey(localConfig);
    if (!forceRefresh && this.cache && this.cache.key === key) {
      return this.cache;
    }

    if (!forceRefresh && this.inflightScan && this.inflightScan.key === key) {
      return this.inflightScan.promise;
    }

    const promise = this.performScan(localConfig, key);
    this.inflightScan = { key, promise };
    try {
      const result = await promise;
      this.cache = result;
      return result;
    } finally {
      if (this.inflightScan?.promise === promise) {
        this.inflightScan = null;
      }
    }
  }

  private async performScan(localConfig: LocalConfig, key: string): Promise<IndexCache> {
    const scanDepth = localConfig.scanDepth ?? DEFAULT_SCAN_DEPTH;
    const repoDirs = await discoverGitRepoDirs(localConfig.scanRoots, scanDepth);
    const byRepo = new Map<string, Map<string, DiscoveredWorktreeEntry>>();
    const processedWorktreePaths = new Set<string>();

    for (const repoDir of repoDirs) {
      if (processedWorktreePaths.has(repoDir)) {
        continue;
      }

      const [remotesOut, worktreesOut] = await Promise.all([
        runGit(["remote", "-v"], repoDir),
        runGit(["worktree", "list", "--porcelain"], repoDir),
      ]);

      const parsedRemotes = remotesOut ? parseGitRemotes(remotesOut) : [];
      const fallbackRemote = remotesOut ? parseFirstRemote(remotesOut) : null;
      const parsedWorktrees = worktreesOut ? parseWorktreePorcelain(worktreesOut) : [];

      // Collect canonical worktrees that still exist on disk
      const activeWorktrees: Array<ParsedWorktree & { canonicalPath: string }> = [];
      for (const wt of parsedWorktrees) {
        if (wt.prunable) {
          continue;
        }
        const canonicalWt = await canonicalizeExistingPath(wt.path);
        if (!(await isExistingDirectory(canonicalWt))) {
          continue;
        }
        processedWorktreePaths.add(canonicalWt);
        activeWorktrees.push({ ...wt, canonicalPath: canonicalWt });
      }

      // Associate with GitHub remotes discovered via `git remote -v`
      const remoteTargets: Array<{ repo: string; name: string | null; url: string | null }> =
        parsedRemotes.map((r) => ({ repo: r.repo, name: r.name, url: r.url }));

      // Also check clonedRepoHints (used when repos.clone used a local resolveCloneUrl in tests)
      for (const wt of activeWorktrees) {
        const hintedRepo = this.clonedRepoHints.get(wt.canonicalPath);
        if (hintedRepo && !remoteTargets.some((t) => t.repo === hintedRepo)) {
          remoteTargets.push({
            repo: hintedRepo,
            name: fallbackRemote?.name ?? null,
            url: fallbackRemote?.url ?? null,
          });
        }
      }

      if (remoteTargets.length === 0) {
        continue;
      }

      for (const target of remoteTargets) {
        let entriesByPath = byRepo.get(target.repo);
        if (!entriesByPath) {
          entriesByPath = new Map();
          byRepo.set(target.repo, entriesByPath);
        }

        for (const wt of activeWorktrees) {
          if (entriesByPath.has(wt.canonicalPath)) {
            continue;
          }
          entriesByPath.set(wt.canonicalPath, {
            repo: target.repo,
            path: wt.canonicalPath,
            name: path.basename(wt.canonicalPath),
            branch: wt.branch,
            detached: wt.detached,
            headCommit: wt.headCommit,
            isMainWorktree: wt.isMainWorktree,
            remoteName: target.name,
            remoteUrl: target.url,
          });
        }
      }
    }

    const flattened = new Map<string, DiscoveredWorktreeEntry[]>();
    for (const [repo, entries] of byRepo.entries()) {
      flattened.set(repo, [...entries.values()]);
    }

    return {
      key,
      scannedAt: Date.now(),
      byRepo: flattened,
    };
  }
}

export function createRepoIndex(): RepoIndex {
  return new RepoIndex();
}
