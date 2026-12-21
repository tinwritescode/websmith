import { access, mkdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expandHome, LOCAL_CONFIG_ENV_VAR, resolveLocalConfigPath } from "@websmith/core";
import { createDefaultOsRunner, type OsRunner } from "./types.js";

export const LAUNCH_AGENT_LABEL = "com.websmith.daemon";
export const LAUNCH_AGENTS_DIR_ENV_VAR = "WEBSMITH_LAUNCH_AGENTS_DIR";
export const SKIP_LAUNCHCTL_ENV_VAR = "WEBSMITH_SKIP_LAUNCHCTL";

export interface BuildLaunchAgentPlistOptions {
  readonly label?: string;
  readonly nodePath: string;
  readonly cliBinPath: string;
  readonly localConfigPath: string;
  readonly port?: number;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
  readonly envPath?: string;
}

export interface InstallLaunchAgentOptions {
  readonly label?: string;
  readonly plistDir?: string;
  readonly logsDir?: string;
  readonly nodePath?: string;
  readonly cliBinPath: string;
  readonly localConfigPath?: string;
  readonly port?: number;
  readonly osRunner?: OsRunner;
  readonly skipLaunchctl?: boolean;
  readonly uid?: number;
}

export interface LaunchAgentInstallResult {
  readonly label: string;
  readonly plistPath: string;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
  readonly loaded: boolean;
  readonly launchctlSkipped: boolean;
}

export interface UninstallLaunchAgentOptions {
  readonly label?: string;
  readonly plistDir?: string;
  readonly osRunner?: OsRunner;
  readonly skipLaunchctl?: boolean;
  readonly uid?: number;
}

export interface LaunchAgentUninstallResult {
  readonly label: string;
  readonly plistPath: string;
  readonly removed: boolean;
  readonly unloaded: boolean;
  readonly launchctlSkipped: boolean;
}

export interface GetLaunchAgentStatusOptions {
  readonly label?: string;
  readonly plistDir?: string;
  readonly logsDir?: string;
  readonly localConfigPath?: string;
  readonly osRunner?: OsRunner;
  readonly skipLaunchctl?: boolean;
  readonly uid?: number;
}

export interface LaunchAgentStatus {
  readonly label: string;
  readonly plistPath: string;
  readonly installed: boolean;
  readonly loaded: boolean;
  readonly launchctlSkipped: boolean;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function defaultLaunchAgentsDir(): string {
  return path.join(os.homedir(), "Library", "LaunchAgents");
}

export function resolveLaunchAgentsDir(override?: string): string {
  if (override && override.trim().length > 0) {
    return path.resolve(expandHome(override.trim()));
  }
  const envValue = process.env[LAUNCH_AGENTS_DIR_ENV_VAR];
  if (envValue && envValue.trim().length > 0) {
    return path.resolve(expandHome(envValue.trim()));
  }
  return defaultLaunchAgentsDir();
}

function resolveLogsDir(localConfigPath: string, logsDirOverride?: string): string {
  if (logsDirOverride && logsDirOverride.trim().length > 0) {
    return path.resolve(expandHome(logsDirOverride.trim()));
  }
  return path.join(path.dirname(path.resolve(expandHome(localConfigPath))), "logs");
}

function shouldRunLaunchctl(options: {
  readonly plistDir: string;
  readonly osRunner?: OsRunner;
  readonly skipLaunchctl?: boolean;
}): boolean {
  if (options.skipLaunchctl) {
    return false;
  }
  // When caller injects an OsRunner seam, always exercise launchctl through it
  if (options.osRunner) {
    return true;
  }
  if (process.platform !== "darwin") {
    return false;
  }
  if (process.env[SKIP_LAUNCHCTL_ENV_VAR] === "1") {
    return false;
  }
  // Never invoke host launchctl when operating on an isolated/overridden plist directory
  return path.resolve(options.plistDir) === path.resolve(defaultLaunchAgentsDir());
}

function launchctlDomainTarget(uid?: number): string {
  const effectiveUid =
    uid ?? (typeof process.getuid === "function" ? process.getuid() : os.userInfo().uid);
  return `gui/${effectiveUid}`;
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function buildLaunchAgentPlist(options: BuildLaunchAgentPlistOptions): string {
  const label = options.label ?? LAUNCH_AGENT_LABEL;
  const programArgs = [
    options.nodePath,
    options.cliBinPath,
    "daemon",
    "start",
    "--local-config",
    options.localConfigPath,
  ];
  if (options.port !== undefined) {
    programArgs.push("--port", String(options.port));
  }

  const envPath =
    options.envPath ?? process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
  const programArgsXml = programArgs
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${programArgsXml}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(envPath)}</string>
    <key>${LOCAL_CONFIG_ENV_VAR}</key>
    <string>${escapeXml(options.localConfigPath)}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(options.stdoutLogPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(options.stderrLogPath)}</string>
</dict>
</plist>
`;
}

export async function installLaunchAgent(
  options: InstallLaunchAgentOptions,
): Promise<LaunchAgentInstallResult> {
  const label = options.label ?? LAUNCH_AGENT_LABEL;
  const plistDir = resolveLaunchAgentsDir(options.plistDir);
  const localConfigPath = resolveLocalConfigPath(options.localConfigPath);
  const logsDir = resolveLogsDir(localConfigPath, options.logsDir);
  const plistPath = path.join(plistDir, `${label}.plist`);
  const stdoutLogPath = path.join(logsDir, "daemon.stdout.log");
  const stderrLogPath = path.join(logsDir, "daemon.stderr.log");

  await mkdir(plistDir, { recursive: true });
  await mkdir(logsDir, { recursive: true });

  const xml = buildLaunchAgentPlist({
    label,
    nodePath: options.nodePath ?? process.execPath,
    cliBinPath: path.resolve(options.cliBinPath),
    localConfigPath,
    port: options.port,
    stdoutLogPath,
    stderrLogPath,
  });

  await writeFile(plistPath, xml, "utf8");

  const runLaunchctl = shouldRunLaunchctl({
    plistDir,
    osRunner: options.osRunner,
    skipLaunchctl: options.skipLaunchctl,
  });

  if (!runLaunchctl) {
    return {
      label,
      plistPath,
      stdoutLogPath,
      stderrLogPath,
      loaded: false,
      launchctlSkipped: true,
    };
  }

  const runner = options.osRunner ?? createDefaultOsRunner();
  const domain = launchctlDomainTarget(options.uid);
  // Best-effort bootout of any existing service before bootstrap
  await runner.exec("launchctl", ["bootout", `${domain}/${label}`]);
  const bootstrapRes = await runner.exec("launchctl", ["bootstrap", domain, plistPath]);
  if (bootstrapRes.exitCode !== 0) {
    throw new Error(
      `Failed to load LaunchAgent via launchctl bootstrap (exit ${bootstrapRes.exitCode}): ${bootstrapRes.stderr || bootstrapRes.stdout}`,
    );
  }

  return {
    label,
    plistPath,
    stdoutLogPath,
    stderrLogPath,
    loaded: true,
    launchctlSkipped: false,
  };
}

export async function uninstallLaunchAgent(
  options: UninstallLaunchAgentOptions = {},
): Promise<LaunchAgentUninstallResult> {
  const label = options.label ?? LAUNCH_AGENT_LABEL;
  const plistDir = resolveLaunchAgentsDir(options.plistDir);
  const plistPath = path.join(plistDir, `${label}.plist`);

  const runLaunchctl = shouldRunLaunchctl({
    plistDir,
    osRunner: options.osRunner,
    skipLaunchctl: options.skipLaunchctl,
  });

  let unloaded = false;
  if (runLaunchctl) {
    const runner = options.osRunner ?? createDefaultOsRunner();
    const domain = launchctlDomainTarget(options.uid);
    const bootoutRes = await runner.exec("launchctl", ["bootout", `${domain}/${label}`]);
    unloaded = bootoutRes.exitCode === 0;
  }

  let removed = false;
  if (await fileExists(plistPath)) {
    await unlink(plistPath);
    removed = true;
  }

  return {
    label,
    plistPath,
    removed,
    unloaded,
    launchctlSkipped: !runLaunchctl,
  };
}

export async function getLaunchAgentStatus(
  options: GetLaunchAgentStatusOptions = {},
): Promise<LaunchAgentStatus> {
  const label = options.label ?? LAUNCH_AGENT_LABEL;
  const plistDir = resolveLaunchAgentsDir(options.plistDir);
  const localConfigPath = resolveLocalConfigPath(options.localConfigPath);
  const logsDir = resolveLogsDir(localConfigPath, options.logsDir);
  const plistPath = path.join(plistDir, `${label}.plist`);
  const stdoutLogPath = path.join(logsDir, "daemon.stdout.log");
  const stderrLogPath = path.join(logsDir, "daemon.stderr.log");

  const installed = await fileExists(plistPath);
  const runLaunchctl = shouldRunLaunchctl({
    plistDir,
    osRunner: options.osRunner,
    skipLaunchctl: options.skipLaunchctl,
  });

  let loaded = false;
  if (runLaunchctl) {
    const runner = options.osRunner ?? createDefaultOsRunner();
    const domain = launchctlDomainTarget(options.uid);
    const printRes = await runner.exec("launchctl", ["print", `${domain}/${label}`]);
    loaded = printRes.exitCode === 0;
  }

  return {
    label,
    plistPath,
    installed,
    loaded,
    launchctlSkipped: !runLaunchctl,
    stdoutLogPath,
    stderrLogPath,
  };
}
