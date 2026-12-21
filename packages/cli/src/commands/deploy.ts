import { ScriptIdSchema } from "@websmith/core";
import { parseCommandArgs } from "../args.js";
import { type DaemonDeployResponse, requestDaemon, requireLocalConfig } from "../daemon-client.js";
import { type CliIo, CliUsageError, EXIT_OK } from "../types.js";

export const DEPLOY_HELP = `Usage: websmith deploy [script-id] [options]

Re-validate, re-bundle, and push live Script updates through the Daemon.

Options:
  --reload                Ask the Extension to reload matching open tabs
  --workspace <path>      Override Workspace path
  --local-config <path>   Override Local Config path
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

export async function runDeployCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandArgs(argv, {
    reload: { type: "boolean" },
  });

  if (parsed.global.help) {
    io.stdout(DEPLOY_HELP);
    return EXIT_OK;
  }

  if (parsed.positionals.length > 1) {
    throw new CliUsageError("Usage: websmith deploy [script-id] [--reload]");
  }

  const rawScriptId = parsed.positionals[0];
  let scriptId: string | undefined;
  if (rawScriptId !== undefined) {
    const idCheck = ScriptIdSchema.safeParse(rawScriptId);
    if (!idCheck.success) {
      throw new CliUsageError(`Invalid script id "${rawScriptId}"`);
    }
    scriptId = idCheck.data;
  }

  const reload = parsed.flags.reload === true;
  const { config } = await requireLocalConfig(parsed.global.localConfig);

  const response = await requestDaemon<DaemonDeployResponse>(config, "POST", "/api/deploy", {
    reload,
    ...(scriptId ? { scriptId } : {}),
  });

  if (parsed.global.json) {
    io.stdout(`${JSON.stringify({ ...response, command: "deploy" }, null, 2)}\n`);
    return EXIT_OK;
  }

  const names = response.scripts.map((s) => s.id).join(", ") || "(none)";
  io.stdout(
    `Deployed ${response.scripts.length} script(s) [revision ${response.revision}, reload=${response.reload}]: ${names}\n`,
  );
  return EXIT_OK;
}
