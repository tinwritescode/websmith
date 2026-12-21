import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLaunchAgentPlist,
  getLaunchAgentStatus,
  installLaunchAgent,
  LAUNCH_AGENT_LABEL,
  LAUNCH_AGENTS_DIR_ENV_VAR,
  type OsRunner,
  resolveLaunchAgentsDir,
  uninstallLaunchAgent,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "websmith-launchagent-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env[LAUNCH_AGENTS_DIR_ENV_VAR];
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("macOS LaunchAgent manager", () => {
  it("resolves plist directory from explicit override, env var, or default ~/Library/LaunchAgents", () => {
    expect(resolveLaunchAgentsDir("/tmp/custom-agents")).toBe(path.resolve("/tmp/custom-agents"));

    process.env[LAUNCH_AGENTS_DIR_ENV_VAR] = "/tmp/env-agents";
    expect(resolveLaunchAgentsDir()).toBe(path.resolve("/tmp/env-agents"));

    delete process.env[LAUNCH_AGENTS_DIR_ENV_VAR];
    expect(resolveLaunchAgentsDir()).toBe(path.join(os.homedir(), "Library", "LaunchAgents"));
  });

  it("generates a valid XML plist with escaped special characters", () => {
    const xml = buildLaunchAgentPlist({
      label: LAUNCH_AGENT_LABEL,
      nodePath: "/usr/local/bin/node",
      cliBinPath: "/path/with <special> & chars/bin.js",
      localConfigPath: "/tmp/cfg/local.json",
      port: 47821,
      stdoutLogPath: "/tmp/logs/daemon.stdout.log",
      stderrLogPath: "/tmp/logs/daemon.stderr.log",
    });

    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain("<!DOCTYPE plist");
    expect(xml).toContain(`<string>${LAUNCH_AGENT_LABEL}</string>`);
    expect(xml).toContain("<string>/path/with &lt;special&gt; &amp; chars/bin.js</string>");
    expect(xml).toContain("<string>daemon</string>");
    expect(xml).toContain("<string>start</string>");
    expect(xml).toContain("<string>--port</string>");
    expect(xml).toContain("<string>47821</string>");
    expect(xml).toContain("<key>RunAtLoad</key>");
    expect(xml).toContain("<key>KeepAlive</key>");
    expect(xml).toContain("<true/>");
  });

  it("installs, inspects status, and uninstalls plist in an isolated temp dir with injectable launchctl runner", async () => {
    const root = await makeTempDir();
    const plistDir = path.join(root, "LaunchAgents");
    const logsDir = path.join(root, "logs");
    const localConfigPath = path.join(root, "config", "local.json");

    const calls: Array<{ command: string; args: readonly string[] }> = [];
    let isLoaded = false;

    const fakeRunner: OsRunner = {
      async exec(command, args) {
        calls.push({ command, args });
        if (command === "launchctl" && args[0] === "bootstrap") {
          isLoaded = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (command === "launchctl" && args[0] === "bootout") {
          isLoaded = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (command === "launchctl" && args[0] === "print") {
          return isLoaded
            ? { exitCode: 0, stdout: "state = running", stderr: "" }
            : { exitCode: 113, stdout: "", stderr: "Could not find service" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    // Before install
    const before = await getLaunchAgentStatus({
      plistDir,
      localConfigPath,
      osRunner: fakeRunner,
    });
    expect(before.installed).toBe(false);
    expect(before.loaded).toBe(false);

    // Install
    const installed = await installLaunchAgent({
      plistDir,
      logsDir,
      nodePath: process.execPath,
      cliBinPath: "/opt/websmith/bin.js",
      localConfigPath,
      port: 47821,
      osRunner: fakeRunner,
    });
    expect(installed.label).toBe(LAUNCH_AGENT_LABEL);
    expect(installed.plistPath).toBe(path.join(plistDir, `${LAUNCH_AGENT_LABEL}.plist`));
    expect(installed.loaded).toBe(true);
    expect(installed.launchctlSkipped).toBe(false);

    const writtenXml = await readFile(installed.plistPath, "utf8");
    expect(writtenXml).toContain(LAUNCH_AGENT_LABEL);
    expect(writtenXml).toContain("/opt/websmith/bin.js");
    expect(calls.some((c) => c.command === "launchctl" && c.args[0] === "bootstrap")).toBe(true);

    // Status after install
    const afterInstall = await getLaunchAgentStatus({
      plistDir,
      localConfigPath,
      osRunner: fakeRunner,
    });
    expect(afterInstall.installed).toBe(true);
    expect(afterInstall.loaded).toBe(true);

    // Uninstall
    const uninstalled = await uninstallLaunchAgent({
      plistDir,
      osRunner: fakeRunner,
    });
    expect(uninstalled.removed).toBe(true);
    expect(uninstalled.plistPath).toBe(installed.plistPath);
    await expect(access(installed.plistPath)).rejects.toThrow();

    // Uninstall is idempotent
    const uninstallAgain = await uninstallLaunchAgent({
      plistDir,
      osRunner: fakeRunner,
    });
    expect(uninstallAgain.removed).toBe(false);

    // Status after uninstall
    const afterUninstall = await getLaunchAgentStatus({
      plistDir,
      localConfigPath,
      osRunner: fakeRunner,
    });
    expect(afterUninstall.installed).toBe(false);
    expect(afterUninstall.loaded).toBe(false);
  });

  it("skips host launchctl when plistDir is overridden without an injected OsRunner", async () => {
    const root = await makeTempDir();
    const plistDir = path.join(root, "IsolatedAgents");
    const localConfigPath = path.join(root, "config", "local.json");

    const installed = await installLaunchAgent({
      plistDir,
      nodePath: process.execPath,
      cliBinPath: "/opt/websmith/bin.js",
      localConfigPath,
    });
    expect(installed.launchctlSkipped).toBe(true);
    expect(installed.loaded).toBe(false);

    const status = await getLaunchAgentStatus({ plistDir, localConfigPath });
    expect(status.installed).toBe(true);
    expect(status.launchctlSkipped).toBe(true);

    const uninstalled = await uninstallLaunchAgent({ plistDir });
    expect(uninstalled.removed).toBe(true);
    expect(uninstalled.launchctlSkipped).toBe(true);
  });
});
