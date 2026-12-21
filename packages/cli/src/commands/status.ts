import { DEFAULT_DAEMON_PORT, resolveLocalConfigPath, tryReadLocalConfig } from "@websmith/core";
import { getLaunchAgentStatus } from "@websmith/daemon";
import { parseCommandArgs } from "../args.js";
import { probeDaemon } from "../daemon-client.js";
import { type CliIo, CliUsageError, EXIT_OK } from "../types.js";

export const STATUS_HELP = `Usage: websmith status [options]

Show overall websmith Workspace, Local Config, Daemon, and LaunchAgent status.

Options:
  --plist-dir <dir>       Override LaunchAgents directory
  --workspace <path>      Override Workspace path
  --local-config <path>   Override Local Config path
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

export async function runStatusCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandArgs(argv, {
    "plist-dir": { type: "string" },
  });

  if (parsed.global.help) {
    io.stdout(STATUS_HELP);
    return EXIT_OK;
  }

  if (parsed.positionals.length > 0) {
    throw new CliUsageError("Usage: websmith status [options]");
  }

  const plistDir =
    typeof parsed.flags["plist-dir"] === "string" ? parsed.flags["plist-dir"] : undefined;
  const localConfigPath = resolveLocalConfigPath(parsed.global.localConfig);
  const localConfig = await tryReadLocalConfig(localConfigPath);
  const port = localConfig?.daemonPort ?? DEFAULT_DAEMON_PORT;

  const [probe, launchAgent] = await Promise.all([
    probeDaemon(port, localConfig?.pairingToken),
    getLaunchAgentStatus({ plistDir, localConfigPath }),
  ]);

  const workspacePath =
    parsed.global.workspace ?? probe.status?.workspacePath ?? localConfig?.workspacePath ?? null;

  const summary = {
    ok: true,
    command: "status",
    workspacePath,
    localConfigPath,
    localConfigExists: localConfig !== null,
    daemon: {
      running: probe.running,
      url: probe.url,
      port: probe.port,
      ...(probe.version ? { version: probe.version } : {}),
      ...(probe.revision !== undefined ? { revision: probe.revision } : {}),
      ...(probe.status
        ? {
            scriptCount: probe.status.scriptCount,
            enabledScriptCount: probe.status.enabledScriptCount,
            sseClients: probe.status.sseClients,
            logCount: probe.status.logCount,
            uptimeMs: probe.status.uptimeMs,
            ...(probe.status.actions !== undefined ? { actions: probe.status.actions } : {}),
            ...(probe.status.actionErrors !== undefined
              ? { actionErrors: probe.status.actionErrors }
              : {}),
          }
        : {}),
    },
    launchAgent,
  };

  if (parsed.global.json) {
    io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
    return EXIT_OK;
  }

  io.stdout(`Workspace: ${workspacePath ?? "(not configured)"}\n`);
  io.stdout(`Local Config: ${localConfigPath}${localConfig ? "" : " (missing)"}\n`);
  io.stdout(
    `Daemon: ${probe.running ? `running at ${probe.url} (revision ${probe.revision ?? 0})` : `stopped (${probe.url})`}\n`,
  );
  if (probe.status) {
    io.stdout(
      `Scripts: ${probe.status.enabledScriptCount}/${probe.status.scriptCount} enabled | SSE clients: ${probe.status.sseClients} | Logs: ${probe.status.logCount}\n`,
    );
    const actionCount = probe.status.actions?.length ?? 0;
    const actionErrorCount = probe.status.actionErrors?.length ?? 0;
    if (actionCount > 0 || actionErrorCount > 0) {
      io.stdout(
        `Custom Actions: ${actionCount} loaded${actionErrorCount > 0 ? ` (${actionErrorCount} error${actionErrorCount === 1 ? "" : "s"})` : ""}\n`,
      );
    }
  }
  io.stdout(
    `LaunchAgent: ${launchAgent.installed ? "installed" : "not installed"}${launchAgent.loaded ? " (loaded)" : ""}\n`,
  );
  return EXIT_OK;
}
