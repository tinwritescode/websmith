import { access } from "node:fs/promises";
import path from "node:path";
import { expandHome, tryReadLocalConfig, WORKSPACE_CONFIG_FILENAME } from "@websmith/core";
import { CliUsageError, type GlobalOptions } from "./types.js";

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function resolveWorkspacePath(global: GlobalOptions, cwd: string): Promise<string> {
  if (global.workspace && global.workspace.trim().length > 0) {
    return path.resolve(expandHome(global.workspace.trim()));
  }

  const localConfig = await tryReadLocalConfig(global.localConfig);
  if (localConfig?.workspacePath) {
    return path.resolve(expandHome(localConfig.workspacePath));
  }

  const cwdConfig = path.join(cwd, WORKSPACE_CONFIG_FILENAME);
  if (await fileExists(cwdConfig)) {
    return path.resolve(cwd);
  }

  throw new CliUsageError(
    "Workspace not found. Pass --workspace <path> or initialize one with `websmith init`.",
  );
}
