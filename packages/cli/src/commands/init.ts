import { initWorkspace, ZodError } from "@websmith/core";
import { parseCommandArgs } from "../args.js";
import { type CliIo, CliUsageError, EXIT_OK } from "../types.js";

export const INIT_HELP = `Usage: websmith init [workspace-path] [options]

Initialize a Git-tracked websmith Workspace and machine-local Local Config.

Options:
  --workspace <path>      Workspace directory (default: ~/websmith-scripts)
  --local-config <path>   Local Config path (default: ~/.config/websmith/local.json)
  --port <port>           Daemon loopback port (default: 47821)
  --scan-root <path>      Local repo scan root (repeatable)
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

export async function runInitCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandArgs(argv, {
    port: { type: "string" },
    "scan-root": { type: "string[]" },
  });

  if (parsed.global.help) {
    io.stdout(INIT_HELP);
    return EXIT_OK;
  }

  if (parsed.positionals.length > 1) {
    throw new CliUsageError("`websmith init` accepts at most one positional workspace path");
  }

  const workspacePath = parsed.global.workspace ?? parsed.positionals[0];

  let daemonPort: number | undefined;
  if (typeof parsed.flags.port === "string") {
    const num = Number(parsed.flags.port);
    if (!Number.isInteger(num) || num < 1 || num > 65535) {
      throw new CliUsageError(`Invalid --port value: ${parsed.flags.port}`);
    }
    daemonPort = num;
  }

  const scanRoots = Array.isArray(parsed.flags["scan-root"])
    ? parsed.flags["scan-root"]
    : undefined;

  let result: Awaited<ReturnType<typeof initWorkspace>>;
  try {
    result = await initWorkspace({
      workspacePath,
      localConfigPath: parsed.global.localConfig,
      daemonPort,
      scanRoots,
    });
  } catch (error) {
    if (
      error instanceof ZodError ||
      (error instanceof Error && error.message.includes("must not be inside"))
    ) {
      throw new CliUsageError(error.message);
    }
    throw error;
  }

  if (parsed.global.json) {
    io.stdout(`${JSON.stringify({ ok: true, command: "init", ...result }, null, 2)}\n`);
    return EXIT_OK;
  }

  io.stdout(`Workspace initialized: ${result.workspacePath}\n`);
  io.stdout(`Local Config: ${result.localConfigPath}\n`);
  io.stdout(`Scripts: ${result.scripts.join(", ") || "(none)"}\n`);
  return EXIT_OK;
}
