import { ScriptIdSchema } from "@websmith/core";
import { parseCommandArgs } from "../args.js";
import { type DaemonToggleResponse, requestDaemon, requireLocalConfig } from "../daemon-client.js";
import { type CliIo, CliUsageError, EXIT_OK } from "../types.js";

export const TOGGLE_HELP = `Usage: websmith toggle <script-id> [--on | --off] [options]

Enable, disable, or flip a Script's enabled state through the Daemon.

Options:
  --on                    Explicitly enable the Script
  --off                   Explicitly disable the Script
  --workspace <path>      Override Workspace path
  --local-config <path>   Override Local Config path
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

export async function runToggleCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandArgs(argv, {
    on: { type: "boolean" },
    off: { type: "boolean" },
  });

  if (parsed.global.help) {
    io.stdout(TOGGLE_HELP);
    return EXIT_OK;
  }

  if (parsed.positionals.length !== 1) {
    throw new CliUsageError("Usage: websmith toggle <script-id> [--on | --off]");
  }

  const rawId = parsed.positionals[0] ?? "";
  const parsedId = ScriptIdSchema.safeParse(rawId);
  if (!parsedId.success) {
    throw new CliUsageError(`Invalid script id "${rawId}"`);
  }

  const turnOn = parsed.flags.on === true;
  const turnOff = parsed.flags.off === true;
  if (turnOn && turnOff) {
    throw new CliUsageError("Cannot specify both --on and --off");
  }

  const payload = turnOn ? { enabled: true } : turnOff ? { enabled: false } : {};
  const { config } = await requireLocalConfig(parsed.global.localConfig);

  const response = await requestDaemon<DaemonToggleResponse>(
    config,
    "POST",
    `/api/scripts/${encodeURIComponent(parsedId.data)}/toggle`,
    payload,
  );

  if (parsed.global.json) {
    io.stdout(`${JSON.stringify({ ...response, command: "toggle" }, null, 2)}\n`);
    return EXIT_OK;
  }

  io.stdout(
    `Script ${response.id} is now ${response.enabled ? "enabled" : "disabled"} (revision ${response.revision})\n`,
  );
  return EXIT_OK;
}
