import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { build as esbuild } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { buildScript, initWorkspace, validateWorkspace } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "websmith-gh-launcher-"));
  tempDirs.push(dir);
  return dir;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

interface PageHelpersModule {
  parseGitHubPage(
    url: URL,
    doc?: {
      querySelector(
        selector: string,
      ): { textContent?: string | null; getAttribute?(name: string): string | null } | null;
    },
  ):
    | { kind: "none" }
    | { kind: "repo"; repo: string; owner: string; repoName: string }
    | {
        kind: "pr";
        repo: string;
        owner: string;
        repoName: string;
        pr: number;
        headBranch: string | null;
      };
  resolvePrimaryMatch(
    matches: ReadonlyArray<{
      path: string;
      branch: string | null;
      isPinned: boolean;
      exists: boolean;
    }>,
    pinnedPath: string | null,
    headBranch?: string | null,
  ): { path: string } | null;
  resolveActiveMatch(
    matches: ReadonlyArray<{
      path: string;
      branch: string | null;
      isPinned: boolean;
      exists: boolean;
    }>,
    pinnedPath: string | null,
    headBranch?: string | null,
  ): { path: string; exists: boolean } | null;
}

async function loadScaffoldedPageHelpers(scriptDir: string): Promise<PageHelpersModule> {
  const result = await esbuild({
    entryPoints: [path.join(scriptDir, "github-page.ts")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "neutral",
    target: ["es2022"],
  });
  const code = result.outputFiles?.[0]?.text ?? "";
  const mod: { exports: unknown } = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, URL });
  return mod.exports as PageHelpersModule;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Flagship github-launcher starter Script", () => {
  it("scaffolds modular TypeScript source and valid least-privilege Manifest that builds with @websmith/bridge", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "workspace");
    const localConfigPath = path.join(root, "config", "local.json");

    await initWorkspace({ workspacePath, localConfigPath });

    const scriptDir = path.join(workspacePath, "scripts", "github-launcher");
    expect(await exists(path.join(scriptDir, "manifest.json"))).toBe(true);
    expect(await exists(path.join(scriptDir, "index.ts"))).toBe(true);
    expect(await exists(path.join(scriptDir, "github-page.ts"))).toBe(true);
    expect(await exists(path.join(scriptDir, "styles.ts"))).toBe(true);
    expect(await exists(path.join(scriptDir, "ui.ts"))).toBe(true);

    const manifest = JSON.parse(
      await readFile(path.join(scriptDir, "manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(manifest.id).toBe("github-launcher");
    expect(manifest.matches).toEqual(["https://github.com/*"]);
    expect(manifest.capabilities).toEqual([
      "repos.find",
      "repos.pin",
      "repos.pickFolder",
      "repos.clone",
      "apps.open",
      "apps.list",
    ]);

    const validation = await validateWorkspace(workspacePath, { scriptId: "github-launcher" });
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);

    const bundle = await buildScript({ workspacePath, scriptId: "github-launcher" });
    expect(bundle.warnings).toEqual([]);
    expect(bundle.code).toContain("websmithGithubLauncher");
    expect(bundle.code).toContain("github-launcher:controls");
    expect(bundle.code).toContain("repos.find");
    expect(bundle.code).toContain("repos.pin");
    expect(bundle.code).toContain("repos.pickFolder");
    expect(bundle.code).toContain("repos.clone");
    expect(bundle.code).toContain("apps.open");
    expect(bundle.code).toContain("apps.list");
    expect(bundle.code).toContain("clone.progress");
  });

  it("parses GitHub repo, PR, and non-repo pages and resolves primary local matches accurately", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "workspace");
    const localConfigPath = path.join(root, "config", "local.json");
    await initWorkspace({ workspacePath, localConfigPath });

    const scriptDir = path.join(workspacePath, "scripts", "github-launcher");
    const helpers = await loadScaffoldedPageHelpers(scriptDir);

    // Repo root and subpages
    expect(helpers.parseGitHubPage(new URL("https://github.com/tinwritescode/c3-ts"))).toEqual({
      kind: "repo",
      repo: "tinwritescode/c3-ts",
      owner: "tinwritescode",
      repoName: "c3-ts",
    });
    expect(
      helpers.parseGitHubPage(new URL("https://github.com/tinwritescode/c3-ts/tree/main/src")),
    ).toEqual({
      kind: "repo",
      repo: "tinwritescode/c3-ts",
      owner: "tinwritescode",
      repoName: "c3-ts",
    });

    // Pull request page with cross-fork owner prefix in head-ref
    const fakePrDoc = {
      querySelector(selector: string) {
        if (selector === ".commit-ref.head-ref" || selector === ".head-ref") {
          return { textContent: "  tinwritescode:feat/web-redesign \n" };
        }
        return null;
      },
    };
    expect(
      helpers.parseGitHubPage(
        new URL("https://github.com/tinwritescode/c3-ts/pull/42/files"),
        fakePrDoc,
      ),
    ).toEqual({
      kind: "pr",
      repo: "tinwritescode/c3-ts",
      owner: "tinwritescode",
      repoName: "c3-ts",
      pr: 42,
      headBranch: "feat/web-redesign",
    });

    // Non-repo GitHub pages
    expect(helpers.parseGitHubPage(new URL("https://github.com/"))).toEqual({ kind: "none" });
    expect(helpers.parseGitHubPage(new URL("https://github.com/notifications"))).toEqual({
      kind: "none",
    });
    expect(helpers.parseGitHubPage(new URL("https://github.com/settings/profile"))).toEqual({
      kind: "none",
    });
    expect(helpers.parseGitHubPage(new URL("https://github.com/tinwritescode"))).toEqual({
      kind: "none",
    });

    // Match resolution rules
    const mainWt = { path: "/Coding/c3-nest", branch: "main", isPinned: false, exists: true };
    const featureWt = {
      path: "/Coding/c3-nest.feat-web-redesign",
      branch: "feat/web-redesign",
      isPinned: false,
      exists: true,
    };

    // Repo page: 0 matches -> null, 1 match -> sole match, 2 unpinned -> null, pinned -> pinned
    expect(helpers.resolvePrimaryMatch([], null)).toBeNull();
    expect(helpers.resolvePrimaryMatch([mainWt], null)?.path).toBe("/Coding/c3-nest");
    expect(helpers.resolvePrimaryMatch([mainWt, featureWt], null)).toBeNull();
    expect(
      helpers.resolvePrimaryMatch([mainWt, { ...featureWt, isPinned: true }], featureWt.path)?.path,
    ).toBe("/Coding/c3-nest.feat-web-redesign");

    // PR page: prefers worktree matching headBranch even if another worktree is pinned
    expect(
      helpers.resolvePrimaryMatch(
        [{ ...mainWt, isPinned: true }, featureWt],
        mainWt.path,
        "feat/web-redesign",
      )?.path,
    ).toBe("/Coding/c3-nest.feat-web-redesign");

    // PR page: falls back to pinned default when no worktree matches headBranch
    expect(
      helpers.resolvePrimaryMatch(
        [{ ...mainWt, isPinned: true }, featureWt],
        mainWt.path,
        "feat/other-branch",
      )?.path,
    ).toBe("/Coding/c3-nest");

    // resolveActiveMatch ignores stale non-existent matches and prefers existing ones
    const staleManual = {
      path: "/Coding/deleted-manual",
      branch: null,
      isPinned: true,
      exists: false,
    };
    expect(helpers.resolveActiveMatch([staleManual], staleManual.path)).toBeNull();
    expect(
      helpers.resolveActiveMatch([staleManual, mainWt, featureWt], staleManual.path)?.path,
    ).toBe("/Coding/c3-nest");
  });
});
