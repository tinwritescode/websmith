import { afterEach, describe, expect, it } from "vitest";
import {
  BridgeError,
  type BridgeTransport,
  createBridge,
  installGlobalErrorHandlers,
} from "../src/index.js";

const globalRecord = globalThis as Record<string, unknown>;

afterEach(() => {
  delete globalRecord.__WEBSMITH_TRANSPORT__;
  delete globalRecord.__WEBSMITH_SCRIPT_ID__;
});

describe("Bridge SDK — createBridge & installGlobalErrorHandlers", () => {
  it("sends typed bridge.call messages over injected transport and unwraps data or throws BridgeError", async () => {
    const sent: unknown[] = [];
    const transport: BridgeTransport = {
      async sendMessage<TResponse>(message: unknown): Promise<TResponse> {
        sent.push(message);
        const req = message as { capability?: string };
        if (req.capability === "apps.list") {
          return { ok: true, data: { apps: [{ id: "zed", name: "Zed" }] } } as TResponse;
        }
        return {
          ok: false,
          error: {
            code: "CAPABILITY_NOT_ALLOWED",
            message: "Capability not allowlisted",
            details: { capability: req.capability },
          },
        } as TResponse;
      },
    };

    const client = createBridge({
      scriptId: "github-launcher",
      transport,
      getUrl: () => "https://github.com/tinwritescode/websmith",
    });

    const result = await client.call<{ apps: Array<{ id: string; name: string }> }>("apps.list", {
      includeDisabled: false,
    });
    expect(result).toEqual({ apps: [{ id: "zed", name: "Zed" }] });
    expect(sent[0]).toEqual({
      type: "websmith:bridge.call",
      scriptId: "github-launcher",
      url: "https://github.com/tinwritescode/websmith",
      capability: "apps.list",
      payload: { includeDisabled: false },
    });

    await expect(client.call("repos.clone", { repo: "a/b" })).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof BridgeError &&
        err.code === "CAPABILITY_NOT_ALLOWED" &&
        err.message === "Capability not allowlisted" &&
        JSON.stringify(err.details) === JSON.stringify({ capability: "repos.clone" })
      );
    });
  });

  it("uses globalThis.__WEBSMITH_TRANSPORT__ and captures __WEBSMITH_SCRIPT_ID__ at creation time", async () => {
    const sent: unknown[] = [];
    globalRecord.__WEBSMITH_TRANSPORT__ = {
      async sendMessage(message: unknown) {
        sent.push(message);
        return { ok: true, data: "ok" };
      },
    } satisfies BridgeTransport;

    globalRecord.__WEBSMITH_SCRIPT_ID__ = "script-alpha";
    const alphaBridge = createBridge({ getUrl: () => "https://example.com/a" });

    // Another script runs afterwards and changes the global ID
    globalRecord.__WEBSMITH_SCRIPT_ID__ = "script-beta";
    const betaBridge = createBridge({ getUrl: () => "https://example.com/b" });

    await alphaBridge.call("storage.get", { key: "k" });
    await betaBridge.call("storage.get", { key: "k" });

    expect((sent[0] as { scriptId: string }).scriptId).toBe("script-alpha");
    expect((sent[1] as { scriptId: string }).scriptId).toBe("script-beta");
  });

  it("forwards bridge.log messages with level, message, meta, stack, and page URL without throwing on transport errors", async () => {
    const sent: unknown[] = [];
    const transport: BridgeTransport = {
      async sendMessage(message: unknown) {
        sent.push(message);
        if ((message as { level?: string }).level === "warn") {
          throw new Error("background asleep");
        }
        return { ok: true };
      },
    };

    const client = createBridge({
      scriptId: "logger-script",
      transport,
      getUrl: () => "https://github.com/org/repo",
    });

    client.log("info", "mounted button", { count: 2 });
    client.log("warn", "transient disconnect");
    await Promise.resolve();

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      type: "websmith:bridge.log",
      scriptId: "logger-script",
      level: "info",
      message: "mounted button",
      url: "https://github.com/org/repo",
      meta: { count: 2 },
    });
  });

  it("subscribes to pushed events via bridge.onEvent and cleanly unsubscribes", () => {
    const listeners = new Set<(message: unknown) => void>();
    const transport: BridgeTransport = {
      async sendMessage() {
        return { ok: true, data: null };
      },
      onMessage(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };

    const client = createBridge({ scriptId: "event-script", transport });
    const received: unknown[] = [];
    const unsubscribe = client.onEvent("clone.progress", (event) => {
      received.push(event);
    });

    expect(listeners.size).toBe(1);

    for (const listener of listeners) {
      listener({
        type: "websmith:event",
        event: { type: "clone.progress", cloneId: "c1", stage: "cloning", message: "50%" },
      });
      listener({
        type: "websmith:event",
        event: { type: "heartbeat", timestamp: "2026-01-01T00:00:00.000Z" },
      });
    }

    expect(received).toEqual([
      { type: "clone.progress", cloneId: "c1", stage: "cloning", message: "50%" },
    ]);

    unsubscribe();
    expect(listeners.size).toBe(0);
  });

  it("installGlobalErrorHandlers forwards uncaught error and unhandledrejection with stack and URL and tears down cleanly", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const transport: BridgeTransport = {
      async sendMessage(message: unknown) {
        sent.push(message as Record<string, unknown>);
        return { ok: true };
      },
    };

    const client = createBridge({
      scriptId: "faulty-script",
      transport,
      getUrl: () => "https://github.com/org/repo/pull/42",
    });

    const target = new EventTarget();
    const added = new Map<string, number>();
    const origAdd = target.addEventListener.bind(target);
    const origRemove = target.removeEventListener.bind(target);
    target.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject) => {
      added.set(type, (added.get(type) ?? 0) + 1);
      return origAdd(type, listener);
    }) as typeof target.addEventListener;
    target.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject) => {
      added.set(type, (added.get(type) ?? 0) - 1);
      return origRemove(type, listener);
    }) as typeof target.removeEventListener;

    const uninstall = installGlobalErrorHandlers(client, target);

    const boom = new Error("DOM node missing");
    const errEvent = Object.assign(new Event("error"), {
      message: boom.message,
      error: boom,
      filename: "github-launcher.js",
      lineno: 18,
      colno: 4,
    });
    target.dispatchEvent(errEvent);

    const rejErr = new Error("Network timeout");
    const rejEvent = Object.assign(new Event("unhandledrejection"), {
      reason: rejErr,
    });
    target.dispatchEvent(rejEvent);

    await Promise.resolve();

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      type: "websmith:bridge.log",
      scriptId: "faulty-script",
      level: "error",
      message: "DOM node missing",
      url: "https://github.com/org/repo/pull/42",
      stack: boom.stack,
    });
    expect(sent[1]).toMatchObject({
      type: "websmith:bridge.log",
      scriptId: "faulty-script",
      level: "error",
      message: "Network timeout",
      url: "https://github.com/org/repo/pull/42",
      stack: rejErr.stack,
    });

    uninstall();
    expect(added.get("error")).toBe(0);
    expect(added.get("unhandledrejection")).toBe(0);

    // Events after uninstall are ignored
    target.dispatchEvent(Object.assign(new Event("error"), { message: "after teardown" }));
    expect(sent).toHaveLength(2);
  });
});
