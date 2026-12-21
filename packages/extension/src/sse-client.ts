import { type ExtensionDaemonEvent, ExtensionDaemonEventSchema } from "./schemas.js";

export type SseConnectionStatus = "disconnected" | "connecting" | "connected" | "unauthorized";

export interface SseClientOptions {
  readonly daemonUrl: string;
  readonly pairingToken: string;
  readonly fetchImpl?: typeof fetch;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly onEvent: (event: ExtensionDaemonEvent) => void;
  readonly onStatusChange?: (status: SseConnectionStatus, detail?: string) => void;
}

export interface SseClient {
  start(): void;
  stop(): void;
  isRunning(): boolean;
  getStatus(): SseConnectionStatus;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseSseBlock(rawBlock: string): ExtensionDaemonEvent | null {
  const lines = rawBlock.split(/\r?\n/);
  const dataLines: string[] = [];

  for (const line of lines) {
    if (line.length === 0 || line.startsWith(":")) {
      continue;
    }
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) {
      continue;
    }
    const field = line.slice(0, colonIdx).trim();
    const rawValue = line.slice(colonIdx + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }

  try {
    const parsedJson: unknown = JSON.parse(dataLines.join("\n"));
    const validated = ExtensionDaemonEventSchema.safeParse(parsedJson);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

export function createSseClient(options: SseClientOptions): SseClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const baseDelayMs = options.reconnectBaseDelayMs ?? 500;
  const maxDelayMs = options.reconnectMaxDelayMs ?? 30_000;

  let running = false;
  let status: SseConnectionStatus = "disconnected";
  let abortController: AbortController | null = null;

  function setStatus(next: SseConnectionStatus, detail?: string): void {
    status = next;
    options.onStatusChange?.(next, detail);
  }

  async function runLoop(signal: AbortSignal): Promise<void> {
    let attempt = 0;

    while (!signal.aborted) {
      setStatus("connecting");
      try {
        const response = await fetchImpl(`${options.daemonUrl}/api/events`, {
          method: "GET",
          headers: {
            Accept: "text/event-stream",
            Authorization: `Bearer ${options.pairingToken}`,
          },
          signal,
        });

        if (response.status === 401 || response.status === 403) {
          setStatus("unauthorized", "Invalid or expired Pairing Token");
          running = false;
          return;
        }

        if (!response.ok || !response.body) {
          throw new Error(`Daemon SSE returned HTTP ${response.status}`);
        }

        attempt = 0;
        setStatus("connected");

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        try {
          while (!signal.aborted) {
            const { value, done } = await reader.read();
            if (done) {
              break;
            }
            buffer += decoder.decode(value, { stream: true });

            let separatorMatch = /\r?\n\r?\n/.exec(buffer);
            while (separatorMatch !== null) {
              const block = buffer.slice(0, separatorMatch.index);
              buffer = buffer.slice(separatorMatch.index + separatorMatch[0].length);
              const event = parseSseBlock(block);
              if (event) {
                options.onEvent(event);
              }
              separatorMatch = /\r?\n\r?\n/.exec(buffer);
            }
          }
        } finally {
          reader.releaseLock();
        }
      } catch (error) {
        if (signal.aborted) {
          break;
        }
        const message = error instanceof Error ? error.message : String(error);
        setStatus("disconnected", message);
      }

      if (signal.aborted) {
        break;
      }

      setStatus("disconnected");
      const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(attempt, 8));
      attempt += 1;
      await sleep(delayMs, signal);
    }

    running = false;
    setStatus("disconnected");
  }

  return {
    start() {
      if (running) {
        return;
      }
      running = true;
      abortController = new AbortController();
      void runLoop(abortController.signal);
    },

    stop() {
      running = false;
      if (abortController) {
        abortController.abort();
        abortController = null;
      }
      setStatus("disconnected");
    },

    isRunning() {
      return running;
    },

    getStatus() {
      return status;
    },
  };
}
