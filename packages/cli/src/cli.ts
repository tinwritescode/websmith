import { extractCommand } from "./args.js";
import { runBuildCommand } from "./commands/build.js";
import { runInitCommand } from "./commands/init.js";
import { runNewCommand } from "./commands/new.js";
import { runValidateCommand } from "./commands/validate.js";
import {
  CLI_VERSION,
  CliError,
  type CliIo,
  CliUsageError,
  DEFAULT_CLI_IO,
  EXIT_OK,
  EXIT_RUNTIME_ERROR,
} from "./types.js";

export const MAIN_HELP = `websmith v${CLI_VERSION} — Agent-friendly multi-browser web script platform

Usage: websmith <command> [options]

Commands:
  init [path]          Initialize a Git-tracked Workspace and Local Config
  new <id>             Scaffold a new Script folder
  validate [id]        Validate Workspace config and Script Manifests
  build [id]           Bundle one or all Workspace Scripts via esbuild

Global Options:
  --workspace <path>      Override Workspace path
  --local-config <path>   Override Local Config path
  --json                  Output machine-readable JSON
  -h, --help              Show help
  -v, --version           Show version
`;

type CommandHandler = (argv: readonly string[], io: CliIo) => Promise<number>;

const COMMANDS: Record<string, CommandHandler> = {
  init: runInitCommand,
  new: runNewCommand,
  validate: runValidateCommand,
  build: runBuildCommand,
};

function hasJsonFlag(argv: readonly string[]): boolean {
  return argv.includes("--json");
}

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_CLI_IO): Promise<number> {
  const jsonMode = hasJsonFlag(argv);
  const { command, rest } = extractCommand(argv);

  try {
    if (!command) {
      if (rest.includes("--version") || rest.includes("-v")) {
        if (jsonMode) {
          io.stdout(`${JSON.stringify({ ok: true, version: CLI_VERSION })}\n`);
        } else {
          io.stdout(`${CLI_VERSION}\n`);
        }
        return EXIT_OK;
      }

      if (rest.length === 0 || rest.includes("--help") || rest.includes("-h")) {
        io.stdout(MAIN_HELP);
        return EXIT_OK;
      }

      throw new CliUsageError(`Unknown arguments: ${rest.join(" ")}`);
    }

    const handler = COMMANDS[command];
    if (!handler) {
      throw new CliUsageError(
        `Unknown command "${command}". Run \`websmith --help\` to see available commands.`,
      );
    }

    return await handler(rest, io);
  } catch (error) {
    if (error instanceof CliError) {
      if (jsonMode) {
        io.stdout(
          `${JSON.stringify(
            {
              ok: false,
              ...(command ? { command } : {}),
              code: error.code,
              error: error.message,
              ...(error.details ?? {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        io.stderr(`Error: ${error.message}\n`);
      }
      return error.exitCode;
    }

    const message = error instanceof Error ? error.message : String(error);
    if (jsonMode) {
      io.stdout(
        `${JSON.stringify(
          {
            ok: false,
            ...(command ? { command } : {}),
            code: "RUNTIME_ERROR",
            error: message,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.stderr(`Error: ${message}\n`);
    }
    return EXIT_RUNTIME_ERROR;
  }
}
