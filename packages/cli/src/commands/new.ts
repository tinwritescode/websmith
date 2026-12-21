import { type CapabilityId, formatZodError, scaffoldScript, ZodError } from "@websmith/core";
import { parseCommandArgs } from "../args.js";
import { type CliIo, CliUsageError, CliValidationError, EXIT_OK } from "../types.js";
import { resolveWorkspacePath } from "../workspace-resolution.js";

export const NEW_HELP = `Usage: websmith new <script-id> [options]

Scaffold a new Script folder with manifest.json and TypeScript entry point.

Options:
  --name <name>           Display name for the Script
  --match <pattern>       WebExtension URL match pattern (repeatable, default: https://example.com/*)
  --capability <id>       Allowed Capability ID (repeatable)
  --description <text>    Optional Script description
  --entry <file>          Entry file relative to script folder (default: index.ts)
  --workspace <path>      Workspace directory
  --local-config <path>   Local Config path
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

export async function runNewCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandArgs(argv, {
    name: { type: "string" },
    match: { type: "string[]" },
    capability: { type: "string[]" },
    description: { type: "string" },
    entry: { type: "string" },
  });

  if (parsed.global.help) {
    io.stdout(NEW_HELP);
    return EXIT_OK;
  }

  const id = parsed.positionals[0];
  if (!id || parsed.positionals.length > 1) {
    throw new CliUsageError("Usage: websmith new <script-id> [options]");
  }

  const workspacePath = await resolveWorkspacePath(parsed.global, io.cwd());

  const matches = Array.isArray(parsed.flags.match) ? parsed.flags.match : undefined;
  const capabilities = Array.isArray(parsed.flags.capability)
    ? (parsed.flags.capability as CapabilityId[])
    : undefined;

  let result: Awaited<ReturnType<typeof scaffoldScript>>;
  try {
    result = await scaffoldScript({
      workspacePath,
      id,
      name: typeof parsed.flags.name === "string" ? parsed.flags.name : undefined,
      matches,
      capabilities,
      description:
        typeof parsed.flags.description === "string" ? parsed.flags.description : undefined,
      entry: typeof parsed.flags.entry === "string" ? parsed.flags.entry : undefined,
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const issues = formatZodError(error);
      throw new CliValidationError(issues.map((i) => `${i.path}: ${i.message}`).join("; "), {
        issues,
      });
    }
    if (error instanceof Error && error.message.includes("already exists")) {
      throw new CliUsageError(error.message);
    }
    throw error;
  }

  if (parsed.global.json) {
    io.stdout(`${JSON.stringify({ ok: true, command: "new", ...result }, null, 2)}\n`);
    return EXIT_OK;
  }

  io.stdout(`Created script "${result.id}" at ${result.scriptDir}\n`);
  io.stdout(`  Manifest: ${result.manifestPath}\n`);
  io.stdout(`  Entry:    ${result.entryPath}\n`);
  return EXIT_OK;
}
