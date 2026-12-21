import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { LocalConfig } from "@websmith/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRepoIndex,
  isValidRepoSlug,
  normalizeGitHubRemoteUrl,
  normalizeRepoSlug,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

async function makeTempDir(prefix = "websmith-repo-index-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initCommitRepo(dir: string, remoteUrl?: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await runGit(["init", "-b", "main"], dir);
  await writeFile(path.join(dir, "README.md"), "# Test Repo\n", "utf8");
  await runGit(["add", "README.md"], dir);
  await runGit(["commit", "-m", "initial commit"], dir);
  if (remoteUrl) {
    await runGit(["remote", "add", "origin", remoteUrl], dir);
  }
}

function makeLocalConfig(overrides: Partial<LocalConfig> = {}): LocalConfig {
  return {
    version: 1,
    workspacePath: "/tmp/unused-workspace",
    daemonPort: 47821,
    pairingToken: "a".repeat(64),
    scanRoots: [],
    scanDepth: 3,
    cloneDefaults: {
      protocol: "ssh",
      baseDir: "~/Coding",
    },
    manualLinks: {},
    pinnedDefaults: {},
    ...overrides,
  };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("GitHub remote URL normalization and repo slug validation", () => {
  it("normalizes SSH, ssh://, HTTPS, HTTP, and git:// GitHub remotes to lowercase owner/repo", () => {
    expect(normalizeGitHubRemoteUrl("git@github.com:TinWritesCode/C3-TS.git")).toBe(
      "tinwritescode/c3-ts",
    );
    expect(normalizeGitHubRemoteUrl("git@github.com:Owner/Repo")).toBe("owner/repo");
    expect(normalizeGitHubRemoteUrl("ssh://git@github.com/Owner/Repo.git")).toBe("owner/repo");
    expect(normalizeGitHubRemoteUrl("ssh://git@github.com:22/Owner/Repo.git")).toBe("owner/repo");
    expect(normalizeGitHubRemoteUrl("https://github.com/Owner/Repo.git")).toBe("owner/repo");
    expect(normalizeGitHubRemoteUrl("https://github.com/Owner/Repo")).toBe("owner/repo");
    expect(normalizeGitHubRemoteUrl("https://github.com/Owner/Repo/")).toBe("owner/repo");
    expect(normalizeGitHubRemoteUrl("https://user@GitHub.com/Owner/Repo.js.git")).toBe(
      "owner/repo.js",
    );
    expect(normalizeGitHubRemoteUrl("git://github.com/Owner/Repo.git")).toBe("owner/repo");
  });

  it("returns null for non-GitHub remotes, local paths, and malformed URLs", () => {
    expect(normalizeGitHubRemoteUrl("git@gitlab.com:owner/repo.git")).toBeNull();
    expect(normalizeGitHubRemoteUrl("https://bitbucket.org/owner/repo.git")).toBeNull();
    expect(normalizeGitHubRemoteUrl("/tmp/local-bare.git")).toBeNull();
    expect(normalizeGitHubRemoteUrl("https://github.com/owner/repo/pull/42")).toBeNull();
    expect(normalizeGitHubRemoteUrl("https://github.com/only-owner")).toBeNull();
    expect(normalizeGitHubRemoteUrl("")).toBeNull();
  });

  it("validates and normalizes repo slugs while rejecting traversal segments", () => {
    expect(isValidRepoSlug("TinWritesCode/c3-ts")).toBe(true);
    expect(isValidRepoSlug("org_1/repo.js")).toBe(true);
    expect(normalizeRepoSlug("TinWritesCode/C3-TS")).toBe("tinwritescode/c3-ts");

    expect(isValidRepoSlug("../evil")).toBe(false);
    expect(isValidRepoSlug("owner/..")).toBe(false);
    expect(isValidRepoSlug("owner/.")).toBe(false);
    expect(isValidRepoSlug("--evil/repo")).toBe(false);
    expect(isValidRepoSlug("owner/-evil")).toBe(false);
    expect(isValidRepoSlug(".hidden/repo")).toBe(false);
    expect(isValidRepoSlug("owner/.hidden")).toBe(false);
    expect(isValidRepoSlug("owner/a..b")).toBe(false);
    expect(isValidRepoSlug("owner/repo/extra")).toBe(false);
    expect(isValidRepoSlug("owner/repo;rm -rf /")).toBe(false);
    expect(isValidRepoSlug("")).toBe(false);
  });
});

describe("Repo Index discovery, worktree inspection, caching, and Local Config merging", () => {
  it("discovers renamed clones and real linked worktrees with checked-out branches and detached HEAD", async () => {
    const root = await makeTempDir();
    const scanRoot = path.join(root, "Coding");
    const mainDir = path.join(scanRoot, "c3-nest");
    const featWorktreeDir = path.join(scanRoot, "c3-nest.feat-web-redesign");
    const detachedWorktreeDir = path.join(scanRoot, "c3-nest.detached");

    await initCommitRepo(mainDir, "git@github.com:TinWritesCode/c3-ts.git");
    await runGit(["worktree", "add", "-b", "feat/web-redesign", featWorktreeDir], mainDir);
    await runGit(["worktree", "add", "--detach", detachedWorktreeDir], mainDir);

    // Put a decoy repo inside node_modules and a hidden directory to verify exclusions
    await initCommitRepo(
      path.join(scanRoot, "node_modules", "ignored-repo"),
      "https://github.com/tinwritescode/c3-ts.git",
    );
    await initCommitRepo(
      path.join(scanRoot, ".hidden-dir", "ignored-hidden"),
      "https://github.com/tinwritescode/c3-ts.git",
    );

    const index = createRepoIndex();
    const config = makeLocalConfig({ scanRoots: [scanRoot], scanDepth: 3 });

    const result = await index.find("TinWritesCode/C3-TS", config);
    const canonicalMain = await realpath(mainDir);
    const canonicalFeat = await realpath(featWorktreeDir);
    const canonicalDetached = await realpath(detachedWorktreeDir);

    expect(result.repo).toBe("tinwritescode/c3-ts");
    expect(result.pinnedPath).toBeNull();
    expect(result.matches).toHaveLength(3);

    const mainMatch = result.matches.find((m) => m.path === canonicalMain);
    const featMatch = result.matches.find((m) => m.path === canonicalFeat);
    const detachedMatch = result.matches.find((m) => m.path === canonicalDetached);

    expect(mainMatch).toMatchObject({
      repo: "tinwritescode/c3-ts",
      path: canonicalMain,
      name: "c3-nest",
      branch: "main",
      detached: false,
      isMainWorktree: true,
      remoteUrl: "git@github.com:TinWritesCode/c3-ts.git",
      source: "discovered",
      isPinned: false,
    });
    expect(featMatch).toMatchObject({
      repo: "tinwritescode/c3-ts",
      path: canonicalFeat,
      name: "c3-nest.feat-web-redesign",
      branch: "feat/web-redesign",
      detached: false,
      isMainWorktree: false,
      source: "discovered",
      isPinned: false,
    });
    expect(detachedMatch).toMatchObject({
      repo: "tinwritescode/c3-ts",
      path: canonicalDetached,
      branch: null,
      detached: true,
      isMainWorktree: false,
      source: "discovered",
    });
  });

  it("respects scanDepth, caches results until refresh, and merges manualLinks and pinnedDefaults", async () => {
    const root = await makeTempDir();
    const scanRoot = path.join(root, "Coding");
    const depth1Repo = path.join(scanRoot, "repo-d1");
    const depth3Repo = path.join(scanRoot, "a", "b", "repo-d3");
    const manualFolder = path.join(root, "outside-scan-root", "custom-folder");

    await initCommitRepo(depth1Repo, "https://github.com/org/alpha.git");
    await initCommitRepo(depth3Repo, "https://github.com/org/too-deep.git");
    await mkdir(manualFolder, { recursive: true });

    const index = createRepoIndex();
    const config = makeLocalConfig({
      scanRoots: [scanRoot],
      scanDepth: 2,
      manualLinks: {
        "org/alpha": [manualFolder],
      },
      pinnedDefaults: {
        "org/alpha": manualFolder,
      },
    });

    const alpha = await index.find("org/alpha", config);
    const canonicalDepth1 = await realpath(depth1Repo);
    const canonicalManual = await realpath(manualFolder);

    expect(alpha.pinnedPath).toBe(canonicalManual);
    // Pinned match is sorted first
    expect(alpha.matches.map((m) => m.path)).toEqual([canonicalManual, canonicalDepth1]);
    expect(alpha.matches[0]).toMatchObject({
      path: canonicalManual,
      source: "manual",
      isPinned: true,
    });
    expect(alpha.matches[1]).toMatchObject({
      path: canonicalDepth1,
      source: "discovered",
      isPinned: false,
    });

    // Depth 3 repo is skipped when scanDepth is 2
    const deepAt2 = await index.find("org/too-deep", config);
    expect(deepAt2.matches).toHaveLength(0);

    // Add a new repo after initial scan: cached result does not see it until refresh: true
    const lateRepo = path.join(scanRoot, "repo-late");
    await initCommitRepo(lateRepo, "git@github.com:org/late.git");

    const cachedLate = await index.find("org/late", config);
    expect(cachedLate.matches).toHaveLength(0);

    const refreshedLate = await index.find("org/late", config, { refresh: true });
    expect(refreshedLate.matches).toHaveLength(1);
    expect(refreshedLate.matches[0]?.path).toBe(await realpath(lateRepo));

    // Increasing scanDepth automatically invalidates cache and finds depth-3 repo
    const deepAt3 = await index.find("org/too-deep", { ...config, scanDepth: 3 });
    expect(deepAt3.matches).toHaveLength(1);
    expect(deepAt3.matches[0]?.path).toBe(await realpath(depth3Repo));
  });
});
