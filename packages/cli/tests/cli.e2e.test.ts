import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(THIS_DIR, "../dist/bin.js");

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "websmith-cli-e2e-"));
  tempDirs.push(dir);
  return dir;
}

interface CliRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runBin(
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<CliRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_BIN, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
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
  return files;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("websmith CLI end-to-end", () => {
  it("supports init, new, validate, and build with --json contracts and Local Config separation", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "ws");
    const localConfigPath = path.join(root, "local-cfg", "local.json");

    // 1. init
    const initRes = await runBin([
      "init",
      workspacePath,
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(initRes.code, initRes.stderr || initRes.stdout).toBe(0);
    const initJson = JSON.parse(initRes.stdout);
    expect(initJson).toMatchObject({
      ok: true,
      command: "init",
      workspacePath: path.resolve(workspacePath),
      localConfigPath: path.resolve(localConfigPath),
      createdWorkspaceConfig: true,
      createdStarterScript: true,
      createdLocalConfig: true,
      scripts: ["github-launcher"],
    });

    // Verify Local Config permissions and complete Workspace isolation
    const localConfigRaw = await readFile(localConfigPath, "utf8");
    const localConfig = JSON.parse(localConfigRaw) as { pairingToken: string };
    expect(localConfig.pairingToken).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== "win32") {
      const s = await stat(localConfigPath);
      expect(s.mode & 0o777).toBe(0o600);
    }

    const wsFiles = await listFilesRecursive(workspacePath);
    for (const file of wsFiles) {
      expect(path.basename(file)).not.toBe("local.json");
      const content = await readFile(file, "utf8");
      expect(content).not.toContain(localConfig.pairingToken);
    }

    // Re-running init is idempotent and keeps pairing token
    const initAgain = await runBin([
      "init",
      workspacePath,
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(initAgain.code).toBe(0);
    expect(JSON.parse(initAgain.stdout).createdLocalConfig).toBe(false);
    const localConfigAfter = JSON.parse(await readFile(localConfigPath, "utf8")) as {
      pairingToken: string;
    };
    expect(localConfigAfter.pairingToken).toBe(localConfig.pairingToken);

    // 2. new (resolves workspace via Local Config automatically)
    const newRes = await runBin([
      "new",
      "custom-widget",
      "--local-config",
      localConfigPath,
      "--match",
      "https://example.com/*",
      "--capability",
      "http.fetch",
      "--json",
    ]);
    expect(newRes.code, newRes.stderr || newRes.stdout).toBe(0);
    const newJson = JSON.parse(newRes.stdout);
    expect(newJson).toMatchObject({
      ok: true,
      command: "new",
      id: "custom-widget",
      manifest: {
        id: "custom-widget",
        matches: ["https://example.com/*"],
        capabilities: ["http.fetch"],
      },
    });

    // Add CSS + local import to custom-widget so build exercises bundling end-to-end
    const widgetDir = path.join(workspacePath, "scripts", "custom-widget");
    await writeFile(path.join(widgetDir, "widget.css"), ".w { display: flex; }", "utf8");
    await writeFile(
      path.join(widgetDir, "index.ts"),
      `import css from "./widget.css";\n(globalThis as Record<string, unknown>).__CSS__ = css;\n`,
      "utf8",
    );

    // 3. validate
    const validateRes = await runBin(["validate", "--local-config", localConfigPath, "--json"]);
    expect(validateRes.code, validateRes.stderr || validateRes.stdout).toBe(0);
    const validateJson = JSON.parse(validateRes.stdout);
    expect(validateJson).toMatchObject({
      ok: true,
      command: "validate",
      valid: true,
      scriptCount: 2,
      errors: [],
    });

    // 4. build all
    const buildRes = await runBin(["build", "--local-config", localConfigPath, "--json"]);
    expect(buildRes.code, buildRes.stderr || buildRes.stdout).toBe(0);
    const buildJson = JSON.parse(buildRes.stdout) as {
      ok: boolean;
      command: string;
      scripts: Array<{ id: string; hash: string; byteLength: number; outPath: string }>;
    };
    expect(buildJson.ok).toBe(true);
    expect(buildJson.command).toBe("build");
    expect(buildJson.scripts.map((s) => s.id)).toEqual(["custom-widget", "github-launcher"]);

    const widgetBundle = buildJson.scripts.find((s) => s.id === "custom-widget");
    expect(widgetBundle?.hash).toMatch(/^[0-9a-f]{64}$/);
    const bundleCode = await readFile(widgetBundle?.outPath ?? "", "utf8");
    const sandbox: Record<string, unknown> = {};
    vm.runInNewContext(bundleCode, sandbox);
    expect(sandbox.__CSS__).toBe(".w { display: flex; }");

    // 5. build single script to custom out-dir
    const customOut = path.join(root, "custom-dist");
    const singleBuild = await runBin([
      "build",
      "github-launcher",
      "--workspace",
      workspacePath,
      "--out-dir",
      customOut,
      "--json",
    ]);
    expect(singleBuild.code).toBe(0);
    const singleJson = JSON.parse(singleBuild.stdout);
    expect(singleJson.scripts).toHaveLength(1);
    expect(singleJson.scripts[0].outPath).toBe(path.join(customOut, "github-launcher.js"));
  });

  it("returns exit code 2 with actionable errors for invalid manifests, usage, and unsafe local config paths", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "ws");
    const localConfigPath = path.join(root, "cfg", "local.json");

    // Rejects putting local.json inside Workspace
    const unsafeInit = await runBin([
      "init",
      workspacePath,
      "--local-config",
      path.join(workspacePath, "local.json"),
      "--json",
    ]);
    expect(unsafeInit.code).toBe(2);
    expect(JSON.parse(unsafeInit.stdout).ok).toBe(false);

    // Initialize validly
    const initRes = await runBin(["init", workspacePath, "--local-config", localConfigPath]);
    expect(initRes.code).toBe(0);

    // Invalid script id -> exit 2
    const badNew = await runBin(["new", "Invalid_ID", "--local-config", localConfigPath, "--json"]);
    expect(badNew.code).toBe(2);
    expect(JSON.parse(badNew.stdout).ok).toBe(false);

    // Unknown command -> exit 2
    const unknownCmd = await runBin(["does-not-exist", "--json"]);
    expect(unknownCmd.code).toBe(2);
    expect(JSON.parse(unknownCmd.stdout).ok).toBe(false);

    // Break manifest with disallowed capability -> validate exits 2
    const manifestPath = path.join(workspacePath, "scripts", "github-launcher", "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.capabilities = ["shell.exec"];
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

    const badValidateJson = await runBin(["validate", "--local-config", localConfigPath, "--json"]);
    expect(badValidateJson.code).toBe(2);
    const parsedErr = JSON.parse(badValidateJson.stdout) as {
      ok: boolean;
      valid: boolean;
      errors: Array<{ message: string }>;
    };
    expect(parsedErr.ok).toBe(false);
    expect(parsedErr.valid).toBe(false);
    expect(parsedErr.errors.length).toBeGreaterThan(0);

    // Human mode prints to stderr and exits 2
    const badValidateHuman = await runBin(["validate", "--local-config", localConfigPath]);
    expect(badValidateHuman.code).toBe(2);
    expect(badValidateHuman.stderr.length).toBeGreaterThan(0);

    // Building invalid script also exits 2
    const badBuild = await runBin(["build", "--local-config", localConfigPath, "--json"]);
    expect(badBuild.code).toBe(2);
    expect(JSON.parse(badBuild.stdout).ok).toBe(false);
  });

  it("supports --help, --version, WEBSMITH_LOCAL_CONFIG env var, and returns exit code 1 on build syntax errors", async () => {
    const helpRes = await runBin(["--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain("websmith");

    const versionRes = await runBin(["--version", "--json"]);
    expect(versionRes.code).toBe(0);
    expect(JSON.parse(versionRes.stdout)).toMatchObject({ ok: true, version: "0.1.0" });

    const root = await makeTempDir();
    const workspacePath = path.join(root, "ws");
    const localConfigPath = path.join(root, "env-cfg", "local.json");
    const env = { WEBSMITH_LOCAL_CONFIG: localConfigPath };

    const initRes = await runBin(["init", workspacePath, "--json"], { env });
    expect(initRes.code).toBe(0);
    expect(JSON.parse(initRes.stdout).localConfigPath).toBe(path.resolve(localConfigPath));

    const newRes = await runBin(["new", "syntax-broken", "--json"], { env });
    expect(newRes.code).toBe(0);

    await writeFile(
      path.join(workspacePath, "scripts", "syntax-broken", "index.ts"),
      "export const broken = (((\n",
      "utf8",
    );

    // Manifest is still valid, so validate passes
    const validRes = await runBin(["validate", "syntax-broken", "--json"], { env });
    expect(validRes.code).toBe(0);

    // Bundling fails at esbuild runtime -> exit code 1
    const buildRes = await runBin(["build", "syntax-broken", "--json"], { env });
    expect(buildRes.code).toBe(1);
    expect(JSON.parse(buildRes.stdout)).toMatchObject({
      ok: false,
      command: "build",
      code: "RUNTIME_ERROR",
    });
  });
});
