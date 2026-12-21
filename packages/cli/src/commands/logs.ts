import { LogLevelSchema, ScriptIdSchema } from "@websmith/core";
import { parseCommandArgs } from "../args.js";
import { type DaemonLogsResponse, requestDaemon, requireLocalConfig } from "../daemon-client.js";
import { type CliIo, CliUsageError, EXIT_OK } from "../types.js";

export const LOGS_HELP = `Usage: websmith logs [options]

Fetch recent Script runtime logs and errors buffered by the Daemon.

Options:
  --script <id>           Filter logs by Script ID
  --level <level>         Filter by level (debug, info, warn, error)
  --limit <N>             Return at most the N most recent matching entries
  --local-config <path>   Override Local Config path
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

export async function runLogsCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandArgs(argv, {
    script: { type: "string" },
    level: { type: "string" },
    limit: { type: "string" },
  });

  if (parsed.global.help) {
    io.stdout(LOGS_HELP);
    return EXIT_OK;
  }

  if (parsed.positionals.length > 0) {
    throw new CliUsageError("Usage: websmith logs [--script <id>] [--level <level>] [--limit <N>]");
  }

  const params = new URLSearchParams();

  if (typeof parsed.flags.script === "string") {
    const idCheck = ScriptIdSchema.safeParse(parsed.flags.script);
    if (!idCheck.success) {
      throw new CliUsageError(`Invalid --script value "${parsed.flags.script}"`);
    }
    params.set("scriptId", idCheck.data);
  }

  if (typeof parsed.flags.level === "string") {
    const levelCheck = LogLevelSchema.safeParse(parsed.flags.level);
    if (!levelCheck.success) {
      throw new CliUsageError(
        `Invalid --level value "${parsed.flags.level}" (expected debug, info, warn, or error)`,
      );
    }
    params.set("level", levelCheck.data);
  }

  if (typeof parsed.flags.limit === "string") {
    const limitNum = Number(parsed.flags.limit);
    if (!Number.isInteger(limitNum) || limitNum < 1) {
      throw new CliUsageError(
        `Invalid --limit value "${parsed.flags.limit}" (expected positive integer)`,
      );
    }
    params.set("limit", String(limitNum));
  }

  const { config } = await requireLocalConfig(parsed.global.localConfig);
  const query = params.toString();
  const route = query.length > 0 ? `/api/logs?${query}` : "/api/logs";
  const response = await requestDaemon<DaemonLogsResponse>(config, "GET", route);

  if (parsed.global.json) {
    io.stdout(`${JSON.stringify({ ...response, command: "logs" }, null, 2)}\n`);
    return EXIT_OK;
  }

  if (response.entries.length === 0) {
    io.stdout("No logs found.\n");
    return EXIT_OK;
  }

  for (const entry of response.entries) {
    const urlPart = entry.url ? ` (${entry.url})` : "";
    io.stdout(
      `${entry.timestamp} [${entry.level.toUpperCase()}] [${entry.scriptId}]${urlPart} ${entry.message}\n`,
    );
    if (entry.stack) {
      io.stdout(`${entry.stack}\n`);
    }
  }
  return EXIT_OK;
}
