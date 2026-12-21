import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZodError } from "zod";
import {
  expandHome,
  generatePairingToken,
  resolveLocalConfigPath,
  tryReadLocalConfig,
  writeLocalConfig,
} from "./local-config.js";
import {
  type CapabilityId,
  CapabilityIdSchema,
  DEFAULT_DAEMON_PORT,
  DEFAULT_WORKSPACE_CONFIG,
  formatZodError,
  type LocalConfig,
  type Manifest,
  ManifestSchema,
  MatchPatternSchema,
  ScriptIdSchema,
  type WorkspaceConfig,
  WorkspaceConfigSchema,
} from "./schemas.js";

export const DEFAULT_WORKSPACE_DIR = "~/websmith-scripts";
export const WORKSPACE_CONFIG_FILENAME = "config.json";
export const WORKSPACE_SCRIPTS_DIRNAME = "scripts";
export const WORKSPACE_ACTIONS_DIRNAME = "actions";
export const SCRIPT_MANIFEST_FILENAME = "manifest.json";

const WORKSPACE_GITIGNORE = `dist/
.websmith-cache/
node_modules/
.DS_Store
*.log
.env
.env.*
`;

const STARTER_GITHUB_LAUNCHER_MANIFEST: Manifest = {
  id: "github-launcher",
  name: "GitHub Launcher",
  version: "0.1.0",
  enabled: true,
  description: "Launch local apps (Zed, Git Tree Compare) from GitHub repository and PR pages.",
  matches: ["https://github.com/*"],
  runAt: "document_idle",
  capabilities: [
    "repos.find",
    "repos.link",
    "repos.unlink",
    "repos.pin",
    "repos.pickFolder",
    "repos.clone",
    "apps.open",
    "apps.list",
  ],
  entry: "index.ts",
};

const STARTER_GITHUB_LAUNCHER_ENTRY = `// Starter GitHub Launcher Script scaffolded by \`websmith init\`.
// Full UI implementation ships in the flagship github-launcher Script.

export function initGithubLauncher(): void {
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  root.dataset.websmithGithubLauncher = "ready";
}

initGithubLauncher();
`;

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isPathInside(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function toDisplayName(scriptId: string): string {
  return scriptId
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
}

function createStarterScriptEntry(id: string, name: string): string {
  return `// Script: ${name} (${id})
// Bundled by esbuild via \`websmith build\`.

export function run(): void {
  if (typeof document === "undefined") {
    return;
  }
  document.documentElement.dataset.websmithScript = ${JSON.stringify(id)};
}

run();
`;
}

export interface InitWorkspaceOptions {
  readonly workspacePath?: string;
  readonly localConfigPath?: string;
  readonly daemonPort?: number;
  readonly scanRoots?: readonly string[];
}

export interface InitWorkspaceResult {
  readonly workspacePath: string;
  readonly localConfigPath: string;
  readonly createdWorkspaceConfig: boolean;
  readonly createdStarterScript: boolean;
  readonly createdLocalConfig: boolean;
  readonly scripts: string[];
}

export async function initWorkspace(
  options: InitWorkspaceOptions = {},
): Promise<InitWorkspaceResult> {
  const resolvedWorkspacePath = path.resolve(
    expandHome(options.workspacePath?.trim() || DEFAULT_WORKSPACE_DIR),
  );
  const resolvedLocalConfigPath = resolveLocalConfigPath(options.localConfigPath);

  if (isPathInside(resolvedWorkspacePath, resolvedLocalConfigPath)) {
    throw new Error(
      `Local Config path (${resolvedLocalConfigPath}) must not be inside the Git-tracked Workspace (${resolvedWorkspacePath})`,
    );
  }

  const scriptsDir = path.join(resolvedWorkspacePath, WORKSPACE_SCRIPTS_DIRNAME);
  const actionsDir = path.join(resolvedWorkspacePath, WORKSPACE_ACTIONS_DIRNAME);
  const configPath = path.join(resolvedWorkspacePath, WORKSPACE_CONFIG_FILENAME);
  const gitignorePath = path.join(resolvedWorkspacePath, ".gitignore");
  const actionsGitkeepPath = path.join(actionsDir, ".gitkeep");

  await mkdir(scriptsDir, { recursive: true });
  await mkdir(actionsDir, { recursive: true });

  if (!(await pathExists(actionsGitkeepPath))) {
    await writeFile(actionsGitkeepPath, "", "utf8");
  }

  if (!(await pathExists(gitignorePath))) {
    await writeFile(gitignorePath, WORKSPACE_GITIGNORE, "utf8");
  }

  let createdWorkspaceConfig = false;
  if (!(await pathExists(configPath))) {
    await writeFile(configPath, `${JSON.stringify(DEFAULT_WORKSPACE_CONFIG, null, 2)}\n`, "utf8");
    createdWorkspaceConfig = true;
  }

  const starterDir = path.join(scriptsDir, STARTER_GITHUB_LAUNCHER_MANIFEST.id);
  const starterManifestPath = path.join(starterDir, SCRIPT_MANIFEST_FILENAME);
  const starterEntryPath = path.join(starterDir, STARTER_GITHUB_LAUNCHER_MANIFEST.entry);

  let createdStarterScript = false;
  if (!(await pathExists(starterDir))) {
    await mkdir(starterDir, { recursive: true });
    await writeFile(
      starterManifestPath,
      `${JSON.stringify(STARTER_GITHUB_LAUNCHER_MANIFEST, null, 2)}\n`,
      "utf8",
    );
    await writeFile(starterEntryPath, STARTER_GITHUB_LAUNCHER_ENTRY, "utf8");
    createdStarterScript = true;
  }

  const existingLocal = await tryReadLocalConfig(resolvedLocalConfigPath);
  let createdLocalConfig = false;

  if (!existingLocal) {
    const newLocalConfig: LocalConfig = {
      version: 1,
      workspacePath: resolvedWorkspacePath,
      daemonPort: options.daemonPort ?? DEFAULT_DAEMON_PORT,
      pairingToken: generatePairingToken(),
      scanRoots: options.scanRoots ? [...options.scanRoots] : ["~/Coding"],
      scanDepth: 3,
      cloneDefaults: {
        protocol: "ssh",
        baseDir: "~/Coding",
      },
      manualLinks: {},
      pinnedDefaults: {},
    };
    await writeLocalConfig(newLocalConfig, resolvedLocalConfigPath);
    createdLocalConfig = true;
  } else {
    const updatedLocalConfig: LocalConfig = {
      ...existingLocal,
      workspacePath: resolvedWorkspacePath,
      daemonPort: options.daemonPort ?? existingLocal.daemonPort,
      scanRoots: options.scanRoots ? [...options.scanRoots] : existingLocal.scanRoots,
    };
    const changed =
      updatedLocalConfig.workspacePath !== existingLocal.workspacePath ||
      updatedLocalConfig.daemonPort !== existingLocal.daemonPort ||
      JSON.stringify(updatedLocalConfig.scanRoots) !== JSON.stringify(existingLocal.scanRoots);
    if (changed) {
      await writeLocalConfig(updatedLocalConfig, resolvedLocalConfigPath);
    }
  }

  const discovered = await discoverScripts(resolvedWorkspacePath);

  return {
    workspacePath: resolvedWorkspacePath,
    localConfigPath: resolvedLocalConfigPath,
    createdWorkspaceConfig,
    createdStarterScript,
    createdLocalConfig,
    scripts: discovered.map((s) => s.id),
  };
}

export interface ScaffoldScriptOptions {
  readonly workspacePath: string;
  readonly id: string;
  readonly name?: string;
  readonly matches?: readonly string[];
  readonly capabilities?: readonly CapabilityId[];
  readonly description?: string;
  readonly entry?: string;
  readonly overwrite?: boolean;
}

export interface ScaffoldScriptResult {
  readonly id: string;
  readonly scriptDir: string;
  readonly manifestPath: string;
  readonly entryPath: string;
  readonly manifest: Manifest;
}

export async function scaffoldScript(
  options: ScaffoldScriptOptions,
): Promise<ScaffoldScriptResult> {
  const id = ScriptIdSchema.parse(options.id);
  const matches = (
    options.matches && options.matches.length > 0 ? options.matches : ["https://example.com/*"]
  ).map((pattern) => MatchPatternSchema.parse(pattern));
  const capabilities = (options.capabilities ?? []).map((cap) => CapabilityIdSchema.parse(cap));

  const resolvedWorkspacePath = path.resolve(expandHome(options.workspacePath));
  const scriptsDir = path.join(resolvedWorkspacePath, WORKSPACE_SCRIPTS_DIRNAME);
  const scriptDir = path.join(scriptsDir, id);

  if (!options.overwrite && (await pathExists(scriptDir))) {
    throw new Error(`Script "${id}" already exists at ${scriptDir}`);
  }

  const name = options.name?.trim() || toDisplayName(id);
  const manifest = ManifestSchema.parse({
    id,
    name,
    version: "0.1.0",
    enabled: true,
    description: options.description,
    matches,
    runAt: "document_idle",
    capabilities,
    entry: options.entry ?? "index.ts",
  });

  const entryPath = path.resolve(scriptDir, manifest.entry);
  if (!isPathInside(scriptDir, entryPath)) {
    throw new Error(`Entry path "${manifest.entry}" must stay within ${scriptDir}`);
  }

  await mkdir(path.dirname(entryPath), { recursive: true });

  const manifestPath = path.join(scriptDir, SCRIPT_MANIFEST_FILENAME);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFile(entryPath, createStarterScriptEntry(id, name), "utf8");

  return {
    id,
    scriptDir,
    manifestPath,
    entryPath,
    manifest,
  };
}

export interface DiscoveredScript {
  readonly id: string;
  readonly dir: string;
  readonly manifestPath: string;
  readonly entryPath: string;
  readonly manifest: Manifest;
}

export interface ValidationIssue {
  readonly scope: "workspace" | "config" | "script";
  readonly scriptId?: string;
  readonly file?: string;
  readonly path?: string;
  readonly message: string;
}

export interface WorkspaceValidationResult {
  readonly valid: boolean;
  readonly workspacePath: string;
  readonly configValid: boolean;
  readonly scriptCount: number;
  readonly scripts: DiscoveredScript[];
  readonly errors: ValidationIssue[];
}

export async function readWorkspaceConfig(workspacePath: string): Promise<WorkspaceConfig> {
  const resolvedWorkspacePath = path.resolve(expandHome(workspacePath));
  const configPath = path.join(resolvedWorkspacePath, WORKSPACE_CONFIG_FILENAME);
  const raw = await readFile(configPath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in Workspace config (${configPath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return WorkspaceConfigSchema.parse(parsedJson);
}

interface ScriptScanOutcome {
  readonly scripts: DiscoveredScript[];
  readonly errors: ValidationIssue[];
}

async function scanSingleScriptDir(
  scriptsDir: string,
  dirName: string,
): Promise<{ script?: DiscoveredScript; errors: ValidationIssue[] }> {
  const errors: ValidationIssue[] = [];
  const dir = path.join(scriptsDir, dirName);
  const manifestPath = path.join(dir, SCRIPT_MANIFEST_FILENAME);

  if (!(await pathExists(manifestPath))) {
    errors.push({
      scope: "script",
      scriptId: dirName,
      file: manifestPath,
      message: `Missing ${SCRIPT_MANIFEST_FILENAME} in script directory "${dirName}"`,
    });
    return { errors };
  }

  let parsedJson: unknown;
  try {
    const raw = await readFile(manifestPath, "utf8");
    parsedJson = JSON.parse(raw);
  } catch (error) {
    errors.push({
      scope: "script",
      scriptId: dirName,
      file: manifestPath,
      message: `Invalid JSON in manifest.json: ${error instanceof Error ? error.message : String(error)}`,
    });
    return { errors };
  }

  const parsedManifest = ManifestSchema.safeParse(parsedJson);
  if (!parsedManifest.success) {
    for (const issue of formatZodError(parsedManifest.error)) {
      errors.push({
        scope: "script",
        scriptId: dirName,
        file: manifestPath,
        path: issue.path,
        message: issue.message,
      });
    }
    return { errors };
  }

  const manifest = parsedManifest.data;
  if (manifest.id !== dirName) {
    errors.push({
      scope: "script",
      scriptId: dirName,
      file: manifestPath,
      path: "id",
      message: `Manifest id "${manifest.id}" does not match directory name "${dirName}"`,
    });
  }

  const entryPath = path.resolve(dir, manifest.entry);
  if (!isPathInside(dir, entryPath)) {
    errors.push({
      scope: "script",
      scriptId: dirName,
      file: manifestPath,
      path: "entry",
      message: `Entry path "${manifest.entry}" escapes script directory`,
    });
  } else if (!(await pathExists(entryPath))) {
    errors.push({
      scope: "script",
      scriptId: dirName,
      file: entryPath,
      path: "entry",
      message: `Entry file not found: ${manifest.entry}`,
    });
  }

  if (errors.length > 0) {
    return { errors };
  }

  return {
    script: {
      id: manifest.id,
      dir,
      manifestPath,
      entryPath,
      manifest,
    },
    errors,
  };
}

async function scanScripts(
  workspacePath: string,
  targetScriptId?: string,
): Promise<ScriptScanOutcome> {
  const scriptsDir = path.join(workspacePath, WORKSPACE_SCRIPTS_DIRNAME);
  if (!(await pathExists(scriptsDir))) {
    return {
      scripts: [],
      errors: [
        {
          scope: "workspace",
          file: scriptsDir,
          message: `Scripts directory not found: ${scriptsDir}`,
        },
      ],
    };
  }

  if (targetScriptId !== undefined) {
    const idCheck = ScriptIdSchema.safeParse(targetScriptId);
    if (!idCheck.success) {
      return {
        scripts: [],
        errors: formatZodError(idCheck.error).map((issue) => ({
          scope: "script" as const,
          scriptId: targetScriptId,
          path: issue.path,
          message: issue.message,
        })),
      };
    }

    const scriptDir = path.join(scriptsDir, targetScriptId);
    if (!(await pathExists(scriptDir))) {
      return {
        scripts: [],
        errors: [
          {
            scope: "script",
            scriptId: targetScriptId,
            file: scriptDir,
            message: `Script "${targetScriptId}" not found in ${scriptsDir}`,
          },
        ],
      };
    }

    const outcome = await scanSingleScriptDir(scriptsDir, targetScriptId);
    return {
      scripts: outcome.script ? [outcome.script] : [],
      errors: outcome.errors,
    };
  }

  const entries = await readdir(scriptsDir, { withFileTypes: true });
  const dirNames = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const scripts: DiscoveredScript[] = [];
  const errors: ValidationIssue[] = [];

  for (const dirName of dirNames) {
    const outcome = await scanSingleScriptDir(scriptsDir, dirName);
    if (outcome.script) {
      scripts.push(outcome.script);
    }
    errors.push(...outcome.errors);
  }

  return { scripts, errors };
}

export async function discoverScripts(workspacePath: string): Promise<DiscoveredScript[]> {
  const resolvedWorkspacePath = path.resolve(expandHome(workspacePath));
  const { scripts, errors } = await scanScripts(resolvedWorkspacePath);
  if (errors.length > 0) {
    const details = errors.map((e) => e.message).join("; ");
    throw new Error(`Failed to discover scripts in ${resolvedWorkspacePath}: ${details}`);
  }
  return scripts;
}

export async function validateWorkspace(
  workspacePath: string,
  options: { readonly scriptId?: string } = {},
): Promise<WorkspaceValidationResult> {
  const resolvedWorkspacePath = path.resolve(expandHome(workspacePath));
  const errors: ValidationIssue[] = [];

  let workspaceExists = false;
  try {
    const s = await stat(resolvedWorkspacePath);
    workspaceExists = s.isDirectory();
  } catch {
    workspaceExists = false;
  }

  if (!workspaceExists) {
    return {
      valid: false,
      workspacePath: resolvedWorkspacePath,
      configValid: false,
      scriptCount: 0,
      scripts: [],
      errors: [
        {
          scope: "workspace",
          file: resolvedWorkspacePath,
          message: `Workspace directory does not exist: ${resolvedWorkspacePath}`,
        },
      ],
    };
  }

  let configValid = true;
  const configPath = path.join(resolvedWorkspacePath, WORKSPACE_CONFIG_FILENAME);
  try {
    await readWorkspaceConfig(resolvedWorkspacePath);
  } catch (error) {
    configValid = false;
    if (error instanceof ZodError) {
      for (const issue of formatZodError(error)) {
        errors.push({
          scope: "config",
          file: configPath,
          path: issue.path,
          message: issue.message,
        });
      }
    } else {
      errors.push({
        scope: "config",
        file: configPath,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const scanOutcome = await scanScripts(resolvedWorkspacePath, options.scriptId);
  errors.push(...scanOutcome.errors);

  return {
    valid: errors.length === 0,
    workspacePath: resolvedWorkspacePath,
    configValid,
    scriptCount: scanOutcome.scripts.length,
    scripts: scanOutcome.scripts,
    errors,
  };
}
