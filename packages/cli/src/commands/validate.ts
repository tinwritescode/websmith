import { validateWorkspace } from "@websmith/core";
import { parseCommandArgs } from "../args.js";
import { type CliIo, CliUsageError, EXIT_OK, EXIT_USAGE_ERROR } from "../types.js";
import { resolveWorkspacePath } from "../workspace-resolution.js";

export const VALIDATE_HELP = `Usage: websmith validate [script-id] [options]

Validate Workspace config.json and Script Manifests.

Options:
  --workspace <path>      Workspace directory
  --local-config <path>   Local Config path
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

export async function runValidateCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandArgs(argv);

  if (parsed.global.help) {
    io.stdout(VALIDATE_HELP);
    return EXIT_OK;
  }

  if (parsed.positionals.length > 1) {
    throw new CliUsageError("Usage: websmith validate [script-id] [options]");
  }

  const scriptId = parsed.positionals[0];
  const workspacePath = await resolveWorkspacePath(parsed.global, io.cwd());
  const validation = await validateWorkspace(workspacePath, { scriptId });

  const payload = {
    ok: validation.valid,
    command: "validate" as const,
    workspacePath: validation.workspacePath,
    valid: validation.valid,
    configValid: validation.configValid,
    scriptCount: validation.scriptCount,
    scripts: validation.scripts.map((s) => ({
      id: s.id,
      name: s.manifest.name,
      version: s.manifest.version,
      enabled: s.manifest.enabled,
      entryPath: s.entryPath,
    })),
    errors: validation.errors,
  };

  if (parsed.global.json) {
    io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
    return validation.valid ? EXIT_OK : EXIT_USAGE_ERROR;
  }

  if (validation.valid) {
    io.stdout(
      `Workspace valid (${validation.scriptCount} script${validation.scriptCount === 1 ? "" : "s"}): ${validation.workspacePath}\n`,
    );
    return EXIT_OK;
  }

  io.stderr(`Validation failed with ${validation.errors.length} error(s):\n`);
  for (const issue of validation.errors) {
    const loc = [issue.scriptId, issue.path].filter(Boolean).join(":");
    io.stderr(`  - [${issue.scope}${loc ? ` ${loc}` : ""}] ${issue.message}\n`);
  }
  return EXIT_USAGE_ERROR;
}
