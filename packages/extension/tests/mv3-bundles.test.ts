import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildExtensionBundles } from "../src/build-extension.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PKG_DIR = path.resolve(TEST_DIR, "..");

const FORBIDDEN_PATTERNS = [
  { name: "eval()", regex: /\beval\s*\(/ },
  { name: "new Function", regex: /\bnew\s+Function\b/ },
  { name: "unsafe-eval", regex: /unsafe-eval/ },
];

async function assertNoForbiddenPatternsInDir(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const checkedFiles: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      checkedFiles.push(...(await assertNoForbiddenPatternsInDir(fullPath)));
      continue;
    }
    const content = await readFile(fullPath, "utf8");
    checkedFiles.push(entry.name);
    for (const pattern of FORBIDDEN_PATTERNS) {
      expect(content, `${fullPath} must not contain ${pattern.name}`).not.toMatch(pattern.regex);
    }
  }
  return checkedFiles;
}

describe("MV3 Extension build output (Chromium & Firefox)", () => {
  it("builds valid MV3 Chromium and Firefox bundles with userScripts + loopback permissions and zero eval/new Function", async () => {
    const result = await buildExtensionBundles({
      packageDir: EXTENSION_PKG_DIR,
    });

    const chromiumFiles = await assertNoForbiddenPatternsInDir(result.chromiumDir);
    const firefoxFiles = await assertNoForbiddenPatternsInDir(result.firefoxDir);

    expect(chromiumFiles.sort()).toEqual([
      "background.js",
      "manifest.json",
      "popup.html",
      "popup.js",
    ]);
    expect(firefoxFiles.sort()).toEqual([
      "background.js",
      "manifest.json",
      "popup.html",
      "popup.js",
    ]);

    const chromiumManifest = JSON.parse(
      await readFile(path.join(result.chromiumDir, "manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    const firefoxManifest = JSON.parse(
      await readFile(path.join(result.firefoxDir, "manifest.json"), "utf8"),
    ) as Record<string, unknown>;

    for (const manifest of [chromiumManifest, firefoxManifest]) {
      expect(manifest.manifest_version).toBe(3);
      expect(manifest.permissions).toEqual(expect.arrayContaining(["storage", "alarms", "tabs"]));
      expect(manifest.host_permissions).toEqual([
        "http://127.0.0.1/*",
        "http://*/*",
        "https://*/*",
      ]);
      expect(manifest.action).toMatchObject({ default_popup: "popup.html" });
    }

    expect(chromiumManifest.permissions).toContain("userScripts");
    expect(chromiumManifest.optional_permissions).toBeUndefined();
    expect(chromiumManifest.background).toEqual({
      service_worker: "background.js",
      type: "module",
    });

    expect(firefoxManifest.permissions).not.toContain("userScripts");
    expect(firefoxManifest.optional_permissions).toEqual(["userScripts"]);
    expect(firefoxManifest.background).toEqual({
      scripts: ["background.js"],
      type: "module",
    });
    expect(firefoxManifest.browser_specific_settings).toMatchObject({
      gecko: {
        id: expect.any(String),
        strict_min_version: expect.any(String),
      },
    });
  });
});
