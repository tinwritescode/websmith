import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DAEMON_PORT,
  generatePairingToken,
  readLocalConfig,
  resolveLocalConfigPath,
  resolveLocalStateDir,
  tryReadLocalConfig,
  writeLocalConfig,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "websmith-local-config-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.WEBSMITH_LOCAL_CONFIG;
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Local Config resolution and persistence", () => {
  it("resolves explicit override > WEBSMITH_LOCAL_CONFIG > ~/.config/websmith/local.json", () => {
    delete process.env.WEBSMITH_LOCAL_CONFIG;
    expect(resolveLocalConfigPath()).toBe(
      path.join(os.homedir(), ".config", "websmith", "local.json"),
    );

    process.env.WEBSMITH_LOCAL_CONFIG = "/tmp/custom-env/local.json";
    expect(resolveLocalConfigPath()).toBe(path.resolve("/tmp/custom-env/local.json"));

    expect(resolveLocalConfigPath("/tmp/explicit/local.json")).toBe(
      path.resolve("/tmp/explicit/local.json"),
    );
  });

  it("derives local state dir alongside local.json", () => {
    expect(resolveLocalStateDir("/tmp/websmith-cfg/local.json")).toBe(
      path.resolve("/tmp/websmith-cfg/state"),
    );
  });

  it("generates distinct 64-char hex pairing tokens", () => {
    const a = generatePairingToken();
    const b = generatePairingToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it("writes Local Config atomically with 0o600 permissions and reads it back", async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, "nested", "local.json");
    const token = generatePairingToken();

    const writtenPath = await writeLocalConfig(
      {
        version: 1,
        workspacePath: "/tmp/my-workspace",
        daemonPort: DEFAULT_DAEMON_PORT,
        pairingToken: token,
        scanRoots: ["~/Coding"],
        scanDepth: 3,
        cloneDefaults: { protocol: "ssh", baseDir: "~/Coding" },
        manualLinks: { "tinwritescode/c3-ts": ["/Users/dev/Coding/c3-nest"] },
        pinnedDefaults: { "tinwritescode/c3-ts": "/Users/dev/Coding/c3-nest" },
      },
      configPath,
    );

    expect(writtenPath).toBe(path.resolve(configPath));

    const fileStat = await stat(writtenPath);
    if (process.platform !== "win32") {
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    const loaded = await readLocalConfig(configPath);
    expect(loaded.pairingToken).toBe(token);
    expect(loaded.manualLinks["tinwritescode/c3-ts"]).toEqual(["/Users/dev/Coding/c3-nest"]);
  });

  it("returns null from tryReadLocalConfig when missing, and rejects invalid config", async () => {
    const dir = await makeTempDir();
    const missing = path.join(dir, "missing.json");
    expect(await tryReadLocalConfig(missing)).toBeNull();

    const invalid = path.join(dir, "invalid.json");
    await writeFile(invalid, JSON.stringify({ version: 1, pairingToken: "bad" }), "utf8");
    await expect(readLocalConfig(invalid)).rejects.toThrow();
    await expect(tryReadLocalConfig(invalid)).rejects.toThrow();
  });
});
