import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_DAEMON_PORT, resolveLocalConfigPath, tryReadLocalConfig } from "@websmith/core";
import {
  createDaemon,
  getLaunchAgentStatus,
  installLaunchAgent,
  uninstallLaunchAgent,
} from "@websmith/daemon";
import { parseCommandArgs } from "../args.js";
import { probeDaemon, requireLocalConfig } from "../daemon-client.js";
import { type CliIo, CliUsageError, EXIT_OK } from "../types.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLI_BIN_PATH = path.resolve(THIS_DIR, "../bin.js");

export const DAEMON_HELP = `Usage: websmith daemon <subcommand> [options]

Manage the local loopback Daemon and macOS LaunchAgent.

Subcommands:
  start       Start the local loopback Daemon in the foreground
  status      Show Daemon reachability and LaunchAgent status
  install     Install macOS LaunchAgent plist for the Daemon
  uninstall   Remove macOS LaunchAgent plist for the Daemon

Options:
  --port <port>           Daemon loopback port (0..65535 for start, 1..65535 for install)
  --plist-dir <dir>       Override LaunchAgents directory (for testing/isolation)
  --workspace <path>      Override Workspace path
  --local-config <path>   Override Local Config path
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

function parsePortFlag(raw: string, allowZero: boolean): number {
  const parsed = Number(raw);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(parsed) || parsed < min || parsed > 65535) {
    throw new CliUsageError(
      `Invalid --port value "${raw}" (expected integer between ${min} and 65535)`,
    );
  }
  return parsed;
}

export async function runDaemonCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandArgs(argv, {
    port: { type: "string" },
    "plist-dir": { type: "string" },
  });

  if (parsed.global.help || parsed.positionals.length === 0) {
    io.stdout(DAEMON_HELP);
    return EXIT_OK;
  }

  const subcommand = parsed.positionals[0];
  if (parsed.positionals.length > 1) {
    throw new CliUsageError(`Unexpected arguments for \`websmith daemon ${subcommand}\``);
  }

  const plistDir =
    typeof parsed.flags["plist-dir"] === "string" ? parsed.flags["plist-dir"] : undefined;

  if (subcommand === "start") {
    const { localConfigPath, config } = await requireLocalConfig(parsed.global.localConfig);
    const port =
      typeof parsed.flags.port === "string"
        ? parsePortFlag(parsed.flags.port, true)
        : config.daemonPort;

    const daemon = await createDaemon({
      port,
      localConfigPath,
      workspacePath: parsed.global.workspace ?? config.workspacePath,
      pairingToken: config.pairingToken,
    });

    const address = await daemon.start();
    if (parsed.global.json) {
      io.stdout(
        `${JSON.stringify({
          ok: true,
          command: "daemon start",
          host: address.host,
          port: address.port,
          url: address.url,
          revision: daemon.getRevision(),
          workspacePath: daemon.workspacePath,
          localConfigPath: daemon.localConfigPath,
        })}\n`,
      );
    } else {
      io.stdout(
        `Daemon listening on ${address.url} (revision ${daemon.getRevision()}, workspace ${daemon.workspacePath})\n`,
      );
    }

    await new Promise<void>((resolve) => {
      let stopping = false;
      const shutdown = () => {
        if (stopping) {
          return;
        }
        stopping = true;
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        void daemon.stop().finally(() => resolve());
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });

    return EXIT_OK;
  }

  if (subcommand === "status") {
    const localConfigPath = resolveLocalConfigPath(parsed.global.localConfig);
    const localConfig = await tryReadLocalConfig(localConfigPath);
    const port = localConfig?.daemonPort ?? DEFAULT_DAEMON_PORT;
    const [probe, launchAgent] = await Promise.all([
      probeDaemon(port, localConfig?.pairingToken),
      getLaunchAgentStatus({ plistDir, localConfigPath }),
    ]);

    const result = {
      ok: true,
      command: "daemon status",
      running: probe.running,
      url: probe.url,
      port: probe.port,
      ...(probe.version ? { version: probe.version } : {}),
      ...(probe.revision !== undefined ? { revision: probe.revision } : {}),
      ...(probe.status
        ? {
            workspacePath: probe.status.workspacePath,
            scriptCount: probe.status.scriptCount,
            enabledScriptCount: probe.status.enabledScriptCount,
            sseClients: probe.status.sseClients,
            logCount: probe.status.logCount,
            uptimeMs: probe.status.uptimeMs,
          }
        : {}),
      launchAgent,
    };

    if (parsed.global.json) {
      io.stdout(`${JSON.stringify(result, null, 2)}\n`);
      return EXIT_OK;
    }

    io.stdout(
      `Daemon: ${probe.running ? `running at ${probe.url} (revision ${probe.revision ?? 0})` : `stopped (expected ${probe.url})`}\n`,
    );
    if (probe.status) {
      io.stdout(
        `Scripts: ${probe.status.enabledScriptCount}/${probe.status.scriptCount} enabled | SSE clients: ${probe.status.sseClients} | Logs buffered: ${probe.status.logCount}\n`,
      );
    }
    io.stdout(
      `LaunchAgent: ${launchAgent.installed ? "installed" : "not installed"}${launchAgent.loaded ? " (loaded)" : ""} (${launchAgent.plistPath})\n`,
    );
    return EXIT_OK;
  }

  if (subcommand === "install") {
    const localConfigPath = resolveLocalConfigPath(parsed.global.localConfig);
    const port =
      typeof parsed.flags.port === "string" ? parsePortFlag(parsed.flags.port, false) : undefined;

    const installed = await installLaunchAgent({
      plistDir,
      localConfigPath,
      cliBinPath: DEFAULT_CLI_BIN_PATH,
      port,
    });

    if (parsed.global.json) {
      io.stdout(
        `${JSON.stringify({ ok: true, command: "daemon install", ...installed }, null, 2)}\n`,
      );
      return EXIT_OK;
    }

    io.stdout(`Installed LaunchAgent plist: ${installed.plistPath}\n`);
    if (installed.launchctlSkipped) {
      io.stdout("Skipped launchctl bootstrap (non-default plist directory or non-macOS host).\n");
    } else {
      io.stdout(`Loaded LaunchAgent: ${installed.label}\n`);
    }
    return EXIT_OK;
  }

  if (subcommand === "uninstall") {
    const uninstalled = await uninstallLaunchAgent({ plistDir });

    if (parsed.global.json) {
      io.stdout(
        `${JSON.stringify({ ok: true, command: "daemon uninstall", ...uninstalled }, null, 2)}\n`,
      );
      return EXIT_OK;
    }

    if (uninstalled.removed) {
      io.stdout(`Removed LaunchAgent plist: ${uninstalled.plistPath}\n`);
    } else {
      io.stdout(`LaunchAgent plist was not installed: ${uninstalled.plistPath}\n`);
    }
    return EXIT_OK;
  }

  throw new CliUsageError(
    `Unknown daemon subcommand "${subcommand}". Expected start, status, install, or uninstall.`,
  );
}
