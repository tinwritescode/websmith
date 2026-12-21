import {
  type CapabilityId,
  type DaemonEvent,
  formatZodError,
  type LocalConfig,
  type WorkspaceConfig,
} from "@websmith/core";
import type { z } from "zod";
import { DaemonError, type OsRunner } from "../types.js";

export interface CapabilityContext {
  readonly scriptId: string;
  readonly url: string;
  readonly allowedCapabilities: ReadonlySet<string>;
  readonly hasCapability: (capability: string) => boolean;
  readonly workspacePath: string;
  readonly localConfigPath: string;
  readonly localStateDir: string;
  readonly getLocalConfig: () => Promise<LocalConfig>;
  readonly updateLocalConfig: (
    updater: (current: LocalConfig) => LocalConfig | Promise<LocalConfig>,
  ) => Promise<LocalConfig>;
  readonly getWorkspaceConfig: () => Promise<WorkspaceConfig>;
  readonly emitEvent: (event: DaemonEvent) => void;
  readonly osRunner: OsRunner;
  readonly fetchImpl: typeof fetch;
}

export interface CapabilityHandler<TInput = unknown, TOutput = unknown> {
  readonly id: CapabilityId;
  readonly inputSchema?: z.ZodType<TInput, z.ZodTypeDef, unknown>;
  readonly outputSchema?: z.ZodType<TOutput, z.ZodTypeDef, unknown>;
  readonly handle: (input: TInput, ctx: CapabilityContext) => Promise<TOutput> | TOutput;
}

export type DynamicCapabilityResolver = (
  capability: CapabilityId,
) => CapabilityHandler | undefined | Promise<CapabilityHandler | undefined>;

export interface ReloadHookContext {
  readonly workspacePath: string;
  readonly localConfigPath: string;
  readonly scriptId?: string;
}

export type ReloadHook = (context: ReloadHookContext) => void | Promise<void>;

export class CapabilityRegistry {
  private readonly handlers = new Map<CapabilityId, CapabilityHandler>();
  private readonly dynamicResolvers: DynamicCapabilityResolver[] = [];
  private readonly reloadHooks: ReloadHook[] = [];

  registerCapability<TInput = unknown, TOutput = unknown>(
    handler: CapabilityHandler<TInput, TOutput>,
  ): void {
    this.handlers.set(handler.id, handler as CapabilityHandler);
  }

  unregisterCapability(id: CapabilityId): boolean {
    return this.handlers.delete(id);
  }

  has(id: CapabilityId): boolean {
    return this.handlers.has(id);
  }

  registerDynamicCapabilityResolver(resolver: DynamicCapabilityResolver): () => void {
    this.dynamicResolvers.push(resolver);
    return () => {
      const idx = this.dynamicResolvers.indexOf(resolver);
      if (idx !== -1) {
        this.dynamicResolvers.splice(idx, 1);
      }
    };
  }

  onReload(hook: ReloadHook): () => void {
    this.reloadHooks.push(hook);
    return () => {
      const idx = this.reloadHooks.indexOf(hook);
      if (idx !== -1) {
        this.reloadHooks.splice(idx, 1);
      }
    };
  }

  async runReloadHooks(context: ReloadHookContext): Promise<void> {
    for (const hook of [...this.reloadHooks]) {
      await hook(context);
    }
  }

  listRegistered(): CapabilityId[] {
    return [...this.handlers.keys()].sort((a, b) => a.localeCompare(b));
  }

  async resolve(capability: CapabilityId): Promise<CapabilityHandler | undefined> {
    const direct = this.handlers.get(capability);
    if (direct) {
      return direct;
    }
    for (const resolver of [...this.dynamicResolvers]) {
      const resolved = await resolver(capability);
      if (resolved) {
        return resolved;
      }
    }
    return undefined;
  }

  async execute(
    capability: CapabilityId,
    payload: unknown,
    ctx: CapabilityContext,
  ): Promise<unknown> {
    const handler = await this.resolve(capability);
    if (!handler) {
      throw new DaemonError(
        501,
        "CAPABILITY_NOT_IMPLEMENTED",
        `Capability "${capability}" is not registered on this Daemon`,
      );
    }

    let validatedInput: unknown = payload;
    if (handler.inputSchema) {
      const parsed = handler.inputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new DaemonError(
          400,
          "INVALID_PAYLOAD",
          `Invalid payload for capability "${capability}"`,
          { issues: formatZodError(parsed.error) },
        );
      }
      validatedInput = parsed.data;
    }

    const rawOutput = await handler.handle(validatedInput, ctx);

    if (handler.outputSchema) {
      const parsedOutput = handler.outputSchema.safeParse(rawOutput);
      if (!parsedOutput.success) {
        throw new DaemonError(
          500,
          "INVALID_CAPABILITY_OUTPUT",
          `Capability "${capability}" returned output failing its schema`,
          { issues: formatZodError(parsedOutput.error) },
        );
      }
      return parsedOutput.data;
    }

    return rawOutput;
  }
}

export function createCapabilityRegistry(): CapabilityRegistry {
  return new CapabilityRegistry();
}
