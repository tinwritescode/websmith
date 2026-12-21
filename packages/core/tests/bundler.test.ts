import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { buildAllScripts, buildScript, initWorkspace, scaffoldScript } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "websmith-bundler-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("esbuild Script bundler", () => {
  it("bundles TypeScript, local imports, CSS text, and TSX into an executable deterministic IIFE", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "workspace");
    const localConfigPath = path.join(root, "config", "local.json");
    await initWorkspace({ workspacePath, localConfigPath });

    const created = await scaffoldScript({
      workspacePath,
      id: "rich-ui",
      matches: ["https://github.com/*"],
      entry: "index.tsx",
    });

    await writeFile(
      path.join(created.scriptDir, "styles.css"),
      ".ws-btn { color: rgb(255, 0, 0); }\n",
      "utf8",
    );

    await writeFile(
      path.join(created.scriptDir, "helper.ts"),
      `export interface Greeting {
  readonly label: string;
}
export function makeGreeting(name: string): Greeting {
  return { label: \`Hello, \${name}\` };
}
`,
      "utf8",
    );

    await writeFile(
      created.entryPath,
      `/** @jsx h */
import { makeGreeting } from "./helper";
import styles from "./styles.css";

interface VNode {
  tag: string;
  props: Record<string, unknown> | null;
  children: unknown[];
}

function h(tag: string, props: Record<string, unknown> | null, ...children: unknown[]): VNode {
  return { tag, props, children };
}

const greeting = makeGreeting("websmith");
const tree = <button className="ws-btn">{greeting.label}</button>;

(globalThis as Record<string, unknown>).__RESULT__ = {
  tree,
  styles,
};
`,
      "utf8",
    );

    const outDir = path.join(workspacePath, "dist");
    const first = await buildScript({
      workspacePath,
      scriptId: "rich-ui",
      outDir,
      writeToDisk: true,
    });
    const second = await buildScript({
      workspacePath,
      scriptId: "rich-ui",
      outDir,
      writeToDisk: true,
    });

    expect(first.id).toBe("rich-ui");
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.hash).toBe(second.hash);
    expect(first.code).toBe(second.code);
    expect(first.byteLength).toBe(Buffer.byteLength(first.code, "utf8"));
    expect(first.outPath).toBe(path.join(outDir, "rich-ui.js"));
    expect(await readFile(first.outPath as string, "utf8")).toBe(first.code);

    // Execute the IIFE in a fresh VM sandbox to verify it runs standalone
    const sandbox: Record<string, unknown> = {};
    vm.runInNewContext(first.code, sandbox);
    expect(sandbox.__RESULT__).toEqual({
      tree: {
        tag: "button",
        props: { className: "ws-btn" },
        children: ["Hello, websmith"],
      },
      styles: ".ws-btn { color: rgb(255, 0, 0); }\n",
    });
  });

  it("produces identical hashes across different workspace paths for identical Script sources", async () => {
    const rootA = await makeTempDir();
    const rootB = await makeTempDir();

    const wsA = path.join(rootA, "ws-one");
    const wsB = path.join(rootB, "completely-different-name");

    await initWorkspace({ workspacePath: wsA, localConfigPath: path.join(rootA, "local.json") });
    await initWorkspace({ workspacePath: wsB, localConfigPath: path.join(rootB, "local.json") });

    const bundleA = await buildScript({ workspacePath: wsA, scriptId: "github-launcher" });
    const bundleB = await buildScript({ workspacePath: wsB, scriptId: "github-launcher" });

    expect(bundleA.hash).toBe(bundleB.hash);
    expect(bundleA.code).toBe(bundleB.code);
  });

  it("resolves @websmith/bridge when bridgeEntryPath is provided and builds all Workspace scripts", async () => {
    const root = await makeTempDir();
    const workspacePath = path.join(root, "workspace");
    const localConfigPath = path.join(root, "config", "local.json");
    await initWorkspace({ workspacePath, localConfigPath });

    const fakeBridgePath = path.join(root, "fake-bridge.ts");
    await writeFile(
      fakeBridgePath,
      `export const bridge = {
  scriptId: "test",
  call(cap: string) {
    return \`called:\${cap}\`;
  },
  log() {},
  onEvent() {
    return () => {};
  },
};
export function createBridge() {
  return bridge;
}
export function mountShadow() {
  return { host: null, shadow: null, root: null, unmount() {} };
}
export function onNavigate() {
  return () => {};
}
export function installGlobalErrorHandlers() {
  return () => {};
}
`,
      "utf8",
    );

    const created = await scaffoldScript({
      workspacePath,
      id: "bridge-consumer",
      matches: ["https://github.com/*"],
      capabilities: ["apps.list"],
    });
    await writeFile(
      created.entryPath,
      `import { bridge } from "@websmith/bridge";
(globalThis as Record<string, unknown>).__BRIDGE_OUT__ = bridge.call("apps.list");
`,
      "utf8",
    );

    const bundles = await buildAllScripts({
      workspacePath,
      bridgeEntryPath: fakeBridgePath,
      writeToDisk: true,
    });

    expect(bundles.map((b) => b.id)).toEqual(["bridge-consumer", "github-launcher"]);

    const consumerBundle = bundles.find((b) => b.id === "bridge-consumer");
    expect(consumerBundle).toBeDefined();
    const sandbox: Record<string, unknown> = {};
    vm.runInNewContext(consumerBundle?.code ?? "", sandbox);
    expect(sandbox.__BRIDGE_OUT__).toBe("called:apps.list");
  });
});
