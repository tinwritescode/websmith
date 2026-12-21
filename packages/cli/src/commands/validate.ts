import { type ValidationIssue, validateWorkspace } from "@websmith/core";
import { validateWorkspaceActions } from "@websmith/daemon";
import { parseCommandArgs } from "../args.js";
import { type CliIo, CliUsageError, EXIT_OK, EXIT_USAGE_ERROR } from "../types.js";
import { resolveWorkspacePath } from "../workspace-resolution.js";

export const VALIDATE_HELP = `Usage: websmith validate [script-id] [options]

Validate Workspace config.json, Script Manifests, and Custom Actions.

Options:
  --workspace <path>      Workspace directory
  --local-config <path>   Local Config path
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

type ValidateCommandIssue =
  | ValidationIssue
  | {
      readonly scope: "action";
      readonly file: string;
      readonly fileName: string;
      readonly name?: string;
      readonly path?: string;
      readonly scriptId?: string;
      readonly message: string;
    };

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
  const actionValidation =
    scriptId === undefined ? await validateWorkspaceActions(workspacePath) : null;

  const actionIssues: ValidateCommandIssue[] = (actionValidation?.errors ?? []).map((err) => ({
    scope: "action" as const,
    file: err.file,
    fileName: err.fileName,
    ...(err.name ? { name: err.name } : {}),
    message: err.message,
  }));

  const allErrors: ValidateCommandIssue[] = [...validation.errors, ...actionIssues];
  const valid = validation.valid && actionIssues.length === 0;
  const actions = actionValidation?.actions ?? [];

  const payload = {
    ok: valid,
    command: "validate" as const,
    workspacePath: validation.workspacePath,
    valid,
    configValid: validation.configValid,
    scriptCount: validation.scriptCount,
    scripts: validation.scripts.map((s) => ({
      id: s.id,
      name: s.manifest.name,
      version: s.manifest.version,
      enabled: s.manifest.enabled,
      entryPath: s.entryPath,
    })),
    actionCount: actions.length,
    actions: actions.map((a) => ({
      name: a.name,
      capability: a.capability,
      ...(a.description !== undefined ? { description: a.description } : {}),
      file: a.file,
      fileName: a.fileName,
    })),
    errors: allErrors,
  };

  if (parsed.global.json) {
    io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
    return valid ? EXIT_OK : EXIT_USAGE_ERROR;
  }

  if (valid) {
    const scriptLabel = `${validation.scriptCount} script${validation.scriptCount === 1 ? "" : "s"}`;
    const actionLabel =
      actionValidation !== null
        ? `, ${actions.length} action${actions.length === 1 ? "" : "s"}`
        : "";
    io.stdout(`Workspace valid (${scriptLabel}${actionLabel}): ${validation.workspacePath}\n`);
    return EXIT_OK;
  }

  io.stderr(`Validation failed with ${allErrors.length} error(s):\n`);
  for (const issue of allErrors) {
    const loc =
      issue.scope === "action"
        ? issue.fileName
        : [issue.scriptId, issue.path].filter(Boolean).join(":");
    io.stderr(`  - [${issue.scope}${loc ? ` ${loc}` : ""}] ${issue.message}\n`);
  }
  return EXIT_USAGE_ERROR;
}
