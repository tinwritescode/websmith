import { execFile } from "node:child_process";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { initWorkspace, readLocalConfig, writeLocalConfig } from "@websmith/core";
import { createDaemon, type DaemonInstance } from "@websmith/daemon";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(THIS_DIR, "../dist/bin.js");

const tempDirs: string[] = [];
const runningDaemons: DaemonInstance[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "websmith-cli-actions-e2e-"));
  tempDirs.push(dir);
  return dir;
}

async function runBin(
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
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

afterEach(async () => {
  for (const daemon of runningDaemons.splice(0)) {
    await daemon.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("websmith validate & status with Workspace Custom Actions", () => {
  it("reports valid Custom Actions in validate and exits 2 when an action file is invalid", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "ws");
    const localConfigPath = path.join(root, "cfg", "local.json");

    await initWorkspace({ workspacePath, localConfigPath });

    const actionsDir = path.join(workspacePath, "actions");
    await writeFile(
      path.join(actionsDir, "ping.ts"),
      `import { z } from "zod";
export default {
  name: "ping",
  description: "Health ping action",
  inputSchema: z.object({ msg: z.string() }),
  outputSchema: z.object({ pong: z.string() }),
  handler: ({ msg }: { msg: string }) => ({ pong: msg }),
};
`,
      "utf8",
    );

    // Valid Workspace + valid Custom Action -> exit 0
    const okJson = await runBin(["validate", "--local-config", localConfigPath, "--json"]);
    expect(okJson.code, okJson.stderr || okJson.stdout).toBe(0);
    const parsedOk = JSON.parse(okJson.stdout) as {
      ok: boolean;
      valid: boolean;
      actionCount: number;
      actions: Array<{ name: string; capability: string }>;
      errors: unknown[];
    };
    expect(parsedOk).toMatchObject({
      ok: true,
      valid: true,
      actionCount: 1,
      actions: [expect.objectContaining({ name: "ping", capability: "action.ping" })],
      errors: [],
    });

    const okHuman = await runBin(["validate", "--local-config", localConfigPath]);
    expect(okHuman.code).toBe(0);
    expect(okHuman.stdout).toContain("1 action");

    // Add an invalid Custom Action -> validate exits 2 (both --json and human)
    const brokenPath = path.join(actionsDir, "broken-action.ts");
    await writeFile(
      brokenPath,
      `export default { name: "Invalid_Name", handler: () => ({}) };\n`,
      "utf8",
    );

    const badJson = await runBin(["validate", "--local-config", localConfigPath, "--json"]);
    expect(badJson.code).toBe(2);
    const parsedBad = JSON.parse(badJson.stdout) as {
      ok: boolean;
      valid: boolean;
      actionCount: number;
      errors: Array<{ scope: string; file?: string; message: string }>;
    };
    expect(parsedBad.ok).toBe(false);
    expect(parsedBad.valid).toBe(false);
    expect(parsedBad.actionCount).toBe(1);
    expect(parsedBad.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scope: "action",
          file: brokenPath,
        }),
      ]),
    );

    const badHuman = await runBin(["validate", "--local-config", localConfigPath]);
    expect(badHuman.code).toBe(2);
    expect(badHuman.stderr).toContain("broken-action.ts");

    // Start Daemon while broken action exists and check `websmith status` surfaces actions + actionErrors
    const daemon = await createDaemon({
      port: 0,
      localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();
    const localConfig = await readLocalConfig(localConfigPath);
    await writeLocalConfig({ ...localConfig, daemonPort: addr.port }, localConfigPath);

    const plistDir = path.join(root, "LaunchAgents");
    const statusJson = await runBin([
      "status",
      "--local-config",
      localConfigPath,
      "--plist-dir",
      plistDir,
      "--json",
    ]);
    expect(statusJson.code).toBe(0);
    expect(JSON.parse(statusJson.stdout)).toMatchObject({
      ok: true,
      daemon: {
        running: true,
        actions: [expect.objectContaining({ name: "ping", capability: "action.ping" })],
        actionErrors: [expect.objectContaining({ fileName: "broken-action.ts" })],
      },
    });

    const statusHuman = await runBin([
      "status",
      "--local-config",
      localConfigPath,
      "--plist-dir",
      plistDir,
    ]);
    expect(statusHuman.code).toBe(0);
    expect(statusHuman.stdout).toContain("Custom Actions: 1 loaded");
    expect(statusHuman.stdout).toContain("1 error");

    // Removing the broken action makes validate pass again
    await unlink(brokenPath);
    const fixedRes = await runBin(["validate", "--local-config", localConfigPath, "--json"]);
    expect(fixedRes.code).toBe(0);
  });
});
