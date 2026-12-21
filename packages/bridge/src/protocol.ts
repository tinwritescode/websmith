export type BridgeLogLevel = "debug" | "info" | "warn" | "error";

export interface BridgeCallRequestMessage {
  readonly type: "websmith:bridge.call";
  readonly scriptId: string;
  readonly url: string;
  readonly capability: string;
  readonly payload?: unknown;
}

export interface BridgeErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

export type BridgeCallResponseMessage<TData = unknown> =
  | {
      readonly ok: true;
      readonly data: TData;
    }
  | {
      readonly ok: false;
      readonly error: BridgeErrorPayload;
    };

export interface BridgeLogRequestMessage {
  readonly type: "websmith:bridge.log";
  readonly scriptId: string;
  readonly level: BridgeLogLevel;
  readonly message: string;
  readonly meta?: Record<string, unknown>;
  readonly url?: string;
  readonly stack?: string;
  readonly timestamp?: string;
}

export interface BridgeLogResponseMessage {
  readonly ok: boolean;
  readonly error?: string;
}

export interface BridgeEventPayload {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface BridgeEventPushMessage {
  readonly type: "websmith:event";
  readonly event: BridgeEventPayload;
}

export interface BridgeTransport {
  sendMessage<TResponse = unknown>(message: unknown): Promise<TResponse>;
  onMessage?(listener: (message: unknown) => void): () => void;
}

export class BridgeError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.details = details;
  }
}

export const WEBSMITH_EVENT_PORT_NAME = "websmith:events";

export function isBridgeEventPushMessage(value: unknown): value is BridgeEventPushMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.type !== "websmith:event") {
    return false;
  }
  const event = candidate.event;
  return (
    typeof event === "object" &&
    event !== null &&
    typeof (event as Record<string, unknown>).type === "string"
  );
}
