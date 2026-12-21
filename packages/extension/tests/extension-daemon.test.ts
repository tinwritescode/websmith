import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createBridge, installGlobalErrorHandlers } from "@websmith/bridge";
import {
  generatePairingToken,
  initWorkspace,
  scaffoldScript,
  writeLocalConfig,
} from "@websmith/core";
import { createCapabilityRegistry, createDaemon, type DaemonInstance } from "@websmith/daemon";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type BackgroundController,
  createBackgroundController,
  createBrowserWebExtApi,
  createPopupController,
  parsePairLink,
} from "../src/index.js";
import { createWebExtHarness } from "./webext-harness.js";

const tempDirs: string[] = [];
const runningDaemons: DaemonInstance[] = [];
const activeControllers: BackgroundController[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "websmith-ext-test-"));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

afterEach(async () => {
  for (const controller of activeControllers.splice(0)) {
    controller.stop();
  }
  for (const daemon of runningDaemons.splice(0)) {
    await daemon.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function setupLiveDaemonFixture() {
  const root = await makeTempDir();
  const workspacePath = path.join(root, "workspace");
  const localConfigPath = path.join(root, "config", "local.json");
  await initWorkspace({ workspacePath, localConfigPath });

  const pairingToken = generatePairingToken();
  await writeLocalConfig(
    {
      version: 1,
      workspacePath,
      daemonPort: 47821,
      pairingToken,
      scanRoots: ["~/Coding"],
      scanDepth: 3,
      cloneDefaults: { protocol: "ssh", baseDir: "~/Coding" },
      manualLinks: {},
      pinnedDefaults: {},
    },
    localConfigPath,
  );

  await scaffoldScript({
    workspacePath,
    id: "docs-helper",
    name: "Docs Helper",
    matches: ["https://docs.example.com/*"],
    capabilities: ["apps.list"],
  });

  const registry = createCapabilityRegistry();
  registry.registerCapability({
    id: "apps.list",
    inputSchema: z.unknown(),
    async handle(_input, ctx) {
      return {
        scriptId: ctx.scriptId,
        url: ctx.url,
        apps: [{ id: "zed", name: "Zed" }],
      };
    },
  });

  const daemon = await createDaemon({
    port: 0,
    workspacePath,
    localConfigPath,
    pairingToken,
    registry,
    heartbeatIntervalMs: 0,
  });
  await daemon.start();
  runningDaemons.push(daemon);

  return { root, workspacePath, localConfigPath, pairingToken, daemon };
}

describe("MV3 Extension + Bridge SDK against live loopback Daemon", () => {
  it("rejects invalid pairing token, persists valid pairing token, configures userScripts world, and syncs scripts", async () => {
    const { daemon, pairingToken } = await setupLiveDaemonFixture();
    const harness = createWebExtHarness();
    const controller = createBackgroundController({ api: harness.api });
    activeControllers.push(controller);
    await controller.start();

    // 1. Non-loopback Daemon URL is rejected
    const remoteAttempt = await controller.pair("http://evil.example.com:47821", pairingToken);
    expect(remoteAttempt.ok).toBe(false);
    expect(harness.storageData.size).toBe(0);

    // 2. Invalid Pairing Token is rejected and not persisted
    const badAttempt = await controller.pair(daemon.url, "0".repeat(64));
    expect(badAttempt.ok).toBe(false);
    expect(harness.storageData.size).toBe(0);

    // 3. Valid Pairing Token succeeds, persists config, configures USER_SCRIPT world, and registers scripts
    const goodAttempt = await controller.pair(daemon.url, pairingToken);
    expect(goodAttempt.ok).toBe(true);
    expect(harness.getWorldConfig()).toEqual({ messaging: true });

    const registeredIds = [...harness.registeredScripts.keys()].sort();
    expect(registeredIds).toEqual(["docs-helper", "github-launcher"]);

    const ghScript = harness.registeredScripts.get("github-launcher");
    expect(ghScript?.world).toBe("USER_SCRIPT");
    expect(ghScript?.matches).toEqual(["https://github.com/*"]);
    expect(ghScript?.js[0]?.code).toContain('"github-launcher"');
    expect(ghScript?.js[0]?.code).not.toMatch(/\beval\s*\(|\bnew\s+Function\b/);

    // Also verifies pair link parsing works cleanly
    await controller.unpair();
    expect(harness.registeredScripts.size).toBe(0);
    const linkAttempt = await controller.pairFromLink(
      `${daemon.url}/pair?token=${encodeURIComponent(pairingToken)}`,
    );
    expect(linkAttempt.ok).toBe(true);
    expect([...harness.registeredScripts.keys()].sort()).toEqual([
      "docs-helper",
      "github-launcher",
    ]);
  });

  it("proxies bridge.call with allowlist enforcement and forwards bridge.log and uncaught errors to Daemon logs", async () => {
    const { daemon, pairingToken } = await setupLiveDaemonFixture();
    const harness = createWebExtHarness();
    const controller = createBackgroundController({ api: harness.api });
    activeControllers.push(controller);
    await controller.start();
    expect((await controller.pair(daemon.url, pairingToken)).ok).toBe(true);

    const docsTab = harness.openTab("https://docs.example.com/guide", { active: true });
    const otherTab = harness.openTab("https://unrelated.example.org/page", { active: false });

    const docsBridge = createBridge({
      scriptId: "docs-helper",
      transport: harness.createUserScriptTransport(docsTab.id),
      getUrl: () => docsTab.url ?? "",
    });

    // 1. Allowlisted capability on matching URL succeeds
    const result = await docsBridge.call<{ scriptId: string; url: string; apps: unknown[] }>(
      "apps.list",
    );
    expect(result).toEqual({
      scriptId: "docs-helper",
      url: "https://docs.example.com/guide",
      apps: [{ id: "zed", name: "Zed" }],
    });

    // 2. Non-allowlisted capability is rejected
    await expect(docsBridge.call("repos.clone", { repo: "a/b" })).rejects.toMatchObject({
      code: "CAPABILITY_NOT_ALLOWED",
    });

    // 3. Matching script called from non-matching tab URL is rejected (even if payload tries to spoof URL!)
    const spoofedBridge = createBridge({
      scriptId: "docs-helper",
      transport: harness.createUserScriptTransport(otherTab.id),
      getUrl: () => "https://docs.example.com/spoofed",
    });
    await expect(spoofedBridge.call("apps.list")).rejects.toMatchObject({
      code: "URL_NOT_MATCHED",
    });

    // 3b. Missing browser-verified sender URL is rejected with 403 even if message.url is set
    const unverifiedSenderAttempt = await harness.sendRawMessageWithSender<{
      ok: boolean;
      error?: { code: string; details?: { status?: number } };
    }>(
      {},
      {
        type: "websmith:bridge.call",
        scriptId: "docs-helper",
        url: "https://docs.example.com/spoofed",
        capability: "apps.list",
      },
    );
    expect(unverifiedSenderAttempt).toMatchObject({
      ok: false,
      error: {
        code: "FORBIDDEN",
        details: { status: 403 },
      },
    });

    // 4. User script cannot invoke extension-only popup commands
    const popupAttemptFromPage = await harness.sendRawUserScriptMessage<{
      ok: boolean;
      error?: { code: string };
    }>(docsTab.id, { type: "websmith:popup.getState" });
    expect(popupAttemptFromPage.ok).toBe(false);

    // 5. bridge.log and uncaught errors/rejections forward to Daemon GET /api/logs
    docsBridge.log("info", "docs-helper booted", { version: 1 });
    const errorTarget = new EventTarget();
    const uninstallErrors = installGlobalErrorHandlers(docsBridge, errorTarget);
    const boom = new Error("Unexpected DOM mutation");
    errorTarget.dispatchEvent(
      Object.assign(new Event("error"), { message: boom.message, error: boom }),
    );
    errorTarget.dispatchEvent(
      Object.assign(new Event("unhandledrejection"), { reason: new Error("Promise rejected") }),
    );
    uninstallErrors();

    await waitFor(() => daemon.logBuffer.size() >= 3);

    const logsRes = await fetch(`${daemon.url}/api/logs?scriptId=docs-helper`, {
      headers: { Authorization: `Bearer ${pairingToken}` },
    });
    const logsJson = (await logsRes.json()) as {
      ok: boolean;
      entries: Array<{ level: string; message: string; url?: string; stack?: string }>;
    };
    expect(logsJson.ok).toBe(true);
    expect(logsJson.entries.map((e) => e.message)).toEqual([
      "docs-helper booted",
      "Unexpected DOM mutation",
      "Promise rejected",
    ]);
    expect(logsJson.entries[1]?.level).toBe("error");
    expect(logsJson.entries[1]?.url).toBe("https://docs.example.com/guide");
    expect(logsJson.entries[1]?.stack).toContain("Unexpected DOM mutation");
  });

  it("handles deploy SSE events: reload:false reloads 0 tabs, reload:true reloads only matching tabs, and forwards clone.progress", async () => {
    const { daemon, pairingToken, workspacePath } = await setupLiveDaemonFixture();
    const harness = createWebExtHarness();
    const controller = createBackgroundController({
      api: harness.api,
      sseReconnectBaseDelayMs: 50,
    });
    activeControllers.push(controller);
    await controller.start();
    expect((await controller.pair(daemon.url, pairingToken)).ok).toBe(true);

    // Wait until SSE stream is connected to Daemon
    await waitFor(() => controller.getConnectionState().connected);

    const ghTab = harness.openTab("https://github.com/tinwritescode/websmith", { active: true });
    const docsTab = harness.openTab("https://docs.example.com/api", { active: false });
    const unrelatedTab = harness.openTab("https://news.ycombinator.com/", { active: false });

    // Subscribe to pushed events in ghTab (port-based USER_SCRIPT push)
    const ghBridge = createBridge({
      scriptId: "github-launcher",
      transport: harness.createUserScriptTransport(ghTab.id, { usePortForEvents: true }),
      getUrl: () => ghTab.url ?? "",
    });
    const receivedProgress: unknown[] = [];
    const offProgress = ghBridge.onEvent("clone.progress", (ev) => {
      receivedProgress.push(ev);
    });

    // 1. Update github-launcher source and deploy with reload: false -> updates code, reloads 0 tabs
    const ghEntry = path.join(workspacePath, "scripts", "github-launcher", "index.ts");
    await writeFile(ghEntry, 'console.log("updated-v2");\n', "utf8");

    const deployNoReload = await fetch(`${daemon.url}/api/deploy`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pairingToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reload: false, scriptId: "github-launcher" }),
    });
    expect(deployNoReload.status).toBe(200);

    await waitFor(
      () =>
        harness.registeredScripts.get("github-launcher")?.js[0]?.code.includes("updated-v2") ??
        false,
    );
    expect(harness.reloadedTabIds).toEqual([]);

    // 2. Deploy github-launcher with reload: true -> reloads ONLY ghTab (not docsTab or unrelatedTab)
    await writeFile(ghEntry, 'console.log("updated-v3");\n', "utf8");
    const deployWithReload = await fetch(`${daemon.url}/api/deploy`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pairingToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reload: true, scriptId: "github-launcher" }),
    });
    expect(deployWithReload.status).toBe(200);

    await waitFor(() => harness.reloadedTabIds.length === 1);
    expect(harness.reloadedTabIds).toEqual([ghTab.id]);
    expect(harness.reloadedTabIds).not.toContain(docsTab.id);
    expect(harness.reloadedTabIds).not.toContain(unrelatedTab.id);

    // 3. Daemon emits clone.progress -> forwarded ONLY to ghTab (declares repos.clone), NOT docsTab (only apps.list)
    const docsBridge = createBridge({
      scriptId: "docs-helper",
      transport: harness.createUserScriptTransport(docsTab.id, { usePortForEvents: true }),
      getUrl: () => docsTab.url ?? "",
    });
    const docsReceivedProgress: unknown[] = [];
    const offDocsProgress = docsBridge.onEvent("clone.progress", (ev) => {
      docsReceivedProgress.push(ev);
    });

    daemon.emitEvent({
      type: "clone.progress",
      cloneId: "clone-1",
      repo: "tinwritescode/websmith",
      stage: "cloning",
      percent: 42,
      message: "Cloning repository...",
      timestamp: new Date().toISOString(),
    });

    await waitFor(() => receivedProgress.length === 1);
    expect(receivedProgress[0]).toMatchObject({
      type: "clone.progress",
      cloneId: "clone-1",
      stage: "cloning",
      percent: 42,
    });
    expect(docsReceivedProgress).toEqual([]);
    expect(harness.tabMessages.filter((m) => m.tabId === docsTab.id)).toEqual([]);
    offProgress();
    offDocsProgress();
  });

  it("drives popup controller state and per-script toggle kill switches, and recovers across MV3 worker restart via alarms/startup", async () => {
    const { daemon, pairingToken, workspacePath } = await setupLiveDaemonFixture();
    const harness = createWebExtHarness();
    const ghTab = harness.openTab("https://github.com/tinwritescode/websmith", { active: true });
    expect(ghTab.id).toBeGreaterThan(0);

    const controller = createBackgroundController({ api: harness.api });
    activeControllers.push(controller);
    await controller.start();

    const popup = createPopupController(harness.api);

    // 1. Before pairing, popup reports unpaired state
    const initialState = await popup.loadState();
    expect(initialState.paired).toBe(false);
    expect(initialState.matchingScripts).toEqual([]);

    // 2. Pair via popup controller
    const pairResult = await popup.pair(daemon.url, pairingToken);
    expect(pairResult.ok).toBe(true);
    expect(pairResult.state.paired).toBe(true);
    expect(pairResult.state.activeTabUrl).toBe("https://github.com/tinwritescode/websmith");
    expect(pairResult.state.matchingScripts.map((s) => s.id)).toEqual(["github-launcher"]);
    expect(pairResult.state.allScripts.map((s) => s.id)).toEqual([
      "docs-helper",
      "github-launcher",
    ]);

    // 3. Toggle github-launcher OFF via popup kill switch -> syncs with Daemon & unregisters userScript
    const toggleOff = await popup.toggleScript("github-launcher", false);
    expect(toggleOff.ok).toBe(true);
    expect(harness.registeredScripts.has("github-launcher")).toBe(false);
    expect(harness.registeredScripts.has("docs-helper")).toBe(true);

    // Verify Daemon persisted disabled state
    const scriptsRes = await fetch(`${daemon.url}/api/scripts`, {
      headers: { Authorization: `Bearer ${pairingToken}` },
    });
    const scriptsJson = (await scriptsRes.json()) as {
      scripts: Array<{ id: string; manifest: { enabled: boolean } }>;
    };
    expect(scriptsJson.scripts.find((s) => s.id === "github-launcher")?.manifest.enabled).toBe(
      false,
    );

    // 4. Simulate MV3 service-worker suspension/restart while a new script is deployed
    controller.stop();
    harness.simulateWorkerRestart();

    await scaffoldScript({
      workspacePath,
      id: "pr-helper",
      name: "PR Helper",
      matches: ["https://github.com/*"],
    });
    await fetch(`${daemon.url}/api/deploy`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pairingToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reload: false }),
    });

    // Fresh background worker instance boots using persisted storage.local and wakes on alarm
    const restartedController = createBackgroundController({ api: harness.api });
    activeControllers.push(restartedController);
    await restartedController.start();

    harness.fireAlarm("websmith-sync");
    await waitFor(() => harness.registeredScripts.has("pr-helper"));
    expect([...harness.registeredScripts.keys()].sort()).toEqual(["docs-helper", "pr-helper"]);
  });

  it("executes real esbuild-bundled @websmith/bridge scripts inside a shared USER_SCRIPT world with isolated scriptIds and automatic error forwarding", async () => {
    const { daemon, pairingToken, workspacePath } = await setupLiveDaemonFixture();

    const scriptA = await scaffoldScript({
      workspacePath,
      id: "alpha-widget",
      name: "Alpha Widget",
      matches: ["https://github.com/*"],
      capabilities: ["apps.list"],
    });
    await writeFile(
      scriptA.manifestPath,
      `${JSON.stringify(
        {
          ...scriptA.manifest,
          excludeMatches: ["https://github.com/settings/*"],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await writeFile(
      scriptA.entryPath,
      `import { bridge } from "@websmith/bridge";
(globalThis as Record<string, unknown>).__CALL_ALPHA__ = () => bridge.call("apps.list");
`,
      "utf8",
    );

    const scriptB = await scaffoldScript({
      workspacePath,
      id: "beta-widget",
      name: "Beta Widget",
      matches: ["https://github.com/*"],
      capabilities: ["apps.list"],
    });
    await writeFile(
      scriptB.entryPath,
      `import { bridge } from "@websmith/bridge";
(globalThis as Record<string, unknown>).__CALL_BETA__ = () => bridge.call("apps.list");
`,
      "utf8",
    );

    // Trigger deploy so Daemon bundles both scripts using @websmith/bridge
    const deployRes = await fetch(`${daemon.url}/api/deploy`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pairingToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reload: false }),
    });
    expect(deployRes.status).toBe(200);

    const harness = createWebExtHarness();
    const controller = createBackgroundController({ api: harness.api });
    activeControllers.push(controller);
    await controller.start();
    expect((await controller.pair(daemon.url, pairingToken)).ok).toBe(true);
    await waitFor(() => controller.getConnectionState().connected);

    const repoTab = harness.openTab("https://github.com/tinwritescode/websmith", { active: true });
    const excludedTab = harness.openTab("https://github.com/settings/profile", { active: false });

    const alphaCode = harness.registeredScripts.get("alpha-widget")?.js[0]?.code ?? "";
    const betaCode = harness.registeredScripts.get("beta-widget")?.js[0]?.code ?? "";
    expect(alphaCode.length).toBeGreaterThan(0);
    expect(betaCode.length).toBeGreaterThan(0);
    expect(alphaCode).not.toMatch(/\beval\s*\(|\bnew\s+Function\b/);
    expect(betaCode).not.toMatch(/\beval\s*\(|\bnew\s+Function\b/);

    // Execute BOTH wrapped scripts in the SAME USER_SCRIPT sandbox (just like Chromium/Firefox!)
    const eventBus = new EventTarget();
    const sandbox: Record<string, unknown> = {
      location: { href: repoTab.url },
      addEventListener: eventBus.addEventListener.bind(eventBus),
      removeEventListener: eventBus.removeEventListener.bind(eventBus),
      chrome: {
        runtime: {
          sendMessage: (msg: unknown) => harness.sendRawUserScriptMessage(repoTab.id, msg),
        },
      },
      console,
      URL,
      WeakSet,
      Promise,
      Error,
      Date,
      JSON,
      String,
    };
    sandbox.globalThis = sandbox;

    vm.runInNewContext(alphaCode, sandbox);
    vm.runInNewContext(betaCode, sandbox);

    // After both scripts execute, calling each later still preserves its own isolated scriptId!
    const callAlpha = sandbox.__CALL_ALPHA__ as () => Promise<{ scriptId: string }>;
    const callBeta = sandbox.__CALL_BETA__ as () => Promise<{ scriptId: string }>;
    expect((await callAlpha()).scriptId).toBe("alpha-widget");
    expect((await callBeta()).scriptId).toBe("beta-widget");

    // Uncaught error in the shared USER_SCRIPT world automatically forwards ONCE to Daemon logs
    const err = new Error("Injected runtime crash");
    eventBus.dispatchEvent(Object.assign(new Event("error"), { message: err.message, error: err }));

    await waitFor(() => daemon.logBuffer.size() >= 1);
    const logs = daemon.logBuffer.query({ level: "error" });
    expect(logs.entries).toHaveLength(1);
    expect(logs.entries[0]?.message).toBe("Injected runtime crash");
    expect(logs.entries[0]?.url).toBe("https://github.com/tinwritescode/websmith");

    // Deploy alpha-widget with reload: true -> reloads repoTab, does NOT reload excludedTab!
    const reloadRes = await fetch(`${daemon.url}/api/deploy`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pairingToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reload: true, scriptId: "alpha-widget" }),
    });
    expect(reloadRes.status).toBe(200);
    await waitFor(() => harness.reloadedTabIds.includes(repoTab.id));
    expect(harness.reloadedTabIds).toEqual([repoTab.id]);
    expect(harness.reloadedTabIds).not.toContain(excludedTab.id);
  });

  it("returns null for non-loopback pair links, auto-pairs on loopback /pair navigation, and clears connected state on clean SSE EOF", async () => {
    // 1. parsePairLink returns null (never throws) for non-loopback URLs
    expect(parsePairLink("https://evil.example.com/pair?token=secret")).toBeNull();
    expect(parsePairLink("http://localhost:47821/pair?token=secret")).toBeNull();
    expect(
      parsePairLink("websmith://pair?token=secret&daemonUrl=https://evil.example.com"),
    ).toBeNull();

    const { daemon, pairingToken } = await setupLiveDaemonFixture();
    const harness = createWebExtHarness();
    const controller = createBackgroundController({
      api: harness.api,
      sseReconnectBaseDelayMs: 5000,
    });
    activeControllers.push(controller);
    await controller.start();

    const popup = createPopupController(harness.api);

    // 2. Navigating a tab to http://127.0.0.1:<port>/pair?token=... auto-pairs and syncs scripts
    const tab = harness.openTab("about:blank", { active: true });
    harness.navigateTab(tab.id, `${daemon.url}/pair?token=${encodeURIComponent(pairingToken)}`);

    await waitFor(() => controller.getConnectionState().connected);
    const connectedState = await popup.loadState();
    expect(connectedState.paired).toBe(true);
    expect(connectedState.connected).toBe(true);
    expect([...harness.registeredScripts.keys()].sort()).toEqual([
      "docs-helper",
      "github-launcher",
    ]);

    // 3. Stopping the Daemon cleanly (clean SSE EOF) flips popup connected state to false
    await daemon.stop();
    await waitFor(() => !controller.getConnectionState().connected);
    const disconnectedState = await popup.loadState();
    expect(disconnectedState.paired).toBe(true);
    expect(disconnectedState.connected).toBe(false);
  });

  it("handles optional userScripts permission cleanly (Firefox flow) without crashing sync until granted", async () => {
    const { daemon, pairingToken } = await setupLiveDaemonFixture();
    const harness = createWebExtHarness({ userScriptsPermissionGranted: false });
    const controller = createBackgroundController({ api: harness.api });
    activeControllers.push(controller);
    await controller.start();

    const popup = createPopupController(harness.api);

    // Pairing succeeds against Daemon without crashing when userScripts permission is not yet granted
    const pairRes = await popup.pair(daemon.url, pairingToken);
    expect(pairRes.ok).toBe(true);
    expect(pairRes.state.paired).toBe(true);
    expect(pairRes.state.userScriptsPermissionGranted).toBe(false);
    expect(pairRes.state.lastError).toMatch(/User Scripts/i);
    expect(harness.registeredScripts.size).toBe(0);

    // Requesting optional userScripts permission grants it and immediately syncs/registers scripts
    const grantRes = await popup.requestUserScriptsPermission();
    expect(grantRes.ok).toBe(true);
    expect(grantRes.state.userScriptsPermissionGranted).toBe(true);
    expect(grantRes.state.lastError).toBeNull();
    expect(harness.permissionRequests).toEqual([{ permissions: ["userScripts"] }]);
    expect([...harness.registeredScripts.keys()].sort()).toEqual([
      "docs-helper",
      "github-launcher",
    ]);
  });

  it("preserves native this-binding and omits undefined filter arguments in createBrowserWebExtApi()", async () => {
    const g = globalThis as unknown as { browser?: unknown; chrome?: unknown };
    const prevBrowser = g.browser;
    const prevChrome = g.chrome;

    const getScriptsArgLengths: number[] = [];
    const unregisterArgLengths: number[] = [];
    const storageGetArgLengths: number[] = [];
    const called: string[] = [];

    const noopEvent = { addListener() {}, removeListener() {} };

    const mockUserScripts = {
      async configureWorld(this: unknown) {
        if (this !== mockUserScripts) throw new TypeError("Illegal invocation: configureWorld");
        called.push("configureWorld");
      },
      async getScripts(this: unknown, ...args: unknown[]) {
        if (this !== mockUserScripts) throw new TypeError("Illegal invocation: getScripts");
        getScriptsArgLengths.push(args.length);
        called.push("getScripts");
        return [];
      },
      async register(this: unknown) {
        if (this !== mockUserScripts) throw new TypeError("Illegal invocation: register");
        called.push("register");
      },
      async update(this: unknown) {
        if (this !== mockUserScripts) throw new TypeError("Illegal invocation: update");
        called.push("update");
      },
      async unregister(this: unknown, ...args: unknown[]) {
        if (this !== mockUserScripts) throw new TypeError("Illegal invocation: unregister");
        unregisterArgLengths.push(args.length);
        called.push("unregister");
      },
    };

    const mockPermissions = {
      async contains(this: unknown) {
        if (this !== mockPermissions) throw new TypeError("Illegal invocation: contains");
        called.push("permissions.contains");
        return true;
      },
      async request(this: unknown) {
        if (this !== mockPermissions) throw new TypeError("Illegal invocation: request");
        called.push("permissions.request");
        return true;
      },
    };

    const mockRuntime = {
      onStartup: noopEvent,
      onInstalled: noopEvent,
      onMessage: noopEvent,
      async sendMessage(this: unknown) {
        if (this !== mockRuntime) throw new TypeError("Illegal invocation: runtime.sendMessage");
        called.push("runtime.sendMessage");
        return { ok: true };
      },
    };

    const mockLocalStorage = {
      async get(this: unknown, ...args: unknown[]) {
        if (this !== mockLocalStorage) throw new TypeError("Illegal invocation: storage.local.get");
        storageGetArgLengths.push(args.length);
        called.push("storage.local.get");
        return {};
      },
      async set(this: unknown) {
        if (this !== mockLocalStorage) throw new TypeError("Illegal invocation: storage.local.set");
        called.push("storage.local.set");
      },
      async remove(this: unknown) {
        if (this !== mockLocalStorage)
          throw new TypeError("Illegal invocation: storage.local.remove");
        called.push("storage.local.remove");
      },
    };

    const mockTabs = {
      async query(this: unknown) {
        if (this !== mockTabs) throw new TypeError("Illegal invocation: tabs.query");
        called.push("tabs.query");
        return [];
      },
      async reload(this: unknown) {
        if (this !== mockTabs) throw new TypeError("Illegal invocation: tabs.reload");
        called.push("tabs.reload");
      },
      async sendMessage(this: unknown) {
        if (this !== mockTabs) throw new TypeError("Illegal invocation: tabs.sendMessage");
        called.push("tabs.sendMessage");
        return undefined;
      },
      onUpdated: noopEvent,
    };

    const mockAlarms = {
      async create(this: unknown) {
        if (this !== mockAlarms) throw new TypeError("Illegal invocation: alarms.create");
        called.push("alarms.create");
      },
      async clear(this: unknown) {
        if (this !== mockAlarms) throw new TypeError("Illegal invocation: alarms.clear");
        called.push("alarms.clear");
        return true;
      },
      onAlarm: noopEvent,
    };

    try {
      g.browser = {
        userScripts: mockUserScripts,
        permissions: mockPermissions,
        runtime: mockRuntime,
        storage: { local: mockLocalStorage },
        tabs: mockTabs,
        alarms: mockAlarms,
      };
      g.chrome = undefined;

      const api = createBrowserWebExtApi();
      await api.userScripts.configureWorld?.({ messaging: true });
      await api.userScripts.getScripts();
      await api.userScripts.getScripts({ ids: ["a"] });
      await api.userScripts.register([]);
      await api.userScripts.update?.([]);
      await api.userScripts.unregister();
      await api.userScripts.unregister({ ids: ["a"] });
      await api.permissions?.contains({ permissions: ["userScripts"] });
      await api.permissions?.request({ permissions: ["userScripts"] });
      await api.runtime.sendMessage({ ping: true });
      await api.storage.local.get();
      await api.storage.local.get("k");
      await api.storage.local.set({ k: 1 });
      await api.storage.local.remove("k");
      await api.tabs.query({});
      await api.tabs.reload(1);
      await api.tabs.sendMessage?.(1, { hi: true });
      await api.alarms.create("a", { periodInMinutes: 1 });
      await api.alarms.clear?.("a");

      expect(getScriptsArgLengths).toEqual([0, 1]);
      expect(unregisterArgLengths).toEqual([0, 1]);
      expect(storageGetArgLengths).toEqual([0, 1]);
      expect(called).toContain("configureWorld");
      expect(called).toContain("update");
      expect(called).toContain("tabs.sendMessage");
      expect(called).toContain("alarms.clear");
      expect(called).toContain("permissions.contains");
      expect(called).toContain("permissions.request");
    } finally {
      g.browser = prevBrowser;
      g.chrome = prevChrome;
    }
  });
});
