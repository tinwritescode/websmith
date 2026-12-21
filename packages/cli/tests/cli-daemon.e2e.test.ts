import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { initWorkspace, readLocalConfig, scaffoldScript, writeLocalConfig } from "@websmith/core";
import { createDaemon, type DaemonInstance, LAUNCH_AGENT_LABEL } from "@websmith/daemon";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(THIS_DIR, "../dist/bin.js");

const tempDirs: string[] = [];
const runningDaemons: DaemonInstance[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "websmith-cli-daemon-e2e-"));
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

afterEach(async () => {
  for (const daemon of runningDaemons.splice(0)) {
    await daemon.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("websmith CLI Daemon, Deploy, Toggle, List, Logs, and Status end-to-end", () => {
  it("runs deploy, deploy --reload, list, toggle, logs, status, and daemon status against a live loopback Daemon", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "ws");
    const localConfigPath = path.join(root, "cfg", "local.json");
    const plistDir = path.join(root, "LaunchAgents");

    await initWorkspace({ workspacePath, localConfigPath });
    await scaffoldScript({
      workspacePath,
      id: "demo-banner",
      matches: ["https://example.com/*"],
    });

    const daemon = await createDaemon({
      port: 0,
      localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();

    // Update Local Config with the ephemeral bound port so the real CLI targets this Daemon
    const localConfig = await readLocalConfig(localConfigPath);
    await writeLocalConfig({ ...localConfig, daemonPort: addr.port }, localConfigPath);

    // 1. list (--json and human)
    const listJsonRes = await runBin(["list", "--local-config", localConfigPath, "--json"]);
    expect(listJsonRes.code, listJsonRes.stderr || listJsonRes.stdout).toBe(0);
    const listJson = JSON.parse(listJsonRes.stdout) as {
      ok: boolean;
      command: string;
      scripts: Array<{ id: string; enabled: boolean }>;
    };
    expect(listJson.ok).toBe(true);
    expect(listJson.command).toBe("list");
    expect(listJson.scripts.map((s) => s.id)).toEqual(["demo-banner", "github-launcher"]);

    const listHumanRes = await runBin(["list", "--local-config", localConfigPath]);
    expect(listHumanRes.code).toBe(0);
    expect(listHumanRes.stdout).toContain("demo-banner");
    expect(listHumanRes.stdout).toContain("github-launcher");

    // 2. deploy & deploy --reload
    await writeFile(
      path.join(workspacePath, "scripts", "demo-banner", "index.ts"),
      `console.log("updated-from-cli");\n`,
      "utf8",
    );

    const deployRes = await runBin(["deploy", "--local-config", localConfigPath, "--json"]);
    expect(deployRes.code, deployRes.stderr || deployRes.stdout).toBe(0);
    expect(JSON.parse(deployRes.stdout)).toMatchObject({
      ok: true,
      command: "deploy",
      reload: false,
      revision: 2,
    });

    const deployReloadRes = await runBin([
      "deploy",
      "--reload",
      "demo-banner",
      "--local-config",
      localConfigPath,
    ]);
    expect(deployReloadRes.code, deployReloadRes.stderr || deployReloadRes.stdout).toBe(0);
    expect(deployReloadRes.stdout).toContain("demo-banner");
    expect(deployReloadRes.stdout).toContain("reload");

    // 3. toggle --off, toggle --on, flip, and invalid --on --off
    const toggleOff = await runBin([
      "toggle",
      "demo-banner",
      "--off",
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(toggleOff.code, toggleOff.stderr || toggleOff.stdout).toBe(0);
    expect(JSON.parse(toggleOff.stdout)).toMatchObject({
      ok: true,
      command: "toggle",
      id: "demo-banner",
      enabled: false,
    });

    const toggleOnHuman = await runBin([
      "toggle",
      "demo-banner",
      "--on",
      "--local-config",
      localConfigPath,
    ]);
    expect(toggleOnHuman.code).toBe(0);
    expect(toggleOnHuman.stdout).toContain("enabled");

    const toggleConflict = await runBin([
      "toggle",
      "demo-banner",
      "--on",
      "--off",
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(toggleConflict.code).toBe(2);

    // 4. logs filtering (human & --json)
    const authHeaders = {
      Authorization: `Bearer ${localConfig.pairingToken}`,
      "Content-Type": "application/json",
    };
    await fetch(`${addr.url}/api/logs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        entries: [
          { scriptId: "demo-banner", level: "info", message: "banner mounted" },
          { scriptId: "demo-banner", level: "error", message: "banner boom" },
          { scriptId: "github-launcher", level: "error", message: "launcher boom" },
        ],
      }),
    });

    const logsJsonRes = await runBin([
      "logs",
      "--script",
      "demo-banner",
      "--level",
      "error",
      "--limit",
      "5",
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(logsJsonRes.code, logsJsonRes.stderr || logsJsonRes.stdout).toBe(0);
    const logsJson = JSON.parse(logsJsonRes.stdout) as {
      ok: boolean;
      command: string;
      entries: Array<{ scriptId: string; level: string; message: string }>;
    };
    expect(logsJson.ok).toBe(true);
    expect(logsJson.entries).toHaveLength(1);
    expect(logsJson.entries[0]?.message).toBe("banner boom");

    const logsHumanRes = await runBin(["logs", "--limit", "2", "--local-config", localConfigPath]);
    expect(logsHumanRes.code).toBe(0);
    expect(logsHumanRes.stdout).toContain("banner boom");
    expect(logsHumanRes.stdout).toContain("launcher boom");

    const badLogsLimit = await runBin([
      "logs",
      "--limit",
      "not-a-number",
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(badLogsLimit.code).toBe(2);

    // 5. status & daemon status (never leak Pairing Token)
    const statusJsonRes = await runBin([
      "status",
      "--local-config",
      localConfigPath,
      "--plist-dir",
      plistDir,
      "--json",
    ]);
    expect(statusJsonRes.code, statusJsonRes.stderr || statusJsonRes.stdout).toBe(0);
    expect(statusJsonRes.stdout).not.toContain(localConfig.pairingToken);
    expect(JSON.parse(statusJsonRes.stdout)).toMatchObject({
      ok: true,
      command: "status",
      daemon: {
        running: true,
        port: addr.port,
      },
    });

    const statusHumanRes = await runBin([
      "status",
      "--local-config",
      localConfigPath,
      "--plist-dir",
      plistDir,
    ]);
    expect(statusHumanRes.code).toBe(0);
    expect(statusHumanRes.stdout).not.toContain(localConfig.pairingToken);
    expect(statusHumanRes.stdout).toContain("running");

    const daemonStatusRes = await runBin([
      "daemon",
      "status",
      "--local-config",
      localConfigPath,
      "--plist-dir",
      plistDir,
      "--json",
    ]);
    expect(daemonStatusRes.code).toBe(0);
    expect(daemonStatusRes.stdout).not.toContain(localConfig.pairingToken);
    expect(JSON.parse(daemonStatusRes.stdout)).toMatchObject({
      ok: true,
      command: "daemon status",
      running: true,
      port: addr.port,
    });
  });

  it("manages LaunchAgent plist via daemon install, daemon status, and daemon uninstall in a temp dir", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "ws");
    const localConfigPath = path.join(root, "cfg", "local.json");
    const plistDir = path.join(root, "LaunchAgents");

    await initWorkspace({ workspacePath, localConfigPath });

    // Install
    const installJsonRes = await runBin([
      "daemon",
      "install",
      "--plist-dir",
      plistDir,
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(installJsonRes.code, installJsonRes.stderr || installJsonRes.stdout).toBe(0);
    const installJson = JSON.parse(installJsonRes.stdout) as {
      ok: boolean;
      command: string;
      plistPath: string;
      launchctlSkipped: boolean;
    };
    expect(installJson.ok).toBe(true);
    expect(installJson.plistPath).toBe(path.join(plistDir, `${LAUNCH_AGENT_LABEL}.plist`));
    expect(installJson.launchctlSkipped).toBe(true);

    const plistContent = await readFile(installJson.plistPath, "utf8");
    expect(plistContent).toContain(LAUNCH_AGENT_LABEL);
    expect(plistContent).toContain(localConfigPath);

    // Status reflects installed plist and stopped daemon
    const statusRes = await runBin([
      "daemon",
      "status",
      "--plist-dir",
      plistDir,
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(statusRes.code).toBe(0);
    expect(JSON.parse(statusRes.stdout)).toMatchObject({
      ok: true,
      running: false,
      launchAgent: {
        installed: true,
        plistPath: installJson.plistPath,
      },
    });

    // Uninstall
    const uninstallHumanRes = await runBin([
      "daemon",
      "uninstall",
      "--plist-dir",
      plistDir,
      "--local-config",
      localConfigPath,
    ]);
    expect(uninstallHumanRes.code, uninstallHumanRes.stderr || uninstallHumanRes.stdout).toBe(0);
    expect(uninstallHumanRes.stdout).toContain("Removed");
    await expect(access(installJson.plistPath)).rejects.toThrow();
  });

  it("starts a live loopback Daemon via `websmith daemon start --port 0` and stops cleanly on SIGTERM", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "ws");
    const localConfigPath = path.join(root, "cfg", "local.json");
    await initWorkspace({ workspacePath, localConfigPath });

    const child = spawn(
      process.execPath,
      [CLI_BIN, "daemon", "start", "--port", "0", "--local-config", localConfigPath, "--json"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    try {
      const startupLine = await new Promise<string>((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          reject(
            new Error(`Timed out waiting for daemon start. stdout=${stdout} stderr=${stderr}`),
          );
        }, 5000);

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          const newlineIdx = stdout.indexOf("\n");
          if (newlineIdx !== -1) {
            clearTimeout(timer);
            resolve(stdout.slice(0, newlineIdx));
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`daemon start exited early with code ${code}: ${stderr}`));
        });
      });

      const started = JSON.parse(startupLine) as {
        ok: boolean;
        host: string;
        port: number;
        url: string;
      };
      expect(started.ok).toBe(true);
      expect(started.host).toBe("127.0.0.1");
      expect(started.port).toBeGreaterThan(0);

      const healthRes = await fetch(`${started.url}/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({ ok: true, port: started.port });

      const exitCode = await new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
        child.kill("SIGTERM");
      });
      expect(exitCode).toBe(0);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    }
  });
});
