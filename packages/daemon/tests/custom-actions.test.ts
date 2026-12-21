import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { initWorkspace, readLocalConfig, scaffoldScript } from "@websmith/core";
import { afterEach, describe, expect, it } from "vitest";
import { createDaemon, type DaemonInstance } from "../src/index.js";

const tempDirs: string[] = [];
const runningDaemons: DaemonInstance[] = [];

async function makeTempEnv(): Promise<{
  root: string;
  workspacePath: string;
  actionsDir: string;
  localConfigPath: string;
  pairingToken: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "websmith-custom-actions-test-"));
  tempDirs.push(root);
  const workspacePath = path.join(root, "workspace");
  const localConfigPath = path.join(root, "config", "local.json");
  await initWorkspace({ workspacePath, localConfigPath });
  const localConfig = await readLocalConfig(localConfigPath);
  return {
    root,
    workspacePath,
    actionsDir: path.join(workspacePath, "actions"),
    localConfigPath,
    pairingToken: localConfig.pairingToken,
  };
}

afterEach(async () => {
  for (const daemon of runningDaemons.splice(0)) {
    await daemon.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Workspace Custom Actions (actions/*.ts)", () => {
  it("discovers, bundles (without Workspace node_modules), validates, and executes default and named Custom Actions", async () => {
    const env = await makeTempEnv();

    // Default export TypeScript Custom Action importing zod directly
    await writeFile(
      path.join(env.actionsDir, "greet.ts"),
      `import { z } from "zod";

export default {
  name: "greet",
  description: "Greet a caller by name",
  inputSchema: z.object({ who: z.string().min(1) }),
  outputSchema: z.object({ message: z.string(), fromScript: z.string() }),
  async handler(input: { who: string }, ctx: { scriptId: string }) {
    return {
      message: \`Hello, \${input.who}!\`,
      fromScript: ctx.scriptId,
    };
  },
};
`,
      "utf8",
    );

    // Named `action` export in .mjs using zod
    await writeFile(
      path.join(env.actionsDir, "sum.mjs"),
      `import { z } from "zod";

export const action = {
  name: "sum-numbers",
  description: "Add two numbers",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  outputSchema: z.object({ total: z.number() }),
  handler(input) {
    return { total: input.a + input.b };
  },
};
`,
      "utf8",
    );

    // Custom Action with intentionally broken output to test outputSchema enforcement
    await writeFile(
      path.join(env.actionsDir, "bad-output.ts"),
      `import { z } from "zod";

export default {
  name: "bad-output",
  inputSchema: z.object({}),
  outputSchema: z.object({ count: z.number() }),
  handler() {
    return { count: "not-a-number" };
  },
};
`,
      "utf8",
    );

    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "action-caller",
      matches: ["https://example.com/*"],
      capabilities: ["action.greet", "action.sum-numbers", "action.bad-output"],
    });
    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "unauthorized-caller",
      matches: ["https://example.com/*"],
      capabilities: ["action.sum-numbers"],
    });

    const daemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${env.pairingToken}`,
      "Content-Type": "application/json",
    };

    // GET /api/status lists all loaded actions and zero actionErrors
    const statusRes = await fetch(`${addr.url}/api/status`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      ok: boolean;
      actions: Array<{ name: string; capability: string; description?: string }>;
      actionErrors: unknown[];
      registeredCapabilities: string[];
    };
    expect(statusJson.actionErrors).toEqual([]);
    expect(statusJson.actions.map((a) => a.capability)).toEqual([
      "action.bad-output",
      "action.greet",
      "action.sum-numbers",
    ]);
    expect(statusJson.registeredCapabilities).toContain("action.greet");

    // 1. Default export TS action executes with typed output + ctx
    const greetRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "action-caller",
        url: "https://example.com/page",
        capability: "action.greet",
        payload: { who: "websmith" },
      }),
    });
    expect(greetRes.status).toBe(200);
    expect(await greetRes.json()).toEqual({
      ok: true,
      result: { message: "Hello, websmith!", fromScript: "action-caller" },
    });

    // 2. Named export MJS action executes
    const sumRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "action-caller",
        url: "https://example.com/page",
        capability: "action.sum-numbers",
        payload: { a: 17, b: 25 },
      }),
    });
    expect(sumRes.status).toBe(200);
    expect(await sumRes.json()).toEqual({ ok: true, result: { total: 42 } });

    // 3. Zod input validation failure -> 400 INVALID_PAYLOAD
    const badInputRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "action-caller",
        url: "https://example.com/page",
        capability: "action.greet",
        payload: { who: "" },
      }),
    });
    expect(badInputRes.status).toBe(400);
    expect(await badInputRes.json()).toMatchObject({
      ok: false,
      code: "INVALID_PAYLOAD",
      details: {
        issues: expect.arrayContaining([expect.objectContaining({ path: "who" })]),
      },
    });

    // 4. Output schema mismatch -> 500 INVALID_CAPABILITY_OUTPUT
    const badOutputRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "action-caller",
        url: "https://example.com/page",
        capability: "action.bad-output",
        payload: {},
      }),
    });
    expect(badOutputRes.status).toBe(500);
    expect(await badOutputRes.json()).toMatchObject({
      ok: false,
      code: "INVALID_CAPABILITY_OUTPUT",
    });

    // 5. Unauthorized script without action.greet in Manifest -> 403 CAPABILITY_NOT_ALLOWED
    const deniedRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "unauthorized-caller",
        url: "https://example.com/page",
        capability: "action.greet",
        payload: { who: "intruder" },
      }),
    });
    expect(deniedRes.status).toBe(403);
    expect(await deniedRes.json()).toMatchObject({
      ok: false,
      code: "CAPABILITY_NOT_ALLOWED",
    });
  });

  it("surfaces invalid Custom Action files in /api/status and /api/deploy without crashing Daemon, and hot-reloads edits on deploy", async () => {
    const env = await makeTempEnv();

    const greetPath = path.join(env.actionsDir, "greet.ts");
    const brokenPath = path.join(env.actionsDir, "broken.ts");
    const badSchemaPath = path.join(env.actionsDir, "bad-contract.ts");

    await writeFile(
      greetPath,
      `import { z } from "zod";
export default {
  name: "greet",
  inputSchema: z.object({ who: z.string() }),
  outputSchema: z.object({ message: z.string() }),
  handler: ({ who }: { who: string }) => ({ message: \`v1:\${who}\` }),
};
`,
      "utf8",
    );

    // Syntax error action
    await writeFile(brokenPath, `export default (((\n`, "utf8");

    // Invalid contract action (bad name + missing outputSchema)
    await writeFile(
      badSchemaPath,
      `export default { name: "Bad_Name", handler: () => ({}) };\n`,
      "utf8",
    );

    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "caller",
      matches: ["https://example.com/*"],
      capabilities: ["action.greet"],
    });

    // Daemon starts cleanly despite invalid action files
    const daemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();
    const authHeaders = {
      Authorization: `Bearer ${env.pairingToken}`,
      "Content-Type": "application/json",
    };

    // Valid sibling action still works
    const v1Res = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "caller",
        url: "https://example.com/page",
        capability: "action.greet",
        payload: { who: "world" },
      }),
    });
    expect(v1Res.status).toBe(200);
    expect(await v1Res.json()).toEqual({ ok: true, result: { message: "v1:world" } });

    // Status surfaces both the loaded action and the two action errors
    const status1 = await fetch(`${addr.url}/api/status`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    const status1Json = (await status1.json()) as {
      actions: Array<{ name: string }>;
      actionErrors: Array<{ fileName: string; message: string }>;
    };
    expect(status1Json.actions.map((a) => a.name)).toEqual(["greet"]);
    expect(status1Json.actionErrors.map((e) => e.fileName).sort()).toEqual([
      "bad-contract.ts",
      "broken.ts",
    ]);

    // Edit greet.ts -> v2, fix broken files by removing them, and call POST /api/deploy
    await writeFile(
      greetPath,
      `import { z } from "zod";
export default {
  name: "greet",
  inputSchema: z.object({ who: z.string() }),
  outputSchema: z.object({ message: z.string() }),
  handler: ({ who }: { who: string }) => ({ message: \`v2:\${who}\` }),
};
`,
      "utf8",
    );
    await unlink(brokenPath);
    await unlink(badSchemaPath);

    const deployRes = await fetch(`${addr.url}/api/deploy`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reload: false }),
    });
    expect(deployRes.status).toBe(200);
    const deployJson = (await deployRes.json()) as {
      ok: boolean;
      actions: Array<{ name: string; capability: string }>;
      actionErrors: unknown[];
    };
    expect(deployJson.ok).toBe(true);
    expect(deployJson.actions.map((a) => a.capability)).toEqual(["action.greet"]);
    expect(deployJson.actionErrors).toEqual([]);

    // Hot-reloaded action serves v2 immediately
    const v2Res = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "caller",
        url: "https://example.com/page",
        capability: "action.greet",
        payload: { who: "world" },
      }),
    });
    expect(v2Res.status).toBe(200);
    expect(await v2Res.json()).toEqual({ ok: true, result: { message: "v2:world" } });

    // Deleting greet.ts + deploy unregisters action.greet (returns 501)
    await unlink(greetPath);
    const deployAfterDelete = await fetch(`${addr.url}/api/deploy`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reload: false }),
    });
    expect(deployAfterDelete.status).toBe(200);

    const removedRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "caller",
        url: "https://example.com/page",
        capability: "action.greet",
        payload: { who: "world" },
      }),
    });
    expect(removedRes.status).toBe(501);
    expect(await removedRes.json()).toMatchObject({
      ok: false,
      code: "CAPABILITY_NOT_IMPLEMENTED",
    });
  });

  it("supports defineCustomAction imports and reports duplicate action names cleanly", async () => {
    const env = await makeTempEnv();

    await writeFile(
      path.join(env.actionsDir, "a-helper.ts"),
      `import { defineCustomAction } from "@websmith/daemon";
import { z } from "zod";

export default defineCustomAction({
  name: "echo-tag",
  description: "Echo with a tag",
  inputSchema: z.object({ text: z.string() }),
  outputSchema: z.object({ tagged: z.string() }),
  handler: ({ text }) => ({ tagged: \`[tag] \${text}\` }),
});
`,
      "utf8",
    );

    await writeFile(
      path.join(env.actionsDir, "b-duplicate.ts"),
      `import { z } from "zod";

export default {
  name: "echo-tag",
  inputSchema: z.object({ text: z.string() }),
  outputSchema: z.object({ tagged: z.string() }),
  handler: ({ text }: { text: string }) => ({ tagged: text }),
};
`,
      "utf8",
    );

    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "tagger",
      matches: ["https://example.com/*"],
      capabilities: ["action.echo-tag"],
    });

    const daemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(daemon);
    const addr = await daemon.start();

    const statusRes = await fetch(`${addr.url}/api/status`, {
      headers: { Authorization: `Bearer ${env.pairingToken}` },
    });
    const statusJson = (await statusRes.json()) as {
      actions: Array<{ name: string; fileName: string }>;
      actionErrors: Array<{ fileName: string; name?: string; message: string }>;
    };
    expect(statusJson.actions).toEqual([
      expect.objectContaining({ name: "echo-tag", fileName: "a-helper.ts" }),
    ]);
    expect(statusJson.actionErrors).toEqual([
      expect.objectContaining({
        fileName: "b-duplicate.ts",
        name: "echo-tag",
        message: expect.stringMatching(/Duplicate Custom Action name/i),
      }),
    ]);

    const callRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.pairingToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        scriptId: "tagger",
        url: "https://example.com/page",
        capability: "action.echo-tag",
        payload: { text: "hello" },
      }),
    });
    expect(callRes.status).toBe(200);
    expect(await callRes.json()).toEqual({ ok: true, result: { tagged: "[tag] hello" } });
  });
});
