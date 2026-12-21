import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { initWorkspace, readLocalConfig, scaffoldScript } from "@websmith/core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createCapabilityRegistry,
  createDaemon,
  type DaemonInstance,
  type OsRunner,
} from "../src/index.js";

const tempDirs: string[] = [];
const runningDaemons: DaemonInstance[] = [];

async function makeTempEnv(): Promise<{
  root: string;
  workspacePath: string;
  localConfigPath: string;
  pairingToken: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "websmith-daemon-test-"));
  tempDirs.push(root);
  const workspacePath = path.join(root, "workspace");
  const localConfigPath = path.join(root, "config", "local.json");
  await initWorkspace({ workspacePath, localConfigPath });
  const localConfig = await readLocalConfig(localConfigPath);
  return {
    root,
    workspacePath,
    localConfigPath,
    pairingToken: localConfig.pairingToken,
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

describe("Daemon loopback binding, authentication, and bundle serving", () => {
  it("rejects non-loopback hosts", async () => {
    const env = await makeTempEnv();

    for (const badHost of ["0.0.0.0", "::", "localhost", "192.168.1.10"]) {
      await expect(
        createDaemon({
          host: badHost,
          port: 0,
          localConfigPath: env.localConfigPath,
        }),
      ).rejects.toThrow(/127\.0\.0\.1/);
    }
  });

  it("rejects empty workspacePath instead of resolving to process.cwd()", async () => {
    const env = await makeTempEnv();

    await expect(
      createDaemon({
        port: 0,
        workspacePath: "   ",
        pairingToken: env.pairingToken,
        localConfigPath: path.join(env.root, "non-existent", "local.json"),
      }),
    ).rejects.toThrow(/Workspace path is required/);
  });

  it("serves public /health and /pair without leaking Pairing Token and enforces auth on /api/* routes", async () => {
    const env = await makeTempEnv();
    const daemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();

    expect(addr.host).toBe("127.0.0.1");
    expect(addr.port).toBeGreaterThan(0);

    // Public health check
    const healthRes = await fetch(`${addr.url}/health`);
    expect(healthRes.status).toBe(200);
    const healthText = await healthRes.text();
    expect(healthText).not.toContain(env.pairingToken);
    expect(JSON.parse(healthText)).toMatchObject({
      ok: true,
      version: "0.1.0",
      port: addr.port,
      revision: 1,
    });

    // Public /pair landing page returns 200 text/html without leaking any token
    const pairRes = await fetch(`${addr.url}/pair?token=${encodeURIComponent(env.pairingToken)}`);
    expect(pairRes.status).toBe(200);
    expect(pairRes.headers.get("content-type")).toContain("text/html");
    const pairHtml = await pairRes.text();
    expect(pairHtml).toContain("websmith");
    expect(pairHtml).not.toContain(env.pairingToken);

    // Protected routes reject missing or wrong token
    const noAuth = await fetch(`${addr.url}/api/status`);
    expect(noAuth.status).toBe(401);
    expect(await noAuth.json()).toMatchObject({ ok: false, code: "UNAUTHORIZED" });

    const wrongAuth = await fetch(`${addr.url}/api/scripts`, {
      headers: { Authorization: "Bearer 0000000000000000" },
    });
    expect(wrongAuth.status).toBe(401);

    const wrongHeader = await fetch(`${addr.url}/api/scripts`, {
      headers: { "X-Websmith-Token": "wrong-token" },
    });
    expect(wrongHeader.status).toBe(401);

    // Authorization: Bearer succeeds
    const bearerRes = await fetch(`${addr.url}/api/status`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    expect(bearerRes.status).toBe(200);
    const statusText = await bearerRes.text();
    expect(statusText).not.toContain(env.pairingToken);
    expect(JSON.parse(statusText)).toMatchObject({
      ok: true,
      host: "127.0.0.1",
      port: addr.port,
      revision: 1,
      scriptCount: 1,
      enabledScriptCount: 1,
    });

    // X-Websmith-Token also succeeds
    const tokenHeaderRes = await fetch(`${addr.url}/api/scripts`, {
      headers: { "X-Websmith-Token": env.pairingToken },
    });
    expect(tokenHeaderRes.status).toBe(200);
    expect(await tokenHeaderRes.json()).toMatchObject({
      ok: true,
      revision: 1,
      scripts: [
        expect.objectContaining({
          id: "github-launcher",
          hash: expect.stringMatching(/^[0-9a-f]{64}$/),
        }),
      ],
    });
  });

  it("serves enabled bundles by default, supports ?all=true, and serves single script bundles", async () => {
    const env = await makeTempEnv();
    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "helper-tool",
      matches: ["https://example.com/*"],
    });

    const daemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();
    const authHeaders = { Authorization: `Bearer ${env.pairingToken}` };

    const bundlesRes = await fetch(`${addr.url}/api/scripts/bundles`, { headers: authHeaders });
    expect(bundlesRes.status).toBe(200);
    const bundlesJson = (await bundlesRes.json()) as {
      ok: boolean;
      revision: number;
      scripts: Array<{ id: string; code: string; hash: string; manifest: { id: string } }>;
    };
    expect(bundlesJson.ok).toBe(true);
    expect(bundlesJson.scripts.map((s) => s.id)).toEqual(["github-launcher", "helper-tool"]);
    expect(bundlesJson.scripts[0]?.code).toContain("websmithGithubLauncher");

    const singleRes = await fetch(`${addr.url}/api/scripts/helper-tool/bundle`, {
      headers: authHeaders,
    });
    expect(singleRes.status).toBe(200);
    const singleJson = (await singleRes.json()) as {
      ok: boolean;
      script: { id: string; code: string; hash: string };
    };
    expect(singleJson.ok).toBe(true);
    expect(singleJson.script.id).toBe("helper-tool");
    expect(singleJson.script.code).toContain("helper-tool");

    const missingRes = await fetch(`${addr.url}/api/scripts/does-not-exist/bundle`, {
      headers: authHeaders,
    });
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toMatchObject({ ok: false, code: "SCRIPT_NOT_FOUND" });
  });
});

interface ParsedSseEvent {
  readonly id?: string;
  readonly event?: string;
  readonly data?: unknown;
}

function createSseReader(url: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const events: ParsedSseEvent[] = [];
  const waiters: Array<() => void> = [];

  const notify = () => {
    for (const resolve of waiters.splice(0)) {
      resolve();
    }
  };

  let buffer = "";
  const connected = (async () => {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok || !res.body) {
      throw new Error(`SSE failed with status ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();

    // Read stream in background after response headers arrive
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
            const rawFrame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const lines = rawFrame.split("\n");
            let id: string | undefined;
            let event: string | undefined;
            const dataLines: string[] = [];
            for (const line of lines) {
              if (line.startsWith(":") || line.length === 0) {
                continue;
              }
              if (line.startsWith("id:")) {
                id = line.slice(3).trim();
              } else if (line.startsWith("event:")) {
                event = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length > 0) {
              events.push({
                id,
                event,
                data: JSON.parse(dataLines.join("\n")),
              });
              notify();
            }
            boundary = buffer.indexOf("\n\n");
          }
        }
      } catch {
        // Stream aborted/closed cleanly
      }
    })();

    return res;
  })();

  async function nextEvent(
    predicate: (ev: ParsedSseEvent) => boolean,
    timeoutMs = 3000,
  ): Promise<ParsedSseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const idx = events.findIndex(predicate);
      if (idx !== -1) {
        const [matched] = events.splice(idx, 1);
        if (matched) {
          return matched;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for SSE event. Received: ${JSON.stringify(events)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  return {
    connected,
    nextEvent,
    close: () => controller.abort(),
  };
}

describe("Daemon live deploy, toggle, and SSE event stream", () => {
  it("re-bundles on deploy, runs reload hooks, and broadcasts scripts.updated with reload flag over SSE", async () => {
    const env = await makeTempEnv();
    const reloadCalls: Array<{ workspacePath: string; scriptId?: string }> = [];
    const registry = createCapabilityRegistry();
    registry.onReload((ctx) => {
      reloadCalls.push({ workspacePath: ctx.workspacePath, scriptId: ctx.scriptId });
    });

    const daemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      registry,
      heartbeatIntervalMs: 50,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();
    const authHeaders = { Authorization: `Bearer ${env.pairingToken}` };

    const sse = createSseReader(`${addr.url}/api/events`, authHeaders);
    await sse.connected;

    // Heartbeat event is emitted over SSE
    const hb = await sse.nextEvent((ev) => ev.event === "heartbeat");
    expect(hb.data).toMatchObject({ type: "heartbeat" });

    // Edit script source and deploy with reload: false
    const entryPath = path.join(env.workspacePath, "scripts", "github-launcher", "index.ts");
    await writeFile(entryPath, `console.log("deploy-v2");\n`, "utf8");

    const deployRes1 = await fetch(`${addr.url}/api/deploy`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ reload: false }),
    });
    expect(deployRes1.status).toBe(200);
    const deployJson1 = (await deployRes1.json()) as {
      ok: boolean;
      revision: number;
      reload: boolean;
    };
    expect(deployJson1).toMatchObject({ ok: true, revision: 2, reload: false });
    expect(reloadCalls).toHaveLength(1);

    const updatedEv1 = await sse.nextEvent((ev) => ev.event === "scripts.updated");
    expect(updatedEv1.data).toMatchObject({
      type: "scripts.updated",
      revision: 2,
      reload: false,
      scriptIds: ["github-launcher"],
    });

    const bundleAfter = await fetch(`${addr.url}/api/scripts/github-launcher/bundle`, {
      headers: authHeaders,
    });
    expect((await bundleAfter.json()).script.code).toContain("deploy-v2");

    // Deploy targeted script with reload: true
    await writeFile(entryPath, `console.log("deploy-v3");\n`, "utf8");
    const deployRes2 = await fetch(`${addr.url}/api/deploy`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ reload: true, scriptId: "github-launcher" }),
    });
    expect(deployRes2.status).toBe(200);
    expect(await deployRes2.json()).toMatchObject({ ok: true, revision: 3, reload: true });
    expect(reloadCalls[1]).toEqual({
      workspacePath: env.workspacePath,
      scriptId: "github-launcher",
    });

    const updatedEv2 = await sse.nextEvent((ev) => ev.event === "scripts.updated");
    expect(updatedEv2.data).toMatchObject({
      type: "scripts.updated",
      revision: 3,
      reload: true,
      scriptIds: ["github-launcher"],
    });

    // Clone progress broadcast works cleanly over SSE
    daemon.emitEvent({
      type: "clone.progress",
      cloneId: "clone-1",
      repo: "tinwritescode/websmith",
      stage: "cloning",
      percent: 42,
      message: "Cloning...",
      timestamp: new Date().toISOString(),
    });
    const cloneEv = await sse.nextEvent((ev) => ev.event === "clone.progress");
    expect(cloneEv.data).toMatchObject({
      type: "clone.progress",
      cloneId: "clone-1",
      stage: "cloning",
      percent: 42,
    });

    // Disconnecting SSE client cleans up active client count
    sse.close();
    await new Promise((r) => setTimeout(r, 50));
    const statusRes = await fetch(`${addr.url}/api/status`, { headers: authHeaders });
    expect((await statusRes.json()).sseClients).toBe(0);
  });

  it("toggles Script enabled state in manifest.json, updates bundles, and broadcasts scripts.updated", async () => {
    const env = await makeTempEnv();
    const daemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();
    const authHeaders = { Authorization: `Bearer ${env.pairingToken}` };

    const sse = createSseReader(`${addr.url}/api/events`, authHeaders);
    await sse.connected;

    // Flip enabled (true -> false)
    const toggleOff = await fetch(`${addr.url}/api/scripts/github-launcher/toggle`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(toggleOff.status).toBe(200);
    expect(await toggleOff.json()).toMatchObject({
      ok: true,
      id: "github-launcher",
      enabled: false,
      revision: 2,
    });

    const ev1 = await sse.nextEvent((ev) => ev.event === "scripts.updated");
    expect(ev1.data).toMatchObject({
      type: "scripts.updated",
      revision: 2,
      reload: false,
      scriptIds: ["github-launcher"],
    });

    // Persisted in manifest.json on disk
    const manifestPath = path.join(
      env.workspacePath,
      "scripts",
      "github-launcher",
      "manifest.json",
    );
    const savedManifest = JSON.parse(await readFile(manifestPath, "utf8")) as { enabled: boolean };
    expect(savedManifest.enabled).toBe(false);

    // Excluded from default /api/scripts/bundles, included with ?all=true
    const enabledOnlyRes = await fetch(`${addr.url}/api/scripts/bundles`, { headers: authHeaders });
    expect((await enabledOnlyRes.json()).scripts).toHaveLength(0);

    const allBundlesRes = await fetch(`${addr.url}/api/scripts/bundles?all=true`, {
      headers: authHeaders,
    });
    expect((await allBundlesRes.json()).scripts.map((s: { id: string }) => s.id)).toEqual([
      "github-launcher",
    ]);

    // Explicitly re-enable
    const toggleOn = await fetch(`${addr.url}/api/scripts/github-launcher/toggle`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(toggleOn.status).toBe(200);
    expect(await toggleOn.json()).toMatchObject({ ok: true, enabled: true, revision: 3 });

    sse.close();
  });
});

describe("Daemon Capability gating, registry, and runtime logs", () => {
  it("enforces Script existence, enabled state, URL match, and Manifest capability allowlist", async () => {
    const env = await makeTempEnv();
    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "limited-script",
      matches: ["https://allowed.example.com/*"],
      capabilities: ["storage.get", "action.ping"],
    });

    const registry = createCapabilityRegistry();
    const fakeOsRunner: OsRunner = {
      exec: async (cmd, args) => ({ exitCode: 0, stdout: `${cmd}:${args.join(",")}`, stderr: "" }),
    };

    registry.registerCapability({
      id: "storage.get",
      inputSchema: z.object({ key: z.string().min(1) }),
      outputSchema: z.object({ value: z.string(), workspace: z.string(), osCheck: z.string() }),
      async handle(input, ctx) {
        const osRes = await ctx.osRunner.exec("echo-stub", [input.key]);
        return {
          value: `got:${input.key}`,
          workspace: ctx.workspacePath,
          osCheck: osRes.stdout,
        };
      },
    });

    registry.registerDynamicCapabilityResolver((cap) => {
      if (cap === "action.ping") {
        return {
          id: "action.ping",
          inputSchema: z.object({ who: z.string() }),
          handle: (input) => ({ pong: input.who }),
        };
      }
      return undefined;
    });

    const daemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      registry,
      osRunner: fakeOsRunner,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${env.pairingToken}`,
      "Content-Type": "application/json",
    };

    // 1. Authorized static capability call succeeds
    const okRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "limited-script",
        url: "https://allowed.example.com/page",
        capability: "storage.get",
        payload: { key: "theme" },
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      result: {
        value: "got:theme",
        workspace: env.workspacePath,
        osCheck: "echo-stub:theme",
      },
    });

    // 2. Authorized dynamic capability call succeeds
    const dynRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "limited-script",
        url: "https://allowed.example.com/page",
        capability: "action.ping",
        payload: { who: "agent" },
      }),
    });
    expect(dynRes.status).toBe(200);
    expect(await dynRes.json()).toEqual({ ok: true, result: { pong: "agent" } });

    // 3. Invalid payload fails Zod validation with 400
    const badPayload = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "limited-script",
        url: "https://allowed.example.com/page",
        capability: "storage.get",
        payload: { key: "" },
      }),
    });
    expect(badPayload.status).toBe(400);
    expect(await badPayload.json()).toMatchObject({ ok: false, code: "INVALID_PAYLOAD" });

    // 4. Non-existent Script -> 403
    const missingScript = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "ghost-script",
        url: "https://allowed.example.com/page",
        capability: "storage.get",
      }),
    });
    expect(missingScript.status).toBe(403);
    expect(await missingScript.json()).toMatchObject({ ok: false, code: "SCRIPT_NOT_FOUND" });

    // 5. URL does not match Manifest -> 403
    const badUrl = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "limited-script",
        url: "https://evil.example.org/phish",
        capability: "storage.get",
        payload: { key: "theme" },
      }),
    });
    expect(badUrl.status).toBe(403);
    expect(await badUrl.json()).toMatchObject({ ok: false, code: "URL_NOT_MATCHED" });

    // 6. Capability not in Manifest allowlist -> 403 (both builtin and arbitrary)
    const deniedBuiltin = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "limited-script",
        url: "https://allowed.example.com/page",
        capability: "apps.open",
      }),
    });
    expect(deniedBuiltin.status).toBe(403);
    expect(await deniedBuiltin.json()).toMatchObject({
      ok: false,
      code: "CAPABILITY_NOT_ALLOWED",
    });

    const deniedArbitrary = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "limited-script",
        url: "https://allowed.example.com/page",
        capability: "shell.exec",
      }),
    });
    expect(deniedArbitrary.status).toBe(403);
    expect(await deniedArbitrary.json()).toMatchObject({
      ok: false,
      code: "CAPABILITY_NOT_ALLOWED",
    });

    // 7. Disabled Script -> 403
    await fetch(`${addr.url}/api/scripts/limited-script/toggle`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ enabled: false }),
    });

    const disabledRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "limited-script",
        url: "https://allowed.example.com/page",
        capability: "storage.get",
        payload: { key: "theme" },
      }),
    });
    expect(disabledRes.status).toBe(403);
    expect(await disabledRes.json()).toMatchObject({ ok: false, code: "SCRIPT_DISABLED" });
  });

  it("ingests runtime logs into a bounded ring buffer and supports scriptId, level, and limit filters", async () => {
    const env = await makeTempEnv();
    const daemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      maxLogsPerScript: 3,
      maxTotalLogs: 5,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${env.pairingToken}`,
      "Content-Type": "application/json",
    };

    // Push 4 logs for script-a -> per-script cap (3) keeps last 3
    for (let i = 1; i <= 4; i += 1) {
      const res = await fetch(`${addr.url}/api/logs`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          scriptId: "github-launcher",
          level: i === 4 ? "error" : "info",
          message: `a-${i}`,
          url: "https://github.com/org/repo",
        }),
      });
      expect(res.status).toBe(201);
    }

    const scriptALogs = await fetch(`${addr.url}/api/logs?scriptId=github-launcher`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    expect(scriptALogs.status).toBe(200);
    const scriptAJson = (await scriptALogs.json()) as {
      ok: boolean;
      entries: Array<{ message: string; level: string }>;
      total: number;
    };
    expect(scriptAJson.entries.map((e) => e.message)).toEqual(["a-2", "a-3", "a-4"]);
    expect(scriptAJson.total).toBe(3);

    // Push 3 logs for script-b -> total cap (5) evicts oldest overall (a-2)
    const batchRes = await fetch(`${addr.url}/api/logs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        entries: [
          { scriptId: "other-script", level: "warn", message: "b-1" },
          { scriptId: "other-script", level: "error", message: "b-2" },
          { scriptId: "other-script", level: "debug", message: "b-3" },
        ],
      }),
    });
    expect(batchRes.status).toBe(201);

    const allLogs = await fetch(`${addr.url}/api/logs`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    const allJson = (await allLogs.json()) as { entries: Array<{ message: string }> };
    expect(allJson.entries.map((e) => e.message)).toEqual(["a-3", "a-4", "b-1", "b-2", "b-3"]);

    // Filter by level=error
    const errorLogs = await fetch(`${addr.url}/api/logs?level=error`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    const errorJson = (await errorLogs.json()) as { entries: Array<{ message: string }> };
    expect(errorJson.entries.map((e) => e.message)).toEqual(["a-4", "b-2"]);

    // Filter with limit=2 returns most recent 2 matching
    const limited = await fetch(`${addr.url}/api/logs?limit=2`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    const limitedJson = (await limited.json()) as {
      entries: Array<{ message: string }>;
      total: number;
    };
    expect(limitedJson.entries.map((e) => e.message)).toEqual(["b-2", "b-3"]);
    expect(limitedJson.total).toBe(5);

    // Invalid query params return 400
    const badLevel = await fetch(`${addr.url}/api/logs?level=fatal`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    expect(badLevel.status).toBe(400);

    const badLimit = await fetch(`${addr.url}/api/logs?limit=0`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    expect(badLimit.status).toBe(400);
  });

  it("preserves last-good bundles on failed deploy and supports CapabilityContext local config updates", async () => {
    const env = await makeTempEnv();
    const registry = createCapabilityRegistry();
    registry.registerCapability({
      id: "repos.pin",
      inputSchema: z.object({ repo: z.string(), path: z.string() }),
      async handle(input, ctx) {
        const updated = await ctx.updateLocalConfig((cfg) => ({
          ...cfg,
          pinnedDefaults: { ...cfg.pinnedDefaults, [input.repo]: input.path },
        }));
        return { pinnedDefaults: updated.pinnedDefaults };
      },
    });

    const daemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      registry,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${env.pairingToken}`,
      "Content-Type": "application/json",
    };

    // Unimplemented allowlisted capability returns 501
    const unimpl = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "github-launcher",
        url: "https://github.com/tinwritescode/websmith",
        capability: "apps.list",
      }),
    });
    expect(unimpl.status).toBe(501);
    expect(await unimpl.json()).toMatchObject({ ok: false, code: "CAPABILITY_NOT_IMPLEMENTED" });

    // CapabilityContext.updateLocalConfig persists cleanly
    const pinRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "github-launcher",
        url: "https://github.com/tinwritescode/websmith",
        capability: "repos.pin",
        payload: { repo: "tinwritescode/websmith", path: "/tmp/ws-repo" },
      }),
    });
    expect(pinRes.status).toBe(200);
    const localAfter = await readLocalConfig(env.localConfigPath);
    expect(localAfter.pinnedDefaults["tinwritescode/websmith"]).toBe("/tmp/ws-repo");

    // Corrupt manifest -> deploy returns 422 and keeps last-good bundle & revision
    const manifestPath = path.join(
      env.workspacePath,
      "scripts",
      "github-launcher",
      "manifest.json",
    );
    const originalManifest = await readFile(manifestPath, "utf8");
    await writeFile(manifestPath, "{ invalid json", "utf8");

    const badDeploy = await fetch(`${addr.url}/api/deploy`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reload: false }),
    });
    expect(badDeploy.status).toBe(422);
    expect(await badDeploy.json()).toMatchObject({ ok: false, code: "VALIDATION_ERROR" });
    expect(daemon.getRevision()).toBe(1);

    const stillServed = await fetch(`${addr.url}/api/scripts/github-launcher/bundle`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    expect(stillServed.status).toBe(200);

    // Restore valid manifest so cleanup/re-deploy stays tidy
    await writeFile(manifestPath, originalManifest, "utf8");
  });
});
