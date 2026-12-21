import crypto from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type LocalConfig, type LocalConfigInput, LocalConfigSchema } from "./schemas.js";

export const LOCAL_CONFIG_ENV_VAR = "WEBSMITH_LOCAL_CONFIG";

export function expandHome(inputPath: string, homeDir: string = os.homedir()): string {
  if (inputPath === "~") {
    return homeDir;
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

export function resolveLocalConfigPath(override?: string): string {
  if (override && override.trim().length > 0) {
    return path.resolve(expandHome(override.trim()));
  }
  const envValue = process.env[LOCAL_CONFIG_ENV_VAR];
  if (envValue && envValue.trim().length > 0) {
    return path.resolve(expandHome(envValue.trim()));
  }
  return path.join(os.homedir(), ".config", "websmith", "local.json");
}

export function resolveLocalStateDir(localConfigPath: string): string {
  return path.join(path.dirname(path.resolve(expandHome(localConfigPath))), "state");
}

export function generatePairingToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export async function readLocalConfig(localConfigPath?: string): Promise<LocalConfig> {
  const resolvedPath = resolveLocalConfigPath(localConfigPath);
  const raw = await readFile(resolvedPath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in Local Config at ${resolvedPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return LocalConfigSchema.parse(parsedJson);
}

export async function tryReadLocalConfig(localConfigPath?: string): Promise<LocalConfig | null> {
  try {
    return await readLocalConfig(localConfigPath);
  } catch (error) {
    if (isEnoent(error)) {
      return null;
    }
    throw error;
  }
}

export async function writeLocalConfig(
  config: LocalConfigInput,
  localConfigPath?: string,
): Promise<string> {
  const validated = LocalConfigSchema.parse(config);
  const resolvedPath = resolveLocalConfigPath(localConfigPath);
  const dir = path.dirname(resolvedPath);

  await mkdir(dir, { recursive: true, mode: 0o700 });

  const tmpPath = path.join(
    dir,
    `.${path.basename(resolvedPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );

  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  try {
    await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, resolvedPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }

  return resolvedPath;
}
