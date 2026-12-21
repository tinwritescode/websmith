import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { initWorkspace, readLocalConfig, scaffoldScript, writeLocalConfig } from "@websmith/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CloneUrlResolver,
  createDaemon,
  type DaemonInstance,
  type OsCommandResult,
  type OsRunner,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const runningDaemons: DaemonInstance[] = [];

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

async function initCommitRepo(dir: string, remoteUrl?: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await runGit(["init", "-b", "main"], dir);
  await writeFile(path.join(dir, "README.md"), "# Sample Repo\n", "utf8");
  await runGit(["add", "README.md"], dir);
  await runGit(["commit", "-m", "initial commit"], dir);
  if (remoteUrl) {
    await runGit(["remote", "add", "origin", remoteUrl], dir);
  }
}

async function createTempBareRepo(root: string, name: string): Promise<string> {
  const bareDir = path.join(root, "bare-remotes", `${name}.git`);
  const seedDir = path.join(root, "seed-repos", name);
  await mkdir(bareDir, { recursive: true });
  await runGit(["init", "--bare", "-b", "main"], bareDir);
  await initCommitRepo(seedDir);
  await writeFile(path.join(seedDir, "hello.txt"), "cloned-from-bare\n", "utf8");
  await runGit(["add", "hello.txt"], seedDir);
  await runGit(["commit", "-m", "add hello"], seedDir);
  await runGit(["remote", "add", "origin", bareDir], seedDir);
  await runGit(["push", "-u", "origin", "main"], seedDir);
  return bareDir;
}

interface ParsedSseEvent {
  readonly event?: string;
  readonly data?: Record<string, unknown>;
}

function createSseCollector(url: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const events: ParsedSseEvent[] = [];

  const connected = (async () => {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok || !res.body) {
      throw new Error(`SSE failed with status ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf("\n\n");
          while (boundary !== -1) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            let event: string | undefined;
            const dataLines: string[] = [];
            for (const line of frame.split("\n")) {
              if (line.startsWith("event:")) {
                event = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length > 0) {
              events.push({
                event,
                data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
              });
            }
            boundary = buffer.indexOf("\n\n");
          }
        }
      } catch {
        // Stream closed cleanly
      }
    })();
  })();

  return {
    connected,
    events,
    close: () => controller.abort(),
  };
}

interface RecordedCommand {
  readonly command: string;
  readonly args: readonly string[];
}

async function setupEnv(
  options: {
    osHandler?: (command: string, args: readonly string[]) => OsCommandResult;
    resolveCloneUrl?: CloneUrlResolver;
  } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "websmith-repos-cap-test-"));
  tempDirs.push(root);
  const workspacePath = path.join(root, "workspace");
  const localConfigPath = path.join(root, "config", "local.json");
  const scanRoot = path.join(root, "Coding");
  await mkdir(scanRoot, { recursive: true });

  await initWorkspace({ workspacePath, localConfigPath, scanRoots: [scanRoot] });
  await scaffoldScript({
    workspacePath,
    id: "repo-manager",
    name: "Repo Manager",
    matches: ["https://github.com/*"],
    capabilities: [
      "repos.find",
      "repos.link",
      "repos.unlink",
      "repos.pin",
      "repos.pickFolder",
      "repos.clone",
      "apps.open",
    ],
  });
  await scaffoldScript({
    workspacePath,
    id: "clone-only",
    name: "Clone Only",
    matches: ["https://github.com/*"],
    capabilities: ["repos.clone"],
  });
  const initialLocal = await readLocalConfig(localConfigPath);
  await writeLocalConfig(
    {
      ...initialLocal,
      scanRoots: [scanRoot],
      cloneDefaults: { protocol: "ssh", baseDir: scanRoot },
    },
    localConfigPath,
  );
  const localConfig = await readLocalConfig(localConfigPath);

  const recordedCommands: RecordedCommand[] = [];
  const osRunner: OsRunner = {
    async exec(command, args) {
      recordedCommands.push({ command, args: [...args] });
      if (options.osHandler) {
        return options.osHandler(command, args);
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  const daemon = await createDaemon({
    port: 0,
    localConfigPath,
    osRunner,
    resolveCloneUrl: options.resolveCloneUrl,
    heartbeatIntervalMs: 0,
  });
  runningDaemons.push(daemon);
  const addr = await daemon.start();

  const authHeaders = {
    Authorization: `Bearer ${localConfig.pairingToken}`,
    "Content-Type": "application/json",
  };

  async function callCapability(capability: string, payload?: unknown, scriptId = "repo-manager") {
    const res = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId,
        url: "https://github.com/tinwritescode/c3-ts",
        capability,
        payload,
      }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  }

  return {
    root,
    workspacePath,
    localConfigPath,
    scanRoot,
    pairingToken: localConfig.pairingToken,
    addr,
    authHeaders,
    recordedCommands,
    callCapability,
  };
}

afterEach(async () => {
  for (const daemon of runningDaemons.splice(0)) {
    await daemon.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("repos.find, repos.link, repos.unlink, and repos.pin Capabilities", () => {
  it("finds renamed local clones and linked worktrees with branches, and persists link/pin/unlink in Local Config without touching Workspace", async () => {
    const env = await setupEnv();
    const workspaceConfigPath = path.join(env.workspacePath, "config.json");
    const originalWorkspaceConfig = await readFile(workspaceConfigPath, "utf8");

    // Create renamed clone `c3-nest` + real linked worktree `c3-nest.feat-web-redesign`
    const mainDir = path.join(env.scanRoot, "c3-nest");
    const wtDir = path.join(env.scanRoot, "c3-nest.feat-web-redesign");
    await initCommitRepo(mainDir, "git@github.com:tinwritescode/c3-ts.git");
    await runGit(["worktree", "add", "-b", "feat/web-redesign", wtDir], mainDir);

    const canonicalMain = await realpath(mainDir);
    const canonicalWt = await realpath(wtDir);

    // 1. repos.find discovers both renamed clone and worktree
    const find1 = await env.callCapability("repos.find", { repo: "TinWritesCode/c3-ts" });
    expect(find1.status).toBe(200);
    expect(find1.body).toMatchObject({
      ok: true,
      result: {
        repo: "tinwritescode/c3-ts",
        pinnedPath: null,
        cloneDefaults: {
          protocol: "ssh",
          baseDir: env.scanRoot,
        },
      },
    });
    const matches1 = (find1.body.result as { matches: Array<Record<string, unknown>> }).matches;
    expect(matches1).toHaveLength(2);
    expect(matches1[0]).toMatchObject({
      path: canonicalMain,
      branch: "main",
      isMainWorktree: true,
      source: "discovered",
      isPinned: false,
    });
    expect(matches1[1]).toMatchObject({
      path: canonicalWt,
      branch: "feat/web-redesign",
      isMainWorktree: false,
      source: "discovered",
      isPinned: false,
    });

    // 2. repos.link persists manual folder in Local Config (and optionally pins it)
    const manualDir = path.join(env.root, "external-folder");
    await mkdir(manualDir, { recursive: true });
    const canonicalManual = await realpath(manualDir);

    const linkRes = await env.callCapability("repos.link", {
      repo: "tinwritescode/c3-ts",
      path: manualDir,
      pin: true,
    });
    expect(linkRes.status).toBe(200);
    expect(linkRes.body).toMatchObject({
      ok: true,
      result: {
        repo: "tinwritescode/c3-ts",
        path: canonicalManual,
        pinned: true,
      },
    });

    const localAfterLink = await readLocalConfig(env.localConfigPath);
    expect(localAfterLink.manualLinks["tinwritescode/c3-ts"]).toEqual([canonicalManual]);
    expect(localAfterLink.pinnedDefaults["tinwritescode/c3-ts"]).toBe(canonicalManual);

    // repos.find now includes the manual folder pinned first
    const find2 = await env.callCapability("repos.find", { repo: "tinwritescode/c3-ts" });
    const result2 = find2.body.result as {
      pinnedPath: string | null;
      matches: Array<{ path: string; source: string; isPinned: boolean }>;
    };
    expect(result2.pinnedPath).toBe(canonicalManual);
    expect(result2.matches[0]).toMatchObject({
      path: canonicalManual,
      source: "manual",
      isPinned: true,
    });

    // 3. repos.pin switches pin to the linked worktree, then clears it with null
    const pinWt = await env.callCapability("repos.pin", {
      repo: "tinwritescode/c3-ts",
      path: wtDir,
    });
    expect(pinWt.status).toBe(200);
    expect(pinWt.body).toMatchObject({
      ok: true,
      result: { repo: "tinwritescode/c3-ts", pinnedPath: canonicalWt },
    });

    const find3 = await env.callCapability("repos.find", { repo: "tinwritescode/c3-ts" });
    const result3 = find3.body.result as {
      pinnedPath: string | null;
      matches: Array<{ path: string; isPinned: boolean }>;
    };
    expect(result3.pinnedPath).toBe(canonicalWt);
    expect(result3.matches[0]).toMatchObject({ path: canonicalWt, isPinned: true });

    const clearPin = await env.callCapability("repos.pin", {
      repo: "tinwritescode/c3-ts",
      path: null,
    });
    expect(clearPin.status).toBe(200);
    expect((await readLocalConfig(env.localConfigPath)).pinnedDefaults["tinwritescode/c3-ts"]).toBe(
      undefined,
    );

    // 4. repos.unlink removes manual link from Local Config
    const unlinkRes = await env.callCapability("repos.unlink", {
      repo: "tinwritescode/c3-ts",
      path: manualDir,
    });
    expect(unlinkRes.status).toBe(200);
    expect((await readLocalConfig(env.localConfigPath)).manualLinks["tinwritescode/c3-ts"]).toBe(
      undefined,
    );

    // 5. Invalid path on repos.link returns 400
    const badLink = await env.callCapability("repos.link", {
      repo: "tinwritescode/c3-ts",
      path: path.join(env.root, "missing-dir"),
    });
    expect(badLink.status).toBe(400);

    // Workspace config.json was never modified by Local Config mutations
    expect(await readFile(workspaceConfigPath, "utf8")).toBe(originalWorkspaceConfig);
  });

  it("clears dangling pinnedDefaults when repos.unlink removes a pinned manual folder, while preserving pins for discovered checkouts", async () => {
    const env = await setupEnv();
    const discoveredDir = path.join(env.scanRoot, "c3-discovered");
    await initCommitRepo(discoveredDir, "git@github.com:tinwritescode/c3-ts.git");
    const canonicalDiscovered = await realpath(discoveredDir);

    const manualDir = path.join(env.root, "manual-pinned-dir");
    await mkdir(manualDir, { recursive: true });
    const canonicalManual = await realpath(manualDir);

    // 1. Link & pin a manual-only folder -> unlink must clear pinnedDefaults
    const linkManual = await env.callCapability("repos.link", {
      repo: "tinwritescode/c3-ts",
      path: manualDir,
      pin: true,
    });
    expect(linkManual.status).toBe(200);
    expect((await readLocalConfig(env.localConfigPath)).pinnedDefaults["tinwritescode/c3-ts"]).toBe(
      canonicalManual,
    );

    const unlinkManual = await env.callCapability("repos.unlink", {
      repo: "tinwritescode/c3-ts",
      path: manualDir,
    });
    expect(unlinkManual.status).toBe(200);
    const localAfterManualUnlink = await readLocalConfig(env.localConfigPath);
    expect(localAfterManualUnlink.manualLinks["tinwritescode/c3-ts"]).toBeUndefined();
    expect(localAfterManualUnlink.pinnedDefaults["tinwritescode/c3-ts"]).toBeUndefined();

    // 2. Link & pin a path that is ALSO a discovered checkout -> unlink removes manualLinks but preserves pin
    const linkDiscovered = await env.callCapability("repos.link", {
      repo: "tinwritescode/c3-ts",
      path: discoveredDir,
      pin: true,
    });
    expect(linkDiscovered.status).toBe(200);
    const unlinkDiscovered = await env.callCapability("repos.unlink", {
      repo: "tinwritescode/c3-ts",
      path: discoveredDir,
    });
    expect(unlinkDiscovered.status).toBe(200);
    const localAfterDiscoveredUnlink = await readLocalConfig(env.localConfigPath);
    expect(localAfterDiscoveredUnlink.manualLinks["tinwritescode/c3-ts"]).toBeUndefined();
    expect(localAfterDiscoveredUnlink.pinnedDefaults["tinwritescode/c3-ts"]).toBe(
      canonicalDiscovered,
    );
  });
});

describe("repos.pickFolder Capability", () => {
  it("persists selected folder via injectable osRunner and handles Finder cancellation cleanly", async () => {
    let nextResult: OsCommandResult = { exitCode: 0, stdout: "", stderr: "" };
    const env = await setupEnv({
      osHandler: () => nextResult,
    });

    const pickedDir = path.join(env.root, "picked-by-finder");
    await mkdir(pickedDir, { recursive: true });
    const canonicalPicked = await realpath(pickedDir);

    // Accepted with trailing slash (real macOS `POSIX path of` format)
    nextResult = { exitCode: 0, stdout: `${pickedDir}/\n`, stderr: "" };
    const accepted = await env.callCapability("repos.pickFolder", {
      repo: "tinwritescode/c3-ts",
      prompt: 'Select folder for "c3-ts"',
      pin: true,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      ok: true,
      result: {
        cancelled: false,
        path: canonicalPicked,
        linked: true,
        repo: "tinwritescode/c3-ts",
      },
    });
    expect(env.recordedCommands[0]?.command).toBe("osascript");
    expect(env.recordedCommands[0]?.args[0]).toBe("-e");
    expect(env.recordedCommands[0]?.args[1]).toContain("POSIX path of (choose folder with prompt");

    const localCfg = await readLocalConfig(env.localConfigPath);
    expect(localCfg.manualLinks["tinwritescode/c3-ts"]).toEqual([canonicalPicked]);
    expect(localCfg.pinnedDefaults["tinwritescode/c3-ts"]).toBe(canonicalPicked);

    // Accepted without repo -> does not link
    const standalone = await env.callCapability("repos.pickFolder", {});
    expect(standalone.status).toBe(200);
    expect(standalone.body).toMatchObject({
      ok: true,
      result: {
        cancelled: false,
        path: canonicalPicked,
        linked: false,
        repo: null,
      },
    });

    // Cancelled by user in Finder
    nextResult = { exitCode: 1, stdout: "", stderr: "execution error: User canceled. (-128)\n" };
    const cancelled = await env.callCapability("repos.pickFolder", {
      repo: "tinwritescode/other-repo",
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      ok: true,
      result: {
        cancelled: true,
        path: null,
        linked: false,
      },
    });
  });
});

describe("repos.clone Capability and GET /api/clones/:cloneId", () => {
  it("clones from a real temp bare repo, streams SSE progress, serves clone status, refreshes Repo Index, and opens in Zed", async () => {
    const bareRoot = await mkdtemp(path.join(os.tmpdir(), "websmith-bare-remote-"));
    tempDirs.push(bareRoot);
    const bareRepoPath = await createTempBareRepo(bareRoot, "websmith");

    const resolverCalls: Array<{ repo: string; protocol: string }> = [];
    const env = await setupEnv({
      resolveCloneUrl: (repo, protocol) => {
        resolverCalls.push({ repo, protocol });
        return bareRepoPath;
      },
    });

    const sse = createSseCollector(`${env.addr.url}/api/events`, {
      Authorization: `Bearer ${env.pairingToken}`,
    });
    await sse.connected;

    const cloneRes = await env.callCapability("repos.clone", {
      repo: "TinWritesCode/websmith",
      cloneId: "clone-e2e-1",
      parentDir: env.scanRoot,
      directoryName: "websmith-cloned",
      openAppId: "zed",
    });

    expect(cloneRes.status).toBe(200);
    const expectedPath = await realpath(path.join(env.scanRoot, "websmith-cloned"));
    expect(cloneRes.body).toMatchObject({
      ok: true,
      result: {
        cloneId: "clone-e2e-1",
        repo: "tinwritescode/websmith",
        protocol: "ssh",
        path: expectedPath,
        stage: "done",
        openedApp: expect.objectContaining({
          launched: true,
          appId: "zed",
          command: "zed",
          args: [expectedPath],
        }),
      },
    });

    // Default protocol was SSH
    expect(resolverCalls).toEqual([{ repo: "tinwritescode/websmith", protocol: "ssh" }]);

    // Cloned files really exist on disk
    expect(await readFile(path.join(expectedPath, "hello.txt"), "utf8")).toBe("cloned-from-bare\n");

    // Auto-opened in Zed via stubbed osRunner
    expect(env.recordedCommands).toEqual([{ command: "zed", args: [expectedPath] }]);

    // SSE streamed clone.progress lifecycle events
    await new Promise((r) => setTimeout(r, 30));
    const cloneEvents = sse.events.filter((e) => e.event === "clone.progress");
    const stages = cloneEvents.map((e) => e.data?.stage);
    expect(stages).toContain("starting");
    expect(stages).toContain("cloning");
    expect(stages).toContain("indexing");
    expect(stages).toContain("opening");
    expect(stages).toContain("done");
    expect(cloneEvents.at(-1)?.data).toMatchObject({
      type: "clone.progress",
      cloneId: "clone-e2e-1",
      repo: "tinwritescode/websmith",
      stage: "done",
      percent: 100,
      path: expectedPath,
    });
    sse.close();

    // GET /api/clones/:cloneId serves final status (and enforces auth / 404)
    const unauthStatus = await fetch(`${env.addr.url}/api/clones/clone-e2e-1`);
    expect(unauthStatus.status).toBe(401);

    const statusRes = await fetch(`${env.addr.url}/api/clones/clone-e2e-1`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      ok: true,
      clone: {
        cloneId: "clone-e2e-1",
        repo: "tinwritescode/websmith",
        stage: "done",
        percent: 100,
        path: expectedPath,
      },
    });

    const missingStatus = await fetch(`${env.addr.url}/api/clones/no-such-clone`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    expect(missingStatus.status).toBe(404);

    // Repo Index was automatically refreshed on clone completion
    const found = await env.callCapability("repos.find", { repo: "tinwritescode/websmith" });
    expect(found.status).toBe(200);
    expect(found.body).toMatchObject({
      ok: true,
      result: {
        matches: [
          expect.objectContaining({
            path: expectedPath,
            branch: "main",
            isMainWorktree: true,
            source: "discovered",
          }),
        ],
      },
    });
  });

  it("rejects invalid slugs, path traversal, non-empty target dirs, unconfigured openAppId, and disallowed cloneUrlOverride payloads", async () => {
    const env = await setupEnv();

    // Create a non-empty existing target dir
    const existingTarget = path.join(env.scanRoot, "already-here");
    await mkdir(existingTarget, { recursive: true });
    await writeFile(path.join(existingTarget, "file.txt"), "occupied", "utf8");

    // 1. Invalid repo slug
    const badSlug = await env.callCapability("repos.clone", {
      repo: "../evil/repo",
      parentDir: env.scanRoot,
    });
    expect(badSlug.status).toBe(400);

    // 2. Path traversal in parentDir
    const badParent = await env.callCapability("repos.clone", {
      repo: "tinwritescode/websmith",
      parentDir: `${env.scanRoot}/../escape`,
    });
    expect(badParent.status).toBe(400);

    // 3. Unsafe directoryName (traversal / leading dash)
    const badDirName = await env.callCapability("repos.clone", {
      repo: "tinwritescode/websmith",
      parentDir: env.scanRoot,
      directoryName: "../escape",
    });
    expect(badDirName.status).toBe(400);

    const dashDirName = await env.callCapability("repos.clone", {
      repo: "tinwritescode/websmith",
      parentDir: env.scanRoot,
      directoryName: "--upload-pack=evil",
    });
    expect(dashDirName.status).toBe(400);

    // 4. Existing non-empty target dir -> 409
    const nonEmpty = await env.callCapability("repos.clone", {
      repo: "tinwritescode/websmith",
      parentDir: env.scanRoot,
      directoryName: "already-here",
    });
    expect(nonEmpty.status).toBe(409);
    expect(nonEmpty.body).toMatchObject({ ok: false, code: "TARGET_EXISTS" });

    // 5. Unconfigured openAppId fails fast with 403
    const badApp = await env.callCapability("repos.clone", {
      repo: "tinwritescode/websmith",
      parentDir: env.scanRoot,
      directoryName: "fresh-dir",
      openAppId: "not-configured-app",
    });
    expect(badApp.status).toBe(403);
    expect(badApp.body).toMatchObject({ ok: false, code: "APP_NOT_CONFIGURED" });

    // 6. Browser Script cannot inject cloneUrlOverride (strict schema rejects unknown keys)
    const spoofedUrl = await env.callCapability("repos.clone", {
      repo: "tinwritescode/websmith",
      parentDir: env.scanRoot,
      cloneUrlOverride: "file:///etc/passwd",
    });
    expect(spoofedUrl.status).toBe(400);
    expect(spoofedUrl.body).toMatchObject({ ok: false, code: "INVALID_PAYLOAD" });

    // 7. Leading-dash repo slugs are rejected before git/gh invocation
    const dashOwner = await env.callCapability("repos.clone", {
      repo: "--evil/repo",
      parentDir: env.scanRoot,
    });
    expect(dashOwner.status).toBe(400);
    expect(dashOwner.body).toMatchObject({ ok: false, code: "INVALID_PAYLOAD" });

    const dashRepo = await env.callCapability("repos.clone", {
      repo: "owner/-evil",
      parentDir: env.scanRoot,
    });
    expect(dashRepo.status).toBe(400);
    expect(dashRepo.body).toMatchObject({ ok: false, code: "INVALID_PAYLOAD" });

    // 8. parentDir or target path inside Workspace or Local Config directory is rejected with 400 INVALID_PATH
    const insideWorkspace = await env.callCapability("repos.clone", {
      repo: "tinwritescode/websmith",
      parentDir: path.join(env.workspacePath, "scripts"),
    });
    expect(insideWorkspace.status).toBe(400);
    expect(insideWorkspace.body).toMatchObject({ ok: false, code: "INVALID_PATH" });

    const insideLocalConfig = await env.callCapability("repos.clone", {
      repo: "tinwritescode/websmith",
      parentDir: path.dirname(env.localConfigPath),
    });
    expect(insideLocalConfig.status).toBe(400);
    expect(insideLocalConfig.body).toMatchObject({ ok: false, code: "INVALID_PATH" });

    const targetIsWorkspace = await env.callCapability("repos.clone", {
      repo: "tinwritescode/websmith",
      parentDir: env.root,
      directoryName: "workspace",
    });
    expect(targetIsWorkspace.status).toBe(400);
    expect(targetIsWorkspace.body).toMatchObject({ ok: false, code: "INVALID_PATH" });
  });

  it("enforces apps.open allowlist when repos.clone requests openAppId (fails fast before cloning)", async () => {
    const bareRoot = await mkdtemp(path.join(os.tmpdir(), "websmith-bare-open-cap-"));
    tempDirs.push(bareRoot);
    const bareRepoPath = await createTempBareRepo(bareRoot, "guarded-repo");

    let cloneInvoked = false;
    const env = await setupEnv({
      resolveCloneUrl: () => {
        cloneInvoked = true;
        return bareRepoPath;
      },
    });

    // Script declaring only ["repos.clone"] (NOT "apps.open") is rejected with 403 before cloning
    const denied = await env.callCapability(
      "repos.clone",
      {
        repo: "tinwritescode/guarded-repo",
        parentDir: env.scanRoot,
        directoryName: "should-not-exist",
        openAppId: "zed",
      },
      "clone-only",
    );
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ ok: false, code: "CAPABILITY_NOT_ALLOWED" });
    expect(cloneInvoked).toBe(false);
    expect(env.recordedCommands).toHaveLength(0);

    // Same script CAN clone when openAppId is omitted
    const allowed = await env.callCapability(
      "repos.clone",
      {
        repo: "tinwritescode/guarded-repo",
        parentDir: env.scanRoot,
        directoryName: "cloned-without-open",
      },
      "clone-only",
    );
    expect(allowed.status).toBe(200);
    expect(cloneInvoked).toBe(true);
    expect(env.recordedCommands).toHaveLength(0);
  });

  it("records error status over SSE and GET /api/clones/:cloneId when git clone fails, and auto-links clones outside scanRoots", async () => {
    const bareRoot = await mkdtemp(path.join(os.tmpdir(), "websmith-bare-outside-"));
    tempDirs.push(bareRoot);
    const bareRepoPath = await createTempBareRepo(bareRoot, "outside-repo");
    const missingBarePath = path.join(bareRoot, "does-not-exist.git");

    let nextSource = missingBarePath;
    const env = await setupEnv({
      resolveCloneUrl: () => nextSource,
    });

    // 1. Failing clone records error in CloneTracker
    const failedRes = await env.callCapability("repos.clone", {
      repo: "tinwritescode/missing-repo",
      cloneId: "clone-fail-1",
      parentDir: env.scanRoot,
      protocol: "https",
    });
    expect(failedRes.status).toBe(500);
    expect(failedRes.body).toMatchObject({ ok: false, code: "CLONE_FAILED" });

    const failedStatusRes = await fetch(`${env.addr.url}/api/clones/clone-fail-1`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    expect(failedStatusRes.status).toBe(200);
    expect(await failedStatusRes.json()).toMatchObject({
      ok: true,
      clone: {
        cloneId: "clone-fail-1",
        protocol: "https",
        stage: "error",
      },
    });

    // 2. Cloning outside scanRoots auto-links in Local Config so repos.find still discovers it
    nextSource = bareRepoPath;
    const outsideDir = path.join(env.root, "custom-clones");
    const okOutside = await env.callCapability("repos.clone", {
      repo: "tinwritescode/outside-repo",
      cloneId: "clone-outside-1",
      parentDir: outsideDir,
      protocol: "https",
    });
    expect(okOutside.status).toBe(200);
    const canonicalOutsideTarget = await realpath(path.join(outsideDir, "outside-repo"));

    const foundOutside = await env.callCapability("repos.find", {
      repo: "tinwritescode/outside-repo",
    });
    expect(foundOutside.status).toBe(200);
    expect(foundOutside.body).toMatchObject({
      ok: true,
      result: {
        matches: [
          expect.objectContaining({
            path: canonicalOutsideTarget,
            branch: "main",
            source: "manual",
          }),
        ],
      },
    });
  });
});
