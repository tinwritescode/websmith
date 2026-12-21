import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build as esbuild, type Plugin } from "esbuild";

const requireFromCore = createRequire(import.meta.url);

function resolveZodModuleUrl(): string {
  if (typeof import.meta.resolve === "function") {
    try {
      return import.meta.resolve("zod");
    } catch {
      // Fallback below
    }
  }
  return pathToFileURL(requireFromCore.resolve("zod")).href;
}

function createCustomActionResolvePlugin(): Plugin {
  const zodUrl = resolveZodModuleUrl();

  return {
    name: "websmith-custom-action-resolve",
    setup(buildApi) {
      buildApi.onResolve({ filter: /^zod$/ }, () => ({
        path: zodUrl,
        external: true,
      }));

      buildApi.onResolve({ filter: /^@websmith\/(?:core|daemon)$/ }, (args) => ({
        path: args.path,
        namespace: "websmith-action-helper",
      }));

      buildApi.onLoad({ filter: /.*/, namespace: "websmith-action-helper" }, () => ({
        contents: `export function defineCustomAction(action) { return action; }\n`,
        loader: "js",
      }));
    },
  };
}

export interface BundledCustomActionSource {
  readonly code: string;
  readonly warnings: string[];
}

export async function bundleCustomActionFile(
  entryPath: string,
): Promise<BundledCustomActionSource> {
  const resolvedEntry = path.resolve(entryPath);
  const result = await esbuild({
    absWorkingDir: path.dirname(resolvedEntry),
    entryPoints: [resolvedEntry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "silent",
    legalComments: "none",
    loader: {
      ".ts": "ts",
      ".tsx": "tsx",
      ".js": "js",
      ".mjs": "js",
      ".json": "json",
    },
    plugins: [createCustomActionResolvePlugin()],
  });

  const primaryOutput = result.outputFiles?.[0];
  if (!primaryOutput) {
    throw new Error(`Bundler produced no output for Custom Action "${resolvedEntry}"`);
  }

  return {
    code: primaryOutput.text,
    warnings: result.warnings.map((w) => w.text),
  };
}
