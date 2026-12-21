import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverScripts,
  initWorkspace,
  readLocalConfig,
  readWorkspaceConfig,
  scaffoldScript,
  validateWorkspace,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "websmith-workspace-"));
  tempDirs.push(dir);
  return dir;
}

async function collectAllFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectAllFiles(full)));
    } else {
      results.push(full);
    }
  }
  return results;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Workspace lifecycle", () => {
  it("initializes a Git-safe Workspace and isolates Pairing Token in Local Config", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "workspace");
    const localConfigPath = path.join(root, "config", "local.json");

    const result = await initWorkspace({ workspacePath, localConfigPath });
    expect(result.createdWorkspaceConfig).toBe(true);
    expect(result.createdStarterScript).toBe(true);
    expect(result.createdLocalConfig).toBe(true);
    expect(result.scripts).toContain("github-launcher");

    const localConfig = await readLocalConfig(localConfigPath);
    expect(localConfig.workspacePath).toBe(path.resolve(workspacePath));
    expect(localConfig.pairingToken).toMatch(/^[0-9a-f]{64}$/);

    const wsConfig = await readWorkspaceConfig(workspacePath);
    expect(wsConfig.apps.map((a) => a.id)).toEqual(["zed", "git-tree-compare"]);

    const validation = await validateWorkspace(workspacePath);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(validation.scriptCount).toBe(1);

    // Ensure pairing token and local.json never appear anywhere inside Workspace
    const allWsFiles = await collectAllFiles(workspacePath);
    for (const filePath of allWsFiles) {
      expect(path.basename(filePath)).not.toBe("local.json");
      const content = await readFile(filePath, "utf8");
      expect(content).not.toContain(localConfig.pairingToken);
    }
  });

  it("is idempotent when initWorkspace is called repeatedly", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "workspace");
    const localConfigPath = path.join(root, "config", "local.json");

    await initWorkspace({ workspacePath, localConfigPath });
    const firstLocal = await readLocalConfig(localConfigPath);

    // Customize starter script entry
    const starterEntry = path.join(workspacePath, "scripts", "github-launcher", "index.ts");
    await writeFile(starterEntry, "export const customized = true;\n", "utf8");

    const second = await initWorkspace({ workspacePath, localConfigPath });
    expect(second.createdWorkspaceConfig).toBe(false);
    expect(second.createdStarterScript).toBe(false);
    expect(second.createdLocalConfig).toBe(false);

    const secondLocal = await readLocalConfig(localConfigPath);
    expect(secondLocal.pairingToken).toBe(firstLocal.pairingToken);
    expect(await readFile(starterEntry, "utf8")).toBe("export const customized = true;\n");
  });

  it("scaffolds a new Script, discovers sorted Scripts, and validates errors accurately", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "workspace");
    const localConfigPath = path.join(root, "config", "local.json");
    await initWorkspace({ workspacePath, localConfigPath });

    const scaffolded = await scaffoldScript({
      workspacePath,
      id: "alpha-helper",
      name: "Alpha Helper",
      matches: ["https://example.com/*"],
      capabilities: ["http.fetch", "action.notify"],
    });
    expect(scaffolded.id).toBe("alpha-helper");
    expect(scaffolded.manifest.capabilities).toEqual(["http.fetch", "action.notify"]);

    // Duplicate scaffold rejected
    await expect(scaffoldScript({ workspacePath, id: "alpha-helper" })).rejects.toThrow(
      /already exists/i,
    );

    const scripts = await discoverScripts(workspacePath);
    expect(scripts.map((s) => s.id)).toEqual(["alpha-helper", "github-launcher"]);

    // Break a script: mismatched id and missing entry
    const brokenDir = path.join(workspacePath, "scripts", "broken-script");
    await mkdir(brokenDir, { recursive: true });
    await writeFile(
      path.join(brokenDir, "manifest.json"),
      JSON.stringify({
        id: "wrong-id",
        name: "Broken",
        version: "0.1.0",
        matches: ["https://example.com/*"],
        entry: "missing.ts",
      }),
      "utf8",
    );

    const validation = await validateWorkspace(workspacePath);
    expect(validation.valid).toBe(false);
    expect(validation.errors.some((e) => e.message.includes("does not match directory"))).toBe(
      true,
    );
    expect(validation.errors.some((e) => e.message.includes("Entry file not found"))).toBe(true);

    // Validating only alpha-helper succeeds
    const single = await validateWorkspace(workspacePath, { scriptId: "alpha-helper" });
    expect(single.valid).toBe(true);
  });
});
