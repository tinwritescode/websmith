import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild, type Plugin } from "esbuild";
import { expandHome } from "./local-config.js";
import type { Manifest } from "./schemas.js";
import { type DiscoveredScript, discoverScripts, validateWorkspace } from "./workspace.js";

const CORE_DIR = path.dirname(fileURLToPath(import.meta.url));

function findDefaultBridgeEntry(): string | null {
  const candidates = [
    path.resolve(CORE_DIR, "../../bridge/dist/index.js"),
    path.resolve(CORE_DIR, "../../bridge/src/index.ts"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function createBridgeAliasPlugin(explicitBridgeEntryPath?: string): Plugin {
  const resolvedEntry = explicitBridgeEntryPath
    ? path.resolve(expandHome(explicitBridgeEntryPath))
    : findDefaultBridgeEntry();

  return {
    name: "websmith-bridge-alias",
    setup(buildApi) {
      if (!resolvedEntry) {
        return;
      }
      buildApi.onResolve({ filter: /^@websmith\/bridge$/ }, () => ({
        path: resolvedEntry,
      }));
    },
  };
}

function createCssQueryPlugin(): Plugin {
  return {
    name: "websmith-css-query",
    setup(buildApi) {
      buildApi.onResolve({ filter: /\.css\?(?:inline|raw|inject)$/ }, (args) => {
        const [rawPath, query] = args.path.split("?", 2);
        const resolved = path.resolve(args.resolveDir, rawPath ?? "");
        return {
          path: resolved,
          namespace: query === "inject" ? "websmith-css-inject" : "websmith-css-text",
        };
      });

      buildApi.onLoad({ filter: /.*/, namespace: "websmith-css-text" }, async (args) => {
        const css = await readFile(args.path, "utf8");
        return {
          contents: css,
          loader: "text",
        };
      });

      buildApi.onLoad({ filter: /.*/, namespace: "websmith-css-inject" }, async (args) => {
        const css = await readFile(args.path, "utf8");
        const contents = `const css = ${JSON.stringify(css)};
if (typeof document !== "undefined" && document.head) {
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
}
export default css;
`;
        return {
          contents,
          loader: "js",
        };
      });
    },
  };
}

export interface BuildScriptOptions {
  readonly workspacePath: string;
  readonly scriptId: string;
  readonly outDir?: string;
  readonly writeToDisk?: boolean;
  readonly bridgeEntryPath?: string;
  readonly minify?: boolean;
}

export interface BuildAllScriptsOptions {
  readonly workspacePath: string;
  readonly outDir?: string;
  readonly writeToDisk?: boolean;
  readonly bridgeEntryPath?: string;
  readonly minify?: boolean;
  readonly enabledOnly?: boolean;
}

export interface BundledScriptMeta {
  readonly id: string;
  readonly hash: string;
  readonly byteLength: number;
  readonly manifest: Manifest;
}

export interface BundledScript {
  readonly id: string;
  readonly manifest: Manifest;
  readonly entryPath: string;
  readonly code: string;
  readonly hash: string;
  readonly byteLength: number;
  readonly outPath?: string;
  readonly metaPath?: string;
  readonly warnings: string[];
}

async function bundleDiscoveredScript(
  script: DiscoveredScript,
  options: {
    readonly workspacePath: string;
    readonly outDir?: string;
    readonly writeToDisk?: boolean;
    readonly bridgeEntryPath?: string;
    readonly minify?: boolean;
  },
): Promise<BundledScript> {
  const relativeEntry = path.relative(script.dir, script.entryPath);
  const result = await esbuild({
    absWorkingDir: script.dir,
    entryPoints: [relativeEntry],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2022", "chrome120", "firefox121"],
    minify: options.minify ?? false,
    legalComments: "none",
    loader: {
      ".ts": "ts",
      ".tsx": "tsx",
      ".js": "js",
      ".jsx": "jsx",
      ".css": "text",
      ".json": "json",
    },
    plugins: [createBridgeAliasPlugin(options.bridgeEntryPath), createCssQueryPlugin()],
  });

  const primaryOutput = result.outputFiles?.[0];
  if (!primaryOutput) {
    throw new Error(`Bundler produced no output for script "${script.id}"`);
  }

  const code = primaryOutput.text;
  const hash = crypto.createHash("sha256").update(code, "utf8").digest("hex");
  const byteLength = Buffer.byteLength(code, "utf8");
  const warnings = result.warnings.map((w) => w.text);

  const shouldWrite = options.writeToDisk ?? options.outDir !== undefined;
  let outPath: string | undefined;
  let metaPath: string | undefined;

  if (shouldWrite) {
    const targetOutDir = options.outDir
      ? path.resolve(expandHome(options.outDir))
      : path.join(options.workspacePath, "dist");
    await mkdir(targetOutDir, { recursive: true });

    outPath = path.join(targetOutDir, `${script.id}.js`);
    metaPath = path.join(targetOutDir, `${script.id}.meta.json`);
    const meta: BundledScriptMeta = {
      id: script.id,
      hash,
      byteLength,
      manifest: script.manifest,
    };

    await writeFile(outPath, code, "utf8");
    await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  }

  return {
    id: script.id,
    manifest: script.manifest,
    entryPath: script.entryPath,
    code,
    hash,
    byteLength,
    ...(outPath !== undefined ? { outPath } : {}),
    ...(metaPath !== undefined ? { metaPath } : {}),
    warnings,
  };
}

export async function buildScript(options: BuildScriptOptions): Promise<BundledScript> {
  const resolvedWorkspacePath = path.resolve(expandHome(options.workspacePath));
  const validation = await validateWorkspace(resolvedWorkspacePath, {
    scriptId: options.scriptId,
  });

  const targetScript = validation.scripts[0];
  if (!validation.valid || !targetScript) {
    const details = validation.errors.map((e) => e.message).join("; ");
    throw new Error(`Cannot build script "${options.scriptId}": ${details}`);
  }

  return bundleDiscoveredScript(targetScript, {
    workspacePath: resolvedWorkspacePath,
    outDir: options.outDir,
    writeToDisk: options.writeToDisk,
    bridgeEntryPath: options.bridgeEntryPath,
    minify: options.minify,
  });
}

export async function buildAllScripts(options: BuildAllScriptsOptions): Promise<BundledScript[]> {
  const resolvedWorkspacePath = path.resolve(expandHome(options.workspacePath));
  const scripts = await discoverScripts(resolvedWorkspacePath);
  const selected = options.enabledOnly ? scripts.filter((s) => s.manifest.enabled) : scripts;

  const bundles: BundledScript[] = [];
  for (const script of selected) {
    const bundle = await bundleDiscoveredScript(script, {
      workspacePath: resolvedWorkspacePath,
      outDir: options.outDir,
      writeToDisk: options.writeToDisk,
      bridgeEntryPath: options.bridgeEntryPath,
      minify: options.minify,
    });
    bundles.push(bundle);
  }
  return bundles;
}
