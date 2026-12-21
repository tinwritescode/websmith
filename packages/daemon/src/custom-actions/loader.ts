import crypto from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  bundleCustomActionFile,
  type CapabilityId,
  expandHome,
  WORKSPACE_ACTIONS_DIRNAME,
} from "@websmith/core";
import type { z } from "zod";
import type { CapabilityContext, CapabilityHandler } from "../capabilities/registry.js";

export const CUSTOM_ACTION_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

const ACTION_FILE_EXTENSIONS = new Set([".ts", ".js", ".mjs"]);

export interface CustomActionDefinition<TInput = unknown, TOutput = unknown> {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: z.ZodType<TInput, z.ZodTypeDef, unknown>;
  readonly outputSchema: z.ZodType<TOutput, z.ZodTypeDef, unknown>;
  readonly handler: (input: TInput, ctx: CapabilityContext) => Promise<TOutput> | TOutput;
}

export function defineCustomAction<TInput, TOutput>(
  definition: CustomActionDefinition<TInput, TOutput>,
): CustomActionDefinition<TInput, TOutput> {
  return definition;
}

export interface LoadedCustomActionSummary {
  readonly name: string;
  readonly capability: CapabilityId;
  readonly description?: string;
  readonly file: string;
  readonly fileName: string;
}

export interface CustomActionLoadError {
  readonly file: string;
  readonly fileName: string;
  readonly name?: string;
  readonly message: string;
}

export interface CustomActionValidationResult {
  readonly valid: boolean;
  readonly workspacePath: string;
  readonly actionsDir: string;
  readonly actions: LoadedCustomActionSummary[];
  readonly errors: CustomActionLoadError[];
}

interface LoadedCustomActionEntry {
  readonly summary: LoadedCustomActionSummary;
  readonly handler: CapabilityHandler;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function isZodLikeSchema(candidate: unknown): candidate is z.ZodType {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    "safeParse" in candidate &&
    typeof (candidate as { safeParse?: unknown }).safeParse === "function"
  );
}

function isActionSourceFile(fileName: string): boolean {
  if (fileName.startsWith(".") || fileName.endsWith(".d.ts")) {
    return false;
  }
  return ACTION_FILE_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}

function extractCandidateAction(mod: Record<string, unknown>): unknown {
  if (mod.default !== undefined) {
    return mod.default;
  }
  if (mod.action !== undefined) {
    return mod.action;
  }
  return undefined;
}

function validateActionContract(
  candidate: unknown,
  filePath: string,
): { action?: CustomActionDefinition; name?: string; error?: string } {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    return {
      error: `Custom Action "${path.basename(filePath)}" must export an action object via \`export default\` or \`export const action\``,
    };
  }

  const record = candidate as Record<string, unknown>;
  const rawName = record.name;
  const parsedName = typeof rawName === "string" ? rawName : undefined;
  const issues: string[] = [];

  if (typeof rawName !== "string" || !CUSTOM_ACTION_NAME_PATTERN.test(rawName)) {
    issues.push(
      `name must match ${CUSTOM_ACTION_NAME_PATTERN.toString()} (received ${JSON.stringify(rawName)})`,
    );
  }

  if (record.description !== undefined && typeof record.description !== "string") {
    issues.push("description must be a string when provided");
  }

  if (!isZodLikeSchema(record.inputSchema)) {
    issues.push("inputSchema must be a Zod schema with .safeParse()");
  }

  if (!isZodLikeSchema(record.outputSchema)) {
    issues.push("outputSchema must be a Zod schema with .safeParse()");
  }

  if (typeof record.handler !== "function") {
    issues.push("handler must be a function");
  }

  if (issues.length > 0) {
    return {
      name: parsedName,
      error: `Invalid Custom Action contract: ${issues.join("; ")}`,
    };
  }

  return {
    name: rawName as string,
    action: {
      name: rawName as string,
      description: record.description as string | undefined,
      inputSchema: record.inputSchema as z.ZodType,
      outputSchema: record.outputSchema as z.ZodType,
      handler: record.handler as CustomActionDefinition["handler"],
    },
  };
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    const next = tail.then(task, task);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

export class CustomActionLoader {
  readonly workspacePath: string;
  readonly actionsDir: string;

  private readonly serializeReload = createSerialQueue();
  private loadedByCapability = new Map<CapabilityId, LoadedCustomActionEntry>();
  private loadErrors: CustomActionLoadError[] = [];

  constructor(workspacePath: string) {
    this.workspacePath = path.resolve(expandHome(workspacePath));
    this.actionsDir = path.join(this.workspacePath, WORKSPACE_ACTIONS_DIRNAME);
  }

  async reload(): Promise<CustomActionValidationResult> {
    return this.serializeReload(async () => {
      const nextLoaded = new Map<CapabilityId, LoadedCustomActionEntry>();
      const nextErrors: CustomActionLoadError[] = [];

      let fileNames: string[];
      try {
        const entries = await readdir(this.actionsDir, { withFileTypes: true });
        fileNames = entries
          .filter((entry) => entry.isFile() && isActionSourceFile(entry.name))
          .map((entry) => entry.name)
          .sort((a, b) => a.localeCompare(b));
      } catch (error) {
        if (isEnoent(error)) {
          this.loadedByCapability = nextLoaded;
          this.loadErrors = nextErrors;
          return this.snapshot();
        }
        nextErrors.push({
          file: this.actionsDir,
          fileName: WORKSPACE_ACTIONS_DIRNAME,
          message: `Failed to read actions directory: ${formatErrorMessage(error)}`,
        });
        this.loadedByCapability = nextLoaded;
        this.loadErrors = nextErrors;
        return this.snapshot();
      }

      if (fileNames.length === 0) {
        this.loadedByCapability = nextLoaded;
        this.loadErrors = nextErrors;
        return this.snapshot();
      }

      const tempDir = await mkdtemp(path.join(os.tmpdir(), "websmith-actions-"));
      try {
        for (const [index, fileName] of fileNames.entries()) {
          const filePath = path.join(this.actionsDir, fileName);
          try {
            const bundled = await bundleCustomActionFile(filePath);
            const nonce = crypto.randomBytes(6).toString("hex");
            const safeBase = path
              .basename(fileName, path.extname(fileName))
              .replace(/[^a-zA-Z0-9_-]/g, "_");
            const tmpModulePath = path.join(tempDir, `${index}-${safeBase}-${nonce}.mjs`);
            await writeFile(tmpModulePath, bundled.code, "utf8");

            const imported = (await import(pathToFileURL(tmpModulePath).href)) as Record<
              string,
              unknown
            >;
            const candidate = extractCandidateAction(imported);
            const checked = validateActionContract(candidate, filePath);

            if (!checked.action) {
              nextErrors.push({
                file: filePath,
                fileName,
                ...(checked.name ? { name: checked.name } : {}),
                message: checked.error ?? "Invalid Custom Action definition",
              });
              continue;
            }

            const action = checked.action;
            const capability = `action.${action.name}` as CapabilityId;
            const existing = nextLoaded.get(capability);
            if (existing) {
              nextErrors.push({
                file: filePath,
                fileName,
                name: action.name,
                message: `Duplicate Custom Action name "${action.name}" (already defined in ${existing.summary.fileName})`,
              });
              continue;
            }

            const summary: LoadedCustomActionSummary = {
              name: action.name,
              capability,
              ...(action.description !== undefined ? { description: action.description } : {}),
              file: filePath,
              fileName,
            };

            const handler: CapabilityHandler = {
              id: capability,
              inputSchema: action.inputSchema,
              outputSchema: action.outputSchema,
              handle: (input, ctx) => action.handler(input, ctx),
            };

            nextLoaded.set(capability, { summary, handler });
          } catch (error) {
            nextErrors.push({
              file: filePath,
              fileName,
              message: `Failed to load Custom Action "${fileName}": ${formatErrorMessage(error)}`,
            });
          }
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }

      this.loadedByCapability = nextLoaded;
      this.loadErrors = nextErrors;
      return this.snapshot();
    });
  }

  resolveCapability(capability: CapabilityId): CapabilityHandler | undefined {
    return this.loadedByCapability.get(capability)?.handler;
  }

  listActions(): LoadedCustomActionSummary[] {
    return [...this.loadedByCapability.values()]
      .map((entry) => entry.summary)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  listErrors(): CustomActionLoadError[] {
    return [...this.loadErrors].sort((a, b) => a.fileName.localeCompare(b.fileName));
  }

  listCapabilityIds(): CapabilityId[] {
    return [...this.loadedByCapability.keys()].sort((a, b) => a.localeCompare(b));
  }

  snapshot(): CustomActionValidationResult {
    const actions = this.listActions();
    const errors = this.listErrors();
    return {
      valid: errors.length === 0,
      workspacePath: this.workspacePath,
      actionsDir: this.actionsDir,
      actions,
      errors,
    };
  }
}

export function createCustomActionLoader(workspacePath: string): CustomActionLoader {
  return new CustomActionLoader(workspacePath);
}

export async function validateWorkspaceActions(
  workspacePath: string,
): Promise<CustomActionValidationResult> {
  const loader = createCustomActionLoader(workspacePath);
  return loader.reload();
}
