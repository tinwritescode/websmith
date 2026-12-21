import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { initWorkspace, readLocalConfig, scaffoldScript } from "@websmith/core";
import { afterEach, describe, expect, it } from "vitest";
import { createDaemon, type DaemonInstance } from "../src/index.js";

const tempDirs: string[] = [];
const runningDaemons: DaemonInstance[] = [];

async function makeTempEnv(): Promise<{
  root: string;
  workspacePath: string;
  localConfigPath: string;
  pairingToken: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "websmith-storage-test-"));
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

async function listFilesRecursive(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(full)));
    } else {
      files.push(full);
    }
  }
  return files.sort();
}

afterEach(async () => {
  for (const daemon of runningDaemons.splice(0)) {
    await daemon.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Built-in storage.get, storage.set, and storage.delete Capabilities", () => {
  it("persists JSON values across requests and Daemon restarts without mutating the Workspace", async () => {
    const env = await makeTempEnv();
    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "alpha-script",
      matches: ["https://example.com/*"],
      capabilities: ["storage.get", "storage.set", "storage.delete"],
    });

    const workspaceFilesBefore = await listFilesRecursive(env.workspacePath);

    const daemon1 = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon1);
    const addr1 = await daemon1.start();
    const authHeaders = {
      Authorization: `Bearer ${env.pairingToken}`,
      "Content-Type": "application/json",
    };

    const callCap = (url: string, capability: string, payload: unknown) =>
      fetch(`${url}/api/capabilities/call`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          scriptId: "alpha-script",
          url: "https://example.com/app",
          capability,
          payload,
        }),
      });

    // Missing key returns found: false, value: null
    const missingRes = await callCap(addr1.url, "storage.get", { key: "prefs" });
    expect(missingRes.status).toBe(200);
    expect(await missingRes.json()).toEqual({
      ok: true,
      result: {
        key: "prefs",
        namespace: "script:alpha-script",
        found: false,
        value: null,
      },
    });

    // Set complex JSON value
    const complexValue = { theme: "dark", count: 42, tags: ["a", "b"], nested: { ok: true } };
    const setRes = await callCap(addr1.url, "storage.set", {
      key: "prefs",
      value: complexValue,
    });
    expect(setRes.status).toBe(200);
    expect(await setRes.json()).toEqual({
      ok: true,
      result: {
        key: "prefs",
        namespace: "script:alpha-script",
        value: complexValue,
      },
    });

    // Set explicit null value -> distinguishable via found: true
    const setNullRes = await callCap(addr1.url, "storage.set", {
      key: "nullable",
      value: null,
    });
    expect(setNullRes.status).toBe(200);

    // Stop Daemon 1 and start a fresh Daemon 2 pointing to the same Local Config
    await daemon1.stop();
    const daemon2 = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon2);
    const addr2 = await daemon2.start();

    const persistedRes = await callCap(addr2.url, "storage.get", { key: "prefs" });
    expect(persistedRes.status).toBe(200);
    expect(await persistedRes.json()).toEqual({
      ok: true,
      result: {
        key: "prefs",
        namespace: "script:alpha-script",
        found: true,
        value: complexValue,
      },
    });

    const persistedNullRes = await callCap(addr2.url, "storage.get", { key: "nullable" });
    expect(persistedNullRes.status).toBe(200);
    expect(await persistedNullRes.json()).toEqual({
      ok: true,
      result: {
        key: "nullable",
        namespace: "script:alpha-script",
        found: true,
        value: null,
      },
    });

    // Delete existing key -> deleted: true; deleting again -> deleted: false
    const del1 = await callCap(addr2.url, "storage.delete", { key: "prefs" });
    expect(del1.status).toBe(200);
    expect(await del1.json()).toEqual({
      ok: true,
      result: {
        key: "prefs",
        namespace: "script:alpha-script",
        deleted: true,
      },
    });

    const del2 = await callCap(addr2.url, "storage.delete", { key: "prefs" });
    expect(del2.status).toBe(200);
    expect(await del2.json()).toEqual({
      ok: true,
      result: {
        key: "prefs",
        namespace: "script:alpha-script",
        deleted: false,
      },
    });

    const afterDel = await callCap(addr2.url, "storage.get", { key: "prefs" });
    expect(await afterDel.json()).toMatchObject({
      ok: true,
      result: { key: "prefs", found: false, value: null },
    });

    // Zero files written inside the Git-tracked Workspace; files exist in localStateDir
    const workspaceFilesAfter = await listFilesRecursive(env.workspacePath);
    expect(workspaceFilesAfter).toEqual(workspaceFilesBefore);

    const stateFiles = await listFilesRecursive(path.join(daemon2.localStateDir, "storage"));
    expect(stateFiles.length).toBeGreaterThan(0);
  });

  it("isolates per-Script namespaces by default, supports shared namespaces, and enforces Manifest gating", async () => {
    const env = await makeTempEnv();
    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "script-a",
      matches: ["https://example.com/*"],
      capabilities: ["storage.get", "storage.set", "storage.delete"],
    });
    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "script-b",
      matches: ["https://example.com/*"],
      capabilities: ["storage.get", "storage.set"],
    });
    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "readonly-script",
      matches: ["https://example.com/*"],
      capabilities: ["storage.get"],
    });

    const daemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${env.pairingToken}`,
      "Content-Type": "application/json",
    };

    const callAs = (scriptId: string, capability: string, payload: unknown) =>
      fetch(`${addr.url}/api/capabilities/call`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          scriptId,
          url: "https://example.com/page",
          capability,
          payload,
        }),
      });

    // Script A writes to its default private namespace
    expect(
      (await callAs("script-a", "storage.set", { key: "secret", value: "from-a" })).status,
    ).toBe(200);

    // Script B does not see Script A's default key
    const bReadDefault = await callAs("script-b", "storage.get", { key: "secret" });
    expect(await bReadDefault.json()).toEqual({
      ok: true,
      result: {
        key: "secret",
        namespace: "script:script-b",
        found: false,
        value: null,
      },
    });

    // Script B cannot access Script A's private namespace directly -> 403
    const crossRead = await callAs("script-b", "storage.get", {
      key: "secret",
      namespace: "script:script-a",
    });
    expect(crossRead.status).toBe(403);
    expect(await crossRead.json()).toMatchObject({
      ok: false,
      code: "STORAGE_NAMESPACE_FORBIDDEN",
    });

    // Shared namespace works across Scripts
    const shareWrite = await callAs("script-a", "storage.set", {
      namespace: "shared:team-settings",
      key: "banner",
      value: "enabled",
    });
    expect(shareWrite.status).toBe(200);
    expect(await shareWrite.json()).toEqual({
      ok: true,
      result: {
        key: "banner",
        namespace: "shared:team-settings",
        value: "enabled",
      },
    });

    const shareRead = await callAs("script-b", "storage.get", {
      namespace: "shared:team-settings",
      key: "banner",
    });
    expect(shareRead.status).toBe(200);
    expect(await shareRead.json()).toEqual({
      ok: true,
      result: {
        key: "banner",
        namespace: "shared:team-settings",
        found: true,
        value: "enabled",
      },
    });

    // Invalid namespaces and keys -> 400 INVALID_PAYLOAD
    for (const badNamespace of ["", "../escape", "shared:../bad", "shared:UPPER", "foo/bar"]) {
      const res = await callAs("script-a", "storage.get", {
        key: "k",
        namespace: badNamespace,
      });
      expect(res.status, `Expected 400 for namespace "${badNamespace}"`).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, code: "INVALID_PAYLOAD" });
    }

    const emptyKeyRes = await callAs("script-a", "storage.set", { key: "", value: "x" });
    expect(emptyKeyRes.status).toBe(400);

    // Manifest allowlist enforcement: readonly-script cannot call storage.set or storage.delete
    const deniedSet = await callAs("readonly-script", "storage.set", { key: "k", value: 1 });
    expect(deniedSet.status).toBe(403);
    expect(await deniedSet.json()).toMatchObject({ ok: false, code: "CAPABILITY_NOT_ALLOWED" });

    const deniedDelete = await callAs("readonly-script", "storage.delete", { key: "k" });
    expect(deniedDelete.status).toBe(403);
    expect(await deniedDelete.json()).toMatchObject({ ok: false, code: "CAPABILITY_NOT_ALLOWED" });
  });
});
