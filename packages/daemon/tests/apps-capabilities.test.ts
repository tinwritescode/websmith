import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { initWorkspace, readLocalConfig, type WorkspaceConfig } from "@websmith/core";
import { afterEach, describe, expect, it } from "vitest";
import { createDaemon, type DaemonInstance, type OsRunner } from "../src/index.js";

const tempDirs: string[] = [];
const runningDaemons: DaemonInstance[] = [];

interface RecordedCommand {
  readonly command: string;
  readonly args: readonly string[];
}

async function setupDaemonWithMockOs(
  options: { osExitCode?: number; osStderr?: string; customApps?: WorkspaceConfig["apps"] } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "websmith-apps-cap-test-"));
  tempDirs.push(root);
  const workspacePath = path.join(root, "workspace");
  const localConfigPath = path.join(root, "config", "local.json");
  await initWorkspace({ workspacePath, localConfigPath });

  if (options.customApps) {
    const configPath = path.join(workspacePath, "config.json");
    const existing = JSON.parse(await readFile(configPath, "utf8")) as WorkspaceConfig;
    await writeFile(
      configPath,
      `${JSON.stringify({ ...existing, apps: [...existing.apps, ...options.customApps] }, null, 2)}\n`,
      "utf8",
    );
  }

  const localConfig = await readLocalConfig(localConfigPath);
  const recorded: RecordedCommand[] = [];
  const osRunner: OsRunner = {
    async exec(command, args) {
      recorded.push({ command, args: [...args] });
      return {
        exitCode: options.osExitCode ?? 0,
        stdout: "",
        stderr: options.osStderr ?? "",
      };
    },
  };

  const daemon = await createDaemon({
    port: 0,
    localConfigPath,
    osRunner,
    heartbeatIntervalMs: 0,
  });
  runningDaemons.push(daemon);
  const addr = await daemon.start();

  async function callCapability(capability: string, payload?: unknown) {
    const res = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${localConfig.pairingToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        scriptId: "github-launcher",
        url: "https://github.com/tinwritescode/c3-ts/pull/42",
        capability,
        payload,
      }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  }

  return { root, workspacePath, localConfigPath, addr, recorded, callCapability };
}

afterEach(async () => {
  for (const daemon of runningDaemons.splice(0)) {
    await daemon.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("apps.list and apps.open Capabilities", () => {
  it("lists configured apps from Workspace config.json", async () => {
    const env = await setupDaemonWithMockOs();
    const res = await env.callCapability("apps.list");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      result: {
        apps: [
          expect.objectContaining({ id: "zed", name: "Zed", kind: "editor" }),
          expect.objectContaining({
            id: "git-tree-compare",
            name: "Git Tree Compare",
            kind: "diff",
          }),
        ],
      },
    });
  });

  it("launches Zed for a repo target and Git Tree Compare for both repo and PR targets", async () => {
    const env = await setupDaemonWithMockOs();
    const repoDir = path.join(env.root, "c3-nest");
    await mkdir(repoDir, { recursive: true });
    const canonicalRepoDir = await realpath(repoDir);

    // 1. Zed repo target -> `zed <path>`
    const zedRes = await env.callCapability("apps.open", {
      appId: "zed",
      target: {
        kind: "repo",
        path: repoDir,
        repo: "tinwritescode/c3-ts",
      },
    });
    expect(zedRes.status).toBe(200);
    expect(zedRes.body).toMatchObject({
      ok: true,
      result: {
        launched: true,
        appId: "zed",
        command: "zed",
        args: [canonicalRepoDir],
      },
    });

    // 2. Git Tree Compare repo target -> `open -n -a git-tree-compare --args <path>`
    const gtcRepoRes = await env.callCapability("apps.open", {
      appId: "git-tree-compare",
      target: {
        kind: "repo",
        path: repoDir,
      },
    });
    expect(gtcRepoRes.status).toBe(200);
    expect(gtcRepoRes.body).toMatchObject({
      ok: true,
      result: {
        launched: true,
        appId: "git-tree-compare",
        command: "open",
        args: ["-n", "-a", "git-tree-compare", "--args", canonicalRepoDir],
      },
    });

    // 3. Git Tree Compare PR target -> `<urlOpener> git-tree-compare://open?repo=tinwritescode/c3-ts&pr=42`
    const expectedUrlOpener = process.platform === "linux" ? "xdg-open" : "open";
    const gtcPrRes = await env.callCapability("apps.open", {
      appId: "git-tree-compare",
      target: {
        kind: "pr",
        repo: "tinwritescode/c3-ts",
        pr: 42,
      },
    });
    expect(gtcPrRes.status).toBe(200);
    expect(gtcPrRes.body).toMatchObject({
      ok: true,
      result: {
        launched: true,
        appId: "git-tree-compare",
        command: expectedUrlOpener,
        args: ["git-tree-compare://open?repo=tinwritescode/c3-ts&pr=42"],
        url: "git-tree-compare://open?repo=tinwritescode/c3-ts&pr=42",
      },
    });

    expect(env.recorded).toEqual([
      { command: "zed", args: [canonicalRepoDir] },
      { command: "open", args: ["-n", "-a", "git-tree-compare", "--args", canonicalRepoDir] },
      {
        command: expectedUrlOpener,
        args: ["git-tree-compare://open?repo=tinwritescode/c3-ts&pr=42"],
      },
    ]);
  });

  it("supports custom user-configured apps from Workspace config.json", async () => {
    const env = await setupDaemonWithMockOs({
      customApps: [
        {
          id: "ghostty",
          name: "Ghostty",
          kind: "terminal",
          repoTarget: {
            command: "open",
            args: ["-na", "Ghostty", "--args", "--working-directory={path}"],
          },
          prTarget: {
            command: "custom-pr-tool",
            args: ["--repo", "{repo}", "--pr", "{pr}", "--branch", "{branch}"],
          },
        },
      ],
    });
    const repoDir = path.join(env.root, "custom-repo");
    await mkdir(repoDir, { recursive: true });
    const canonicalRepoDir = await realpath(repoDir);

    const repoOpen = await env.callCapability("apps.open", {
      appId: "ghostty",
      target: { kind: "repo", path: repoDir },
    });
    expect(repoOpen.status).toBe(200);
    expect(env.recorded[0]).toEqual({
      command: "open",
      args: ["-na", "Ghostty", "--args", `--working-directory=${canonicalRepoDir}`],
    });

    const prOpen = await env.callCapability("apps.open", {
      appId: "ghostty",
      target: { kind: "pr", repo: "tinwritescode/websmith", pr: 7, branch: "feat/launcher" },
    });
    expect(prOpen.status).toBe(200);
    expect(env.recorded[1]).toEqual({
      command: "custom-pr-tool",
      args: ["--repo", "tinwritescode/websmith", "--pr", "7", "--branch", "feat/launcher"],
    });
  });

  it("rejects unconfigured apps, unsupported targets, missing directories, traversal paths, and unsafe schemes", async () => {
    const env = await setupDaemonWithMockOs({
      customApps: [
        {
          id: "bad-scheme",
          name: "Bad Scheme",
          kind: "custom",
          prTarget: {
            urlTemplate: "javascript:alert({pr})",
          },
        },
      ],
    });
    const repoDir = path.join(env.root, "valid-dir");
    await mkdir(repoDir, { recursive: true });
    const filePath = path.join(env.root, "not-a-dir.txt");
    await writeFile(filePath, "hello", "utf8");

    // Unconfigured appId -> 403
    const unknownApp = await env.callCapability("apps.open", {
      appId: "rm-rf-tool",
      target: { kind: "repo", path: repoDir },
    });
    expect(unknownApp.status).toBe(403);
    expect(unknownApp.body).toMatchObject({ ok: false, code: "APP_NOT_CONFIGURED" });

    // Unsupported target kind (zed has no prTarget) -> 400
    const unsupportedTarget = await env.callCapability("apps.open", {
      appId: "zed",
      target: { kind: "pr", repo: "tinwritescode/c3-ts", pr: 12 },
    });
    expect(unsupportedTarget.status).toBe(400);
    expect(unsupportedTarget.body).toMatchObject({ ok: false, code: "UNSUPPORTED_TARGET" });

    // Non-existent path -> 400
    const missingDir = await env.callCapability("apps.open", {
      appId: "zed",
      target: { kind: "repo", path: path.join(env.root, "does-not-exist") },
    });
    expect(missingDir.status).toBe(400);
    expect(missingDir.body).toMatchObject({ ok: false, code: "INVALID_PATH" });

    // File instead of directory -> 400
    const fileTarget = await env.callCapability("apps.open", {
      appId: "zed",
      target: { kind: "repo", path: filePath },
    });
    expect(fileTarget.status).toBe(400);
    expect(fileTarget.body).toMatchObject({ ok: false, code: "INVALID_PATH" });

    // Path traversal segment -> 400
    const traversal = await env.callCapability("apps.open", {
      appId: "zed",
      target: { kind: "repo", path: `${repoDir}/../valid-dir` },
    });
    expect(traversal.status).toBe(400);
    expect(traversal.body).toMatchObject({ ok: false, code: "INVALID_PATH" });

    // Null byte in path -> 400
    const nullByte = await env.callCapability("apps.open", {
      appId: "zed",
      target: { kind: "repo", path: `${repoDir}\0evil` },
    });
    expect(nullByte.status).toBe(400);

    // Invalid PR number (0 or negative) -> 400
    const badPr = await env.callCapability("apps.open", {
      appId: "git-tree-compare",
      target: { kind: "pr", repo: "tinwritescode/c3-ts", pr: 0 },
    });
    expect(badPr.status).toBe(400);

    // Unsafe URL scheme (javascript:) -> 400
    const badScheme = await env.callCapability("apps.open", {
      appId: "bad-scheme",
      target: { kind: "pr", repo: "tinwritescode/c3-ts", pr: 5 },
    });
    expect(badScheme.status).toBe(400);
    expect(badScheme.body).toMatchObject({ ok: false, code: "UNSAFE_URL" });

    // Nothing unsafe ever reached osRunner
    expect(env.recorded).toHaveLength(0);
  });

  it("does not fail PR deep links when an unused stale target.path is passed, while still validating target.path when prTarget uses {path}", async () => {
    const env = await setupDaemonWithMockOs({
      customApps: [
        {
          id: "path-pr-app",
          name: "Path PR App",
          kind: "custom",
          prTarget: {
            command: "path-pr-tool",
            args: ["--path", "{path}", "--pr", "{pr}"],
          },
        },
      ],
    });
    const stalePath = path.join(env.root, "deleted-manual-folder");

    // git-tree-compare PR deep link does not use {path}, so stale path must NOT block launch
    const gtcPr = await env.callCapability("apps.open", {
      appId: "git-tree-compare",
      target: {
        kind: "pr",
        repo: "tinwritescode/c3-ts",
        pr: 99,
        path: stalePath,
      },
    });
    expect(gtcPr.status).toBe(200);
    expect(gtcPr.body).toMatchObject({
      ok: true,
      result: {
        launched: true,
        appId: "git-tree-compare",
        url: "git-tree-compare://open?repo=tinwritescode/c3-ts&pr=99",
      },
    });

    // App whose prTarget uses {path} still validates target.path and rejects missing directories
    const pathPr = await env.callCapability("apps.open", {
      appId: "path-pr-app",
      target: {
        kind: "pr",
        repo: "tinwritescode/c3-ts",
        pr: 99,
        path: stalePath,
      },
    });
    expect(pathPr.status).toBe(400);
    expect(pathPr.body).toMatchObject({ ok: false, code: "INVALID_PATH" });
  });

  it("reports APP_LAUNCH_FAILED when osRunner returns a non-zero exit code", async () => {
    const env = await setupDaemonWithMockOs({
      osExitCode: 127,
      osStderr: "zed: command not found",
    });
    const repoDir = path.join(env.root, "repo-fail-launch");
    await mkdir(repoDir, { recursive: true });

    const res = await env.callCapability("apps.open", {
      appId: "zed",
      target: { kind: "repo", path: repoDir },
    });
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      ok: false,
      code: "APP_LAUNCH_FAILED",
    });
  });
});
