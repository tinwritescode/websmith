import crypto from "node:crypto";
import { type LogEntry, LogEntrySchema, type LogLevel } from "@websmith/core";

export interface LogBufferOptions {
  readonly maxEntriesPerScript?: number;
  readonly maxTotalEntries?: number;
}

export interface LogAppendInput {
  readonly id?: string;
  readonly timestamp?: string;
  readonly scriptId: string;
  readonly level: LogLevel;
  readonly message: string;
  readonly meta?: Record<string, unknown>;
  readonly url?: string;
  readonly stack?: string;
}

export interface LogQueryOptions {
  readonly scriptId?: string;
  readonly level?: LogLevel;
  readonly limit?: number;
}

export const DEFAULT_MAX_LOGS_PER_SCRIPT = 200;
export const DEFAULT_MAX_TOTAL_LOGS = 1000;

export class LogBuffer {
  private readonly maxEntriesPerScript: number;
  private readonly maxTotalEntries: number;
  private readonly entries: LogEntry[] = [];
  private readonly perScriptCounts = new Map<string, number>();

  constructor(options: LogBufferOptions = {}) {
    const perScript = options.maxEntriesPerScript ?? DEFAULT_MAX_LOGS_PER_SCRIPT;
    const total = options.maxTotalEntries ?? DEFAULT_MAX_TOTAL_LOGS;
    if (!Number.isInteger(perScript) || perScript < 1) {
      throw new Error(`maxEntriesPerScript must be a positive integer (received ${perScript})`);
    }
    if (!Number.isInteger(total) || total < 1) {
      throw new Error(`maxTotalEntries must be a positive integer (received ${total})`);
    }
    this.maxEntriesPerScript = perScript;
    this.maxTotalEntries = total;
  }

  append(input: LogAppendInput): LogEntry {
    const entry = LogEntrySchema.parse({
      id: input.id ?? crypto.randomUUID(),
      timestamp: input.timestamp ?? new Date().toISOString(),
      scriptId: input.scriptId,
      level: input.level,
      message: input.message,
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
      ...(input.url !== undefined ? { url: input.url } : {}),
      ...(input.stack !== undefined ? { stack: input.stack } : {}),
    });

    this.entries.push(entry);
    this.perScriptCounts.set(entry.scriptId, (this.perScriptCounts.get(entry.scriptId) ?? 0) + 1);

    // Enforce per-script cap by evicting oldest entry for this scriptId
    while ((this.perScriptCounts.get(entry.scriptId) ?? 0) > this.maxEntriesPerScript) {
      const idx = this.entries.findIndex((item) => item.scriptId === entry.scriptId);
      if (idx === -1) {
        break;
      }
      this.removeAt(idx);
    }

    // Enforce global cap by evicting oldest entry overall
    while (this.entries.length > this.maxTotalEntries) {
      this.removeAt(0);
    }

    return entry;
  }

  query(options: LogQueryOptions = {}): { entries: LogEntry[]; total: number } {
    let filtered = this.entries;
    if (options.scriptId !== undefined) {
      filtered = filtered.filter((entry) => entry.scriptId === options.scriptId);
    }
    if (options.level !== undefined) {
      filtered = filtered.filter((entry) => entry.level === options.level);
    }

    const total = filtered.length;
    if (options.limit !== undefined && filtered.length > options.limit) {
      return {
        entries: filtered.slice(filtered.length - options.limit),
        total,
      };
    }

    return {
      entries: [...filtered],
      total,
    };
  }

  size(): number {
    return this.entries.length;
  }

  clear(): void {
    this.entries.length = 0;
    this.perScriptCounts.clear();
  }

  private removeAt(index: number): void {
    const [removed] = this.entries.splice(index, 1);
    if (!removed) {
      return;
    }
    const nextCount = (this.perScriptCounts.get(removed.scriptId) ?? 1) - 1;
    if (nextCount <= 0) {
      this.perScriptCounts.delete(removed.scriptId);
    } else {
      this.perScriptCounts.set(removed.scriptId, nextCount);
    }
  }
}
