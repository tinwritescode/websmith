import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { initWorkspace, readLocalConfig, scaffoldScript } from "@websmith/core";
import { afterEach, describe, expect, it } from "vitest";
import { createDaemon, type DaemonInstance } from "../src/index.js";

const tempDirs: string[] = [];
const runningDaemons: DaemonInstance[] = [];
const runningServers: http.Server[] = [];

async function makeTempEnv(): Promise<{
  root: string;
  workspacePath: string;
  localConfigPath: string;
  pairingToken: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "websmith-http-fetch-test-"));
  tempDirs.push(root);
  const workspacePath = path.join(root, "workspace");
  const localConfigPath = path.join(root, "config", "local.json");
  await initWorkspace({ workspacePath, localConfigPath });
  const localConfig = await readLocalConfig(localConfigPath);
  return {
    root,
    workspacePath,
    localConfigPath,
    pairingToken: localConfig.pairingToken,
  };
}

async function startMockTargetServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer(handler);
  runningServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${addr.port}`, server };
}

afterEach(async () => {
  for (const daemon of runningDaemons.splice(0)) {
    await daemon.stop();
  }
  for (const server of runningServers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Built-in http.fetch Capability", () => {
  it("proxies GET and POST requests with custom headers and body to an authorized Script", async () => {
    const env = await makeTempEnv();
    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "fetcher-script",
      matches: ["https://example.com/*"],
      capabilities: ["http.fetch"],
    });

    const target = await startMockTargetServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/echo") {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "X-Server-Tag": "mock-upstream",
          });
          res.end(
            JSON.stringify({
              method: req.method,
              customHeader: req.headers["x-client-token"] ?? null,
              body,
            }),
          );
          return;
        }
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
      });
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

    // GET request
    const getRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "fetcher-script",
        url: "https://example.com/page",
        capability: "http.fetch",
        payload: {
          url: `${target.url}/echo`,
          headers: { "X-Client-Token": "abc-123" },
        },
      }),
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as {
      ok: boolean;
      result: {
        status: number;
        statusText: string;
        ok: boolean;
        headers: Record<string, string>;
        body: string;
      };
    };
    expect(getJson.ok).toBe(true);
    expect(getJson.result.status).toBe(200);
    expect(getJson.result.ok).toBe(true);
    expect(getJson.result.headers["x-server-tag"]).toBe("mock-upstream");
    expect(JSON.parse(getJson.result.body)).toEqual({
      method: "GET",
      customHeader: "abc-123",
      body: "",
    });

    // POST request with JSON body
    const postRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "fetcher-script",
        url: "https://example.com/page",
        capability: "http.fetch",
        payload: {
          url: `${target.url}/echo`,
          method: "post",
          headers: {
            "Content-Type": "application/json",
            "X-Client-Token": "post-token",
          },
          body: JSON.stringify({ hello: "world" }),
        },
      }),
    });
    expect(postRes.status).toBe(200);
    const postJson = (await postRes.json()) as {
      ok: boolean;
      result: { status: number; ok: boolean; body: string };
    };
    expect(postJson.result.status).toBe(200);
    expect(postJson.result.ok).toBe(true);
    expect(JSON.parse(postJson.result.body)).toEqual({
      method: "POST",
      customHeader: "post-token",
      body: JSON.stringify({ hello: "world" }),
    });

    // Non-2xx upstream status still succeeds as an HTTP fetch response with ok: false
    const notFoundRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "fetcher-script",
        url: "https://example.com/page",
        capability: "http.fetch",
        payload: { url: `${target.url}/missing` },
      }),
    });
    expect(notFoundRes.status).toBe(200);
    expect(await notFoundRes.json()).toMatchObject({
      ok: true,
      result: {
        status: 404,
        ok: false,
        body: "not found",
      },
    });
  });

  it("rejects malformed URLs, unsafe URL schemes, GET with body, and unauthorized Scripts", async () => {
    const env = await makeTempEnv();
    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "fetcher-script",
      matches: ["https://example.com/*"],
      capabilities: ["http.fetch"],
    });
    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "no-fetch-script",
      matches: ["https://example.com/*"],
      capabilities: [],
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

    // Malformed & disallowed URL schemes -> 400 INVALID_PAYLOAD
    for (const badUrl of [
      "",
      "not-a-url",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/plain;base64,SGVsbG8=",
      "ftp://example.com/file.txt",
    ]) {
      const res = await fetch(`${addr.url}/api/capabilities/call`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          scriptId: "fetcher-script",
          url: "https://example.com/page",
          capability: "http.fetch",
          payload: { url: badUrl },
        }),
      });
      expect(res.status, `Expected 400 for URL: ${badUrl}`).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, code: "INVALID_PAYLOAD" });
    }

    // GET with body -> 400 INVALID_PAYLOAD
    const getWithBody = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "fetcher-script",
        url: "https://example.com/page",
        capability: "http.fetch",
        payload: {
          url: "https://example.com/api",
          method: "GET",
          body: "should-not-be-here",
        },
      }),
    });
    expect(getWithBody.status).toBe(400);
    expect(await getWithBody.json()).toMatchObject({ ok: false, code: "INVALID_PAYLOAD" });

    // Unauthorized script without http.fetch in Manifest -> 403 CAPABILITY_NOT_ALLOWED
    const deniedRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "no-fetch-script",
        url: "https://example.com/page",
        capability: "http.fetch",
        payload: { url: "https://example.com/api" },
      }),
    });
    expect(deniedRes.status).toBe(403);
    expect(await deniedRes.json()).toMatchObject({
      ok: false,
      code: "CAPABILITY_NOT_ALLOWED",
    });
  });

  it("enforces timeoutMs and uses injectable ctx.fetchImpl when provided", async () => {
    const env = await makeTempEnv();
    await scaffoldScript({
      workspacePath: env.workspacePath,
      id: "fetcher-script",
      matches: ["https://example.com/*"],
      capabilities: ["http.fetch"],
    });

    // Slow upstream server to test timeoutMs
    const slowTarget = await startMockTargetServer((_req, res) => {
      const timer = setTimeout(() => {
        res.writeHead(200);
        res.end("too late");
      }, 2000);
      res.on("close", () => clearTimeout(timer));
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

    const timeoutRes = await fetch(`${addr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "fetcher-script",
        url: "https://example.com/page",
        capability: "http.fetch",
        payload: {
          url: `${slowTarget.url}/slow`,
          timeoutMs: 50,
        },
      }),
    });
    expect(timeoutRes.status).toBe(504);
    expect(await timeoutRes.json()).toMatchObject({ ok: false, code: "HTTP_FETCH_TIMEOUT" });

    // Injectable fetchImpl
    const seenUrls: string[] = [];
    const customFetch: typeof fetch = async (input) => {
      seenUrls.push(String(input));
      return new Response("injected-response", {
        status: 201,
        statusText: "Created",
        headers: { "x-source": "injected" },
      });
    };

    const injectedDaemon = await createDaemon({
      port: 0,
      localConfigPath: env.localConfigPath,
      fetchImpl: customFetch,
      heartbeatIntervalMs: 0,
    });
    runningDaemons.push(injectedDaemon);
    const injectedAddr = await injectedDaemon.start();

    const injectedRes = await fetch(`${injectedAddr.url}/api/capabilities/call`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scriptId: "fetcher-script",
        url: "https://example.com/page",
        capability: "http.fetch",
        payload: { url: "https://upstream.invalid/data" },
      }),
    });
    expect(injectedRes.status).toBe(200);
    expect(seenUrls).toEqual(["https://upstream.invalid/data"]);
    expect(await injectedRes.json()).toEqual({
      ok: true,
      result: {
        status: 201,
        statusText: "Created",
        ok: true,
        headers: {
          "content-type": "text/plain;charset=UTF-8",
          "x-source": "injected",
        },
        body: "injected-response",
      },
    });
  });
});
