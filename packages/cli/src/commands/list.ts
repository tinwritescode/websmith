import path from "node:path";
import { discoverScripts, expandHome, tryReadLocalConfig } from "@websmith/core";
import { parseCommandArgs } from "../args.js";
import { type DaemonScriptsResponse, probeDaemon, requestDaemon } from "../daemon-client.js";
import { type CliIo, CliUsageError, EXIT_OK } from "../types.js";
import { resolveWorkspacePath } from "../workspace-resolution.js";

export const LIST_HELP = `Usage: websmith list [options]

List Scripts in the Workspace (enriched with live Daemon bundle state when running).

Options:
  --workspace <path>      Override Workspace path
  --local-config <path>   Override Local Config path
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

export async function runListCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandArgs(argv);

  if (parsed.global.help) {
    io.stdout(LIST_HELP);
    return EXIT_OK;
  }

  if (parsed.positionals.length > 0) {
    throw new CliUsageError("Usage: websmith list [options]");
  }

  const localConfig = await tryReadLocalConfig(parsed.global.localConfig);
  const matchesLocalWorkspace =
    !parsed.global.workspace ||
    (localConfig !== null &&
      path.resolve(expandHome(parsed.global.workspace)) ===
        path.resolve(expandHome(localConfig.workspacePath)));
  if (localConfig && matchesLocalWorkspace) {
    const probe = await probeDaemon(localConfig.daemonPort, localConfig.pairingToken);
    if (probe.running) {
      const daemonScripts = await requestDaemon<DaemonScriptsResponse>(
        localConfig,
        "GET",
        "/api/scripts",
      );
      const scripts = daemonScripts.scripts.map((s) => ({
        id: s.id,
        name: s.manifest.name,
        version: s.manifest.version,
        enabled: s.manifest.enabled,
        matches: s.manifest.matches,
        capabilities: s.manifest.capabilities,
        hash: s.hash,
        byteLength: s.byteLength,
      }));

      if (parsed.global.json) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: true,
              command: "list",
              source: "daemon",
              revision: daemonScripts.revision,
              scripts,
            },
            null,
            2,
          )}\n`,
        );
        return EXIT_OK;
      }

      if (scripts.length === 0) {
        io.stdout("No scripts found.\n");
        return EXIT_OK;
      }

      for (const script of scripts) {
        const state = script.enabled ? "enabled" : "disabled";
        io.stdout(
          `${script.id} [${state}] v${script.version} (${script.matches.join(", ")}) sha256:${script.hash.slice(0, 12)}\n`,
        );
      }
      return EXIT_OK;
    }
  }

  const workspacePath = await resolveWorkspacePath(parsed.global, io.cwd());
  const discovered = await discoverScripts(workspacePath);
  const scripts = discovered.map((s) => ({
    id: s.id,
    name: s.manifest.name,
    version: s.manifest.version,
    enabled: s.manifest.enabled,
    matches: s.manifest.matches,
    capabilities: s.manifest.capabilities,
  }));

  if (parsed.global.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: true,
          command: "list",
          source: "workspace",
          workspacePath,
          scripts,
        },
        null,
        2,
      )}\n`,
    );
    return EXIT_OK;
  }

  if (scripts.length === 0) {
    io.stdout("No scripts found.\n");
    return EXIT_OK;
  }

  for (const script of scripts) {
    const state = script.enabled ? "enabled" : "disabled";
    io.stdout(`${script.id} [${state}] v${script.version} (${script.matches.join(", ")})\n`);
  }
  return EXIT_OK;
}
