import {
  type BridgeCallRequestMessage,
  type BridgeCallResponseMessage,
  BridgeError,
  type BridgeLogLevel,
  type BridgeLogRequestMessage,
  type BridgeTransport,
  isBridgeEventPushMessage,
  WEBSMITH_EVENT_PORT_NAME,
} from "./protocol.js";

export interface CreateBridgeOptions {
  readonly scriptId?: string;
  readonly transport?: BridgeTransport;
  readonly getUrl?: () => string;
}

export interface WebsmithBridge {
  readonly scriptId: string;
  call<TResult = unknown>(capability: string, payload?: unknown): Promise<TResult>;
  log(level: BridgeLogLevel, message: string, meta?: Record<string, unknown>): void;
  onEvent(type: string, handler: (event: unknown) => void): () => void;
}

interface RuntimePortLike {
  onMessage?: {
    addListener(listener: (message: unknown) => void): void;
    removeListener(listener: (message: unknown) => void): void;
  };
  disconnect?(): void;
}

interface RuntimeLike {
  sendMessage?(message: unknown): Promise<unknown> | undefined;
  connect?(connectInfo?: { name?: string }): RuntimePortLike;
  onMessage?: {
    addListener(listener: (message: unknown) => void): void;
    removeListener(listener: (message: unknown) => void): void;
  };
  lastError?: { message?: string };
}

interface WebExtGlobalLike {
  __WEBSMITH_TRANSPORT__?: BridgeTransport;
  __WEBSMITH_SCRIPT_ID__?: string;
  browser?: { runtime?: RuntimeLike };
  chrome?: { runtime?: RuntimeLike };
  location?: { href?: string };
}

function getGlobal(): WebExtGlobalLike {
  return globalThis as unknown as WebExtGlobalLike;
}

function readGlobalScriptId(): string | undefined {
  const value = getGlobal().__WEBSMITH_SCRIPT_ID__;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function getWebExtensionRuntime(): RuntimeLike | null {
  const g = getGlobal();
  if (g.browser?.runtime?.sendMessage) {
    return g.browser.runtime;
  }
  if (g.chrome?.runtime?.sendMessage) {
    return g.chrome.runtime;
  }
  return null;
}

export function createWebExtensionTransport(): BridgeTransport {
  return {
    sendMessage<TResponse = unknown>(message: unknown): Promise<TResponse> {
      const runtime = getWebExtensionRuntime();
      if (!runtime?.sendMessage) {
        return Promise.reject(
          new BridgeError(
            "TRANSPORT_UNAVAILABLE",
            "No WebExtension runtime or __WEBSMITH_TRANSPORT__ is available",
          ),
        );
      }

      try {
        const result = runtime.sendMessage(message);
        if (result && typeof (result as Promise<TResponse>).then === "function") {
          return result as Promise<TResponse>;
        }
        return Promise.resolve(result as TResponse);
      } catch (error) {
        return Promise.reject(
          new BridgeError(
            "TRANSPORT_ERROR",
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    },

    onMessage(listener: (message: unknown) => void): () => void {
      const runtime = getWebExtensionRuntime();
      if (!runtime) {
        return () => {};
      }

      if (runtime.onMessage?.addListener && runtime.onMessage?.removeListener) {
        runtime.onMessage.addListener(listener);
        return () => {
          runtime.onMessage?.removeListener(listener);
        };
      }

      if (runtime.connect) {
        const port = runtime.connect({ name: WEBSMITH_EVENT_PORT_NAME });
        port.onMessage?.addListener(listener);
        return () => {
          port.onMessage?.removeListener(listener);
          port.disconnect?.();
        };
      }

      return () => {};
    },
  };
}

function defaultGetUrl(): string {
  const href = getGlobal().location?.href;
  return typeof href === "string" ? href : "";
}

function parseCallResponse<TResult>(raw: unknown): TResult {
  if (typeof raw !== "object" || raw === null || !("ok" in raw)) {
    throw new BridgeError("INVALID_RESPONSE", "Malformed response from websmith Extension bridge");
  }
  const response = raw as BridgeCallResponseMessage<TResult>;
  if (response.ok) {
    return response.data;
  }
  const err = response.error;
  throw new BridgeError(
    err?.code || "BRIDGE_ERROR",
    err?.message || "Bridge capability call failed",
    err?.details,
  );
}

export function createBridge(options: CreateBridgeOptions = {}): WebsmithBridge {
  const capturedScriptId = options.scriptId ?? readGlobalScriptId();
  const explicitTransport = options.transport;
  const getUrl = options.getUrl ?? defaultGetUrl;

  const handlersByType = new Map<string, Set<(event: unknown) => void>>();
  let detachTransportListener: (() => void) | null = null;
  let activeTransportForEvents: BridgeTransport | null = null;

  function resolveScriptId(): string {
    return capturedScriptId ?? readGlobalScriptId() ?? "unknown";
  }

  function resolveTransport(): BridgeTransport {
    return explicitTransport ?? getGlobal().__WEBSMITH_TRANSPORT__ ?? createWebExtensionTransport();
  }

  function dispatchIncomingMessage(message: unknown): void {
    if (!isBridgeEventPushMessage(message)) {
      return;
    }
    const { event } = message;
    const exactHandlers = handlersByType.get(event.type);
    if (exactHandlers) {
      for (const handler of [...exactHandlers]) {
        handler(event);
      }
    }
    const wildcardHandlers = handlersByType.get("*");
    if (wildcardHandlers) {
      for (const handler of [...wildcardHandlers]) {
        handler(event);
      }
    }
  }

  function ensureEventListenerAttached(): void {
    if (detachTransportListener !== null) {
      return;
    }
    const transport = resolveTransport();
    if (!transport.onMessage) {
      return;
    }
    activeTransportForEvents = transport;
    detachTransportListener = transport.onMessage(dispatchIncomingMessage);
  }

  function maybeDetachEventListener(): void {
    if (handlersByType.size > 0) {
      return;
    }
    if (detachTransportListener !== null) {
      detachTransportListener();
      detachTransportListener = null;
      activeTransportForEvents = null;
    }
  }

  return {
    get scriptId(): string {
      return resolveScriptId();
    },

    async call<TResult = unknown>(capability: string, payload?: unknown): Promise<TResult> {
      const transport = resolveTransport();
      const message: BridgeCallRequestMessage = {
        type: "websmith:bridge.call",
        scriptId: resolveScriptId(),
        url: getUrl(),
        capability,
        ...(payload !== undefined ? { payload } : {}),
      };

      const raw = await transport.sendMessage<BridgeCallResponseMessage<TResult>>(message);
      return parseCallResponse<TResult>(raw);
    },

    log(level: BridgeLogLevel, message: string, meta?: Record<string, unknown>): void {
      const transport = resolveTransport();
      const url = typeof meta?.url === "string" ? meta.url : getUrl();
      const stack = typeof meta?.stack === "string" ? meta.stack : undefined;

      const payload: BridgeLogRequestMessage = {
        type: "websmith:bridge.log",
        scriptId: resolveScriptId(),
        level,
        message,
        ...(meta !== undefined ? { meta } : {}),
        ...(url.length > 0 ? { url } : {}),
        ...(stack !== undefined ? { stack } : {}),
        timestamp: new Date().toISOString(),
      };

      try {
        void transport.sendMessage(payload).catch(() => {
          // Swallow logging transport failures to prevent recursive error loops
        });
      } catch {
        // Swallow synchronous transport errors during logging
      }
    },

    onEvent(type: string, handler: (event: unknown) => void): () => void {
      let set = handlersByType.get(type);
      if (!set) {
        set = new Set();
        handlersByType.set(type, set);
      }
      set.add(handler);

      // Re-attach if transport changed and we had no active listener
      if (detachTransportListener === null || activeTransportForEvents === null) {
        ensureEventListenerAttached();
      }

      let active = true;
      return () => {
        if (!active) {
          return;
        }
        active = false;
        const current = handlersByType.get(type);
        if (current) {
          current.delete(handler);
          if (current.size === 0) {
            handlersByType.delete(type);
          }
        }
        maybeDetachEventListener();
      };
    },
  };
}

export const bridge: WebsmithBridge = createBridge();
