import type { IncomingMessage, ServerResponse } from "node:http";
import { type DaemonEvent, DaemonEventSchema } from "@websmith/core";

export interface SseHubOptions {
  readonly heartbeatIntervalMs?: number;
}

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;

export class SseHub {
  private readonly clients = new Set<ServerResponse>();
  private readonly heartbeatIntervalMs: number;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private sequence = 0;

  constructor(options: SseHubOptions = {}) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  }

  subscribe(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.write(": connected\n\n");

    this.clients.add(res);
    this.ensureHeartbeatTimer();

    const cleanup = () => {
      if (this.clients.delete(res)) {
        if (this.clients.size === 0) {
          this.stopHeartbeatTimer();
        }
      }
    };

    req.once("close", cleanup);
    res.once("close", cleanup);
    res.once("error", cleanup);
  }

  broadcast(event: DaemonEvent): void {
    const validated = DaemonEventSchema.parse(event);
    this.sequence += 1;
    const frame = `id: ${this.sequence}\nevent: ${validated.type}\ndata: ${JSON.stringify(validated)}\n\n`;

    for (const client of [...this.clients]) {
      if (client.writableEnded || client.destroyed) {
        this.clients.delete(client);
        continue;
      }
      try {
        client.write(frame);
      } catch {
        this.clients.delete(client);
        try {
          client.end();
        } catch {
          // Ignore secondary close errors
        }
      }
    }

    if (this.clients.size === 0) {
      this.stopHeartbeatTimer();
    }
  }

  clientCount(): number {
    return this.clients.size;
  }

  closeAll(): void {
    this.stopHeartbeatTimer();
    for (const client of [...this.clients]) {
      this.clients.delete(client);
      if (!client.writableEnded && !client.destroyed) {
        try {
          client.end();
        } catch {
          // Ignore close errors during shutdown
        }
      }
    }
  }

  private ensureHeartbeatTimer(): void {
    if (this.heartbeatIntervalMs <= 0 || this.heartbeatTimer !== null) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      this.broadcast({
        type: "heartbeat",
        timestamp: new Date().toISOString(),
      });
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
