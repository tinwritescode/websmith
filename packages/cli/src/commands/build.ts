import {
  type BundledScript,
  buildAllScripts,
  buildScript,
  validateWorkspace,
} from "@websmith/core";
import { parseCommandArgs } from "../args.js";
import { type CliIo, CliUsageError, CliValidationError, EXIT_OK } from "../types.js";
import { resolveWorkspacePath } from "../workspace-resolution.js";

export const BUILD_HELP = `Usage: websmith build [script-id] [options]

Bundle one or all Workspace Scripts using esbuild.

Options:
  --out-dir <path>        Output directory (default: <workspace>/dist)
  --minify                Minify output bundles
  --workspace <path>      Workspace directory
  --local-config <path>   Local Config path
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

export async function runBuildCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandArgs(argv, {
    "out-dir": { type: "string" },
    minify: { type: "boolean" },
  });

  if (parsed.global.help) {
    io.stdout(BUILD_HELP);
    return EXIT_OK;
  }

  if (parsed.positionals.length > 1) {
    throw new CliUsageError("Usage: websmith build [script-id] [options]");
  }

  const scriptId = parsed.positionals[0];
  const outDir = typeof parsed.flags["out-dir"] === "string" ? parsed.flags["out-dir"] : undefined;
  const minify = parsed.flags.minify === true;

  const workspacePath = await resolveWorkspacePath(parsed.global, io.cwd());

  const validation = await validateWorkspace(workspacePath, { scriptId });
  if (!validation.valid) {
    const summary = validation.errors.map((e) => e.message).join("; ");
    throw new CliValidationError(`Workspace validation failed before build: ${summary}`, {
      errors: validation.errors,
    });
  }

  const bundles: BundledScript[] = scriptId
    ? [
        await buildScript({
          workspacePath,
          scriptId,
          outDir,
          writeToDisk: true,
          minify,
        }),
      ]
    : await buildAllScripts({
        workspacePath,
        outDir,
        writeToDisk: true,
        minify,
      });

  const summaryScripts = bundles.map((b) => ({
    id: b.id,
    hash: b.hash,
    byteLength: b.byteLength,
    outPath: b.outPath,
    metaPath: b.metaPath,
    warnings: b.warnings,
  }));

  if (parsed.global.json) {
    io.stdout(
      `${JSON.stringify({ ok: true, command: "build", workspacePath, scripts: summaryScripts }, null, 2)}\n`,
    );
    return EXIT_OK;
  }

  if (summaryScripts.length === 0) {
    io.stdout("No scripts found to build.\n");
    return EXIT_OK;
  }

  for (const item of summaryScripts) {
    io.stdout(
      `Built ${item.id} (${item.byteLength} bytes, sha256:${item.hash.slice(0, 12)}) -> ${item.outPath}\n`,
    );
  }
  return EXIT_OK;
}
