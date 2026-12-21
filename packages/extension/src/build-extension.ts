import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PACKAGE_DIR = path.resolve(CURRENT_DIR, "..");

export interface BuildExtensionOptions {
  readonly packageDir?: string;
  readonly outDir?: string;
  readonly version?: string;
}

export interface BuildExtensionResult {
  readonly chromiumDir: string;
  readonly firefoxDir: string;
}

function createSharedManifestFields(version: string) {
  return {
    manifest_version: 3,
    name: "websmith",
    version,
    description: "Agent-friendly, multi-browser web script platform with a secure local bridge",
    permissions: ["storage", "alarms", "tabs"],
    host_permissions: ["http://127.0.0.1/*", "http://*/*", "https://*/*"],
    action: {
      default_title: "websmith",
      default_popup: "popup.html",
    },
  };
}

export function createChromiumManifest(version: string): Record<string, unknown> {
  const shared = createSharedManifestFields(version);
  return {
    ...shared,
    permissions: ["userScripts", ...shared.permissions],
    minimum_chrome_version: "120",
    background: {
      service_worker: "background.js",
      type: "module",
    },
  };
}

export function createFirefoxManifest(version: string): Record<string, unknown> {
  return {
    ...createSharedManifestFields(version),
    optional_permissions: ["userScripts"],
    background: {
      scripts: ["background.js"],
      type: "module",
    },
    browser_specific_settings: {
      gecko: {
        id: "websmith@tinwritescode.dev",
        strict_min_version: "136.0",
      },
    },
  };
}

async function readPackageVersion(packageDir: string): Promise<string> {
  const pkgJsonPath = path.join(packageDir, "package.json");
  const raw = await readFile(pkgJsonPath, "utf8");
  const parsed = JSON.parse(raw) as { version?: string };
  return parsed.version ?? "0.1.0";
}

async function bundleEntryToDirs(
  entryPath: string,
  fileName: string,
  targetDirs: readonly string[],
): Promise<void> {
  const result = await esbuild({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: ["es2022", "chrome120", "firefox136"],
    legalComments: "none",
  });

  const output = result.outputFiles?.[0];
  if (!output) {
    throw new Error(`esbuild produced no output for ${entryPath}`);
  }

  for (const dir of targetDirs) {
    await writeFile(path.join(dir, fileName), output.text, "utf8");
  }
}

export async function buildExtensionBundles(
  options: BuildExtensionOptions = {},
): Promise<BuildExtensionResult> {
  const packageDir = options.packageDir ?? DEFAULT_PACKAGE_DIR;
  const distDir = options.outDir ?? path.join(packageDir, "dist");
  const srcDir = path.join(packageDir, "src");
  const version = options.version ?? (await readPackageVersion(packageDir));

  const chromiumDir = path.join(distDir, "chromium");
  const firefoxDir = path.join(distDir, "firefox");

  await mkdir(chromiumDir, { recursive: true });
  await mkdir(firefoxDir, { recursive: true });

  await Promise.all([
    bundleEntryToDirs(path.join(srcDir, "background-entry.ts"), "background.js", [
      chromiumDir,
      firefoxDir,
    ]),
    bundleEntryToDirs(path.join(srcDir, "popup.ts"), "popup.js", [chromiumDir, firefoxDir]),
    copyFile(path.join(srcDir, "popup.html"), path.join(chromiumDir, "popup.html")),
    copyFile(path.join(srcDir, "popup.html"), path.join(firefoxDir, "popup.html")),
    writeFile(
      path.join(chromiumDir, "manifest.json"),
      `${JSON.stringify(createChromiumManifest(version), null, 2)}\n`,
      "utf8",
    ),
    writeFile(
      path.join(firefoxDir, "manifest.json"),
      `${JSON.stringify(createFirefoxManifest(version), null, 2)}\n`,
      "utf8",
    ),
  ]);

  return { chromiumDir, firefoxDir };
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(path.resolve(invokedPath)).href) {
  await buildExtensionBundles();
}
