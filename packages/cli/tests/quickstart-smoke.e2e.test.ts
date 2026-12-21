import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readLocalConfig, writeLocalConfig } from "@websmith/core";
import { createDaemon, type DaemonInstance } from "@websmith/daemon";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "../../..");
const CLI_BIN = path.resolve(THIS_DIR, "../dist/bin.js");
const BUNDLED_SKILL_MD = path.resolve(THIS_DIR, "../skills/websmith/SKILL.md");
const README_MD = path.resolve(REPO_ROOT, "README.md");

const tempDirs: string[] = [];
const runningDaemons: DaemonInstance[] = [];

async function makeTempDir(prefix = "websmith-quickstart-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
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

function extractDocumentedCommands(markdown: string): {
  topLevel: Set<string>;
  daemonSubcommands: Set<string>;
  skillSubcommands: Set<string>;
} {
  const topLevel = new Set<string>();
  const daemonSubcommands = new Set<string>();
  const skillSubcommands = new Set<string>();

  // Match documented `websmith <command>` invocations on a single line (inline code or shell lines)
  const cmdRegex = /(?:^|[`$]\s*)websmith[ \t]+([a-z][a-z-]*)(?:[ \t]+([a-z|]+))?/gm;
  for (const match of markdown.matchAll(cmdRegex)) {
    const cmd = match[1];
    const sub = match[2];
    if (!cmd) {
      continue;
    }
    topLevel.add(cmd);
    if (cmd === "daemon" && sub) {
      for (const part of sub.split("|")) {
        if (/^[a-z]+$/.test(part)) {
          daemonSubcommands.add(part);
        }
      }
    }
    if (cmd === "skill" && sub) {
      for (const part of sub.split("|")) {
        if (/^[a-z]+$/.test(part)) {
          skillSubcommands.add(part);
        }
      }
    }
  }

  return { topLevel, daemonSubcommands, skillSubcommands };
}

afterEach(async () => {
  for (const daemon of runningDaemons.splice(0)) {
    await daemon.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("websmith documented quickstart end-to-end smoke test", () => {
  it("runs init -> new -> validate -> build -> deploy -> list -> toggle -> logs -> status -> skill install against a live Daemon", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "workspace");
    const localConfigPath = path.join(root, "config", "local.json");
    const plistDir = path.join(root, "LaunchAgents");
    const skillsDir = path.join(root, "skills-out");

    // 1. init
    const initRes = await runBin([
      "init",
      workspacePath,
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(initRes.code, initRes.stderr || initRes.stdout).toBe(0);
    expect(JSON.parse(initRes.stdout)).toMatchObject({
      ok: true,
      command: "init",
      workspacePath: path.resolve(workspacePath),
      localConfigPath: path.resolve(localConfigPath),
      createdWorkspaceConfig: true,
      createdStarterScript: true,
      createdLocalConfig: true,
      scripts: ["github-launcher"],
    });

    // 2. new
    const newRes = await runBin([
      "new",
      "quickstart-badge",
      "--name",
      "Quickstart Badge",
      "--match",
      "https://example.com/*",
      "--capability",
      "storage.get",
      "--capability",
      "storage.set",
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(newRes.code, newRes.stderr || newRes.stdout).toBe(0);
    expect(JSON.parse(newRes.stdout)).toMatchObject({
      ok: true,
      command: "new",
      id: "quickstart-badge",
      manifest: {
        id: "quickstart-badge",
        name: "Quickstart Badge",
        enabled: true,
        matches: ["https://example.com/*"],
        capabilities: ["storage.get", "storage.set"],
      },
    });

    // 3. validate
    const validateRes = await runBin(["validate", "--local-config", localConfigPath, "--json"]);
    expect(validateRes.code, validateRes.stderr || validateRes.stdout).toBe(0);
    expect(JSON.parse(validateRes.stdout)).toMatchObject({
      ok: true,
      command: "validate",
      valid: true,
      configValid: true,
      scriptCount: 2,
      errors: [],
    });

    // 4. build
    const buildRes = await runBin(["build", "--local-config", localConfigPath, "--json"]);
    expect(buildRes.code, buildRes.stderr || buildRes.stdout).toBe(0);
    const buildJson = JSON.parse(buildRes.stdout) as {
      ok: boolean;
      command: string;
      scripts: Array<{ id: string; hash: string; byteLength: number; outPath: string }>;
    };
    expect(buildJson.ok).toBe(true);
    expect(buildJson.command).toBe("build");
    expect(buildJson.scripts.map((s) => s.id)).toEqual(["github-launcher", "quickstart-badge"]);
    for (const bundle of buildJson.scripts) {
      expect(bundle.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(bundle.byteLength).toBeGreaterThan(0);
    }

    // Start a live loopback Daemon on 127.0.0.1:0 and point Local Config to its ephemeral port
    const daemon = await createDaemon({
      port: 0,
      localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();

    const localConfig = await readLocalConfig(localConfigPath);
    await writeLocalConfig({ ...localConfig, daemonPort: addr.port }, localConfigPath);

    // Edit Script and deploy live
    await writeFile(
      path.join(workspacePath, "scripts", "quickstart-badge", "index.ts"),
      `import { bridge } from "@websmith/bridge";\nbridge.log("info", "quickstart-badge loaded");\n`,
      "utf8",
    );

    // 5. deploy
    const deployRes = await runBin([
      "deploy",
      "quickstart-badge",
      "--reload",
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(deployRes.code, deployRes.stderr || deployRes.stdout).toBe(0);
    expect(JSON.parse(deployRes.stdout)).toMatchObject({
      ok: true,
      command: "deploy",
      reload: true,
      revision: 2,
    });

    // 6. list
    const listRes = await runBin(["list", "--local-config", localConfigPath, "--json"]);
    expect(listRes.code, listRes.stderr || listRes.stdout).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as {
      ok: boolean;
      command: string;
      source: string;
      scripts: Array<{ id: string; enabled: boolean; hash?: string }>;
    };
    expect(listJson.ok).toBe(true);
    expect(listJson.command).toBe("list");
    expect(listJson.source).toBe("daemon");
    expect(listJson.scripts.map((s) => s.id)).toEqual(["github-launcher", "quickstart-badge"]);

    // 7. toggle (--off then --on)
    const toggleOffRes = await runBin([
      "toggle",
      "quickstart-badge",
      "--off",
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(toggleOffRes.code, toggleOffRes.stderr || toggleOffRes.stdout).toBe(0);
    expect(JSON.parse(toggleOffRes.stdout)).toMatchObject({
      ok: true,
      command: "toggle",
      id: "quickstart-badge",
      enabled: false,
    });

    const toggleOnRes = await runBin([
      "toggle",
      "quickstart-badge",
      "--on",
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(toggleOnRes.code, toggleOnRes.stderr || toggleOnRes.stdout).toBe(0);
    expect(JSON.parse(toggleOnRes.stdout)).toMatchObject({
      ok: true,
      command: "toggle",
      id: "quickstart-badge",
      enabled: true,
    });

    // 8. logs (post info + error entries to the live Daemon, then read via CLI)
    const postLogsRes = await fetch(`${addr.url}/api/logs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${localConfig.pairingToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        entries: [
          {
            scriptId: "quickstart-badge",
            level: "info",
            message: "badge mounted",
            url: "https://example.com/",
          },
          {
            scriptId: "quickstart-badge",
            level: "error",
            message: "badge failed to read anchor",
            url: "https://example.com/",
            stack: "Error: anchor missing\n  at index.ts:2:1",
          },
        ],
      }),
    });
    expect(postLogsRes.status).toBe(201);

    const logsRes = await runBin([
      "logs",
      "--script",
      "quickstart-badge",
      "--level",
      "error",
      "--limit",
      "10",
      "--local-config",
      localConfigPath,
      "--json",
    ]);
    expect(logsRes.code, logsRes.stderr || logsRes.stdout).toBe(0);
    const logsJson = JSON.parse(logsRes.stdout) as {
      ok: boolean;
      command: string;
      entries: Array<{ scriptId: string; level: string; message: string; stack?: string }>;
      total: number;
    };
    expect(logsJson.ok).toBe(true);
    expect(logsJson.command).toBe("logs");
    expect(logsJson.entries).toHaveLength(1);
    expect(logsJson.entries[0]).toMatchObject({
      scriptId: "quickstart-badge",
      level: "error",
      message: "badge failed to read anchor",
    });

    // 9. status (verify Daemon running and Pairing Token is never leaked)
    const statusRes = await runBin([
      "status",
      "--local-config",
      localConfigPath,
      "--plist-dir",
      plistDir,
      "--json",
    ]);
    expect(statusRes.code, statusRes.stderr || statusRes.stdout).toBe(0);
    expect(statusRes.stdout).not.toContain(localConfig.pairingToken);
    expect(JSON.parse(statusRes.stdout)).toMatchObject({
      ok: true,
      command: "status",
      workspacePath: path.resolve(workspacePath),
      localConfigPath: path.resolve(localConfigPath),
      localConfigExists: true,
      daemon: {
        running: true,
        port: addr.port,
        scriptCount: 2,
        enabledScriptCount: 2,
      },
    });

    // 10. skill install --dir <tempDir>
    const skillRes = await runBin(["skill", "install", "--dir", skillsDir, "--json"]);
    expect(skillRes.code, skillRes.stderr || skillRes.stdout).toBe(0);
    const skillJson = JSON.parse(skillRes.stdout) as {
      ok: boolean;
      command: string;
      skillName: string;
      mode: string;
      sourcePath: string;
      installed: Array<{ target: string; targetDir: string; skillPath: string; mode: string }>;
    };
    const expectedSkillPath = path.join(skillsDir, "websmith", "SKILL.md");
    expect(skillJson).toMatchObject({
      ok: true,
      command: "skill install",
      skillName: "websmith",
      mode: "copy",
      sourcePath: BUNDLED_SKILL_MD,
      installed: [
        {
          target: "custom",
          targetDir: path.join(skillsDir, "websmith"),
          skillPath: expectedSkillPath,
          mode: "copy",
        },
      ],
    });

    const bundledContent = await readFile(BUNDLED_SKILL_MD, "utf8");
    const installedContent = await readFile(expectedSkillPath, "utf8");
    expect(installedContent).toBe(bundledContent);
    expect(installedContent).toContain("name: websmith");
    expect(installedContent).toContain("Explicit user-requested deploys only");
  });

  it("installs bundled SKILL.md for all supported agent targets using isolated temp HOME", async () => {
    const fakeHome = await makeTempDir("websmith-home-");
    const env = { HOME: fakeHome };
    const bundledContent = await readFile(BUNDLED_SKILL_MD, "utf8");

    const targets: Array<{ target: string; expectedPath: string }> = [
      {
        target: "claude",
        expectedPath: path.join(fakeHome, ".claude", "skills", "websmith", "SKILL.md"),
      },
      {
        target: "codex",
        expectedPath: path.join(fakeHome, ".codex", "skills", "websmith", "SKILL.md"),
      },
      {
        target: "antigravity",
        expectedPath: path.join(fakeHome, ".gemini", "config", "skills", "websmith", "SKILL.md"),
      },
      {
        target: "cursor",
        expectedPath: path.join(fakeHome, ".cursor", "skills", "websmith", "SKILL.md"),
      },
    ];

    for (const { target, expectedPath } of targets) {
      const res = await runBin(["skill", "install", "--target", target, "--json"], { env });
      expect(res.code, res.stderr || res.stdout).toBe(0);
      expect(JSON.parse(res.stdout)).toMatchObject({
        ok: true,
        command: "skill install",
        mode: "copy",
        installed: [{ target, skillPath: expectedPath, mode: "copy" }],
      });
      expect(await readFile(expectedPath, "utf8")).toBe(bundledContent);
    }

    // Verify --target all --link creates symlinks for every target under temp HOME
    const allLinkRes = await runBin(["skill", "install", "--target", "all", "--link", "--json"], {
      env,
    });
    expect(allLinkRes.code, allLinkRes.stderr || allLinkRes.stdout).toBe(0);
    const allLinkJson = JSON.parse(allLinkRes.stdout) as {
      ok: boolean;
      mode: string;
      installed: Array<{ target: string; skillPath: string; mode: string }>;
    };
    expect(allLinkJson.ok).toBe(true);
    expect(allLinkJson.mode).toBe("link");
    expect(allLinkJson.installed.map((i) => i.target)).toEqual([
      "claude",
      "codex",
      "antigravity",
      "cursor",
    ]);

    for (const { expectedPath } of targets) {
      const stats = await lstat(expectedPath);
      expect(stats.isSymbolicLink()).toBe(true);
      expect(await readlink(expectedPath)).toBe(BUNDLED_SKILL_MD);
    }
  });

  it("verifies every CLI subcommand documented in README.md and SKILL.md exists and succeeds on --help", async () => {
    const [readmeContent, skillContent] = await Promise.all([
      readFile(README_MD, "utf8"),
      readFile(BUNDLED_SKILL_MD, "utf8"),
    ]);

    const fromReadme = extractDocumentedCommands(readmeContent);
    const fromSkill = extractDocumentedCommands(skillContent);

    const allTopLevel = new Set([...fromReadme.topLevel, ...fromSkill.topLevel]);
    const allDaemonSubs = new Set([
      ...fromReadme.daemonSubcommands,
      ...fromSkill.daemonSubcommands,
    ]);
    const allSkillSubs = new Set([...fromReadme.skillSubcommands, ...fromSkill.skillSubcommands]);

    // Ensure docs cover every command in the platform
    for (const required of [
      "init",
      "new",
      "validate",
      "build",
      "deploy",
      "list",
      "toggle",
      "logs",
      "status",
      "daemon",
      "skill",
    ]) {
      expect(fromReadme.topLevel.has(required), `README.md missing websmith ${required}`).toBe(
        true,
      );
      expect(fromSkill.topLevel.has(required), `SKILL.md missing websmith ${required}`).toBe(true);
    }

    expect([...allDaemonSubs].sort()).toEqual(["install", "start", "status", "uninstall"]);
    expect([...allSkillSubs].sort()).toEqual(["install"]);

    // Verify every documented top-level command actually exists in the compiled CLI binary
    for (const cmd of allTopLevel) {
      const helpRes = await runBin([cmd, "--help"]);
      expect(
        helpRes.code,
        `Documented command \`websmith ${cmd} --help\` failed: ${helpRes.stderr || helpRes.stdout}`,
      ).toBe(0);
      expect(helpRes.stdout).toContain(`websmith ${cmd}`);
    }

    // Verify documented daemon and skill subcommands appear in their help output
    const daemonHelp = await runBin(["daemon", "--help"]);
    expect(daemonHelp.code).toBe(0);
    for (const sub of allDaemonSubs) {
      expect(daemonHelp.stdout).toContain(sub);
    }

    const skillHelp = await runBin(["skill", "--help"]);
    expect(skillHelp.code).toBe(0);
    for (const sub of allSkillSubs) {
      expect(skillHelp.stdout).toContain(sub);
    }
  });
});
