import crypto from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { DaemonError } from "../types.js";
import type { CapabilityContext, CapabilityHandler } from "./registry.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite("Numbers stored in storage must be finite"),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const STORAGE_NAMESPACE_PATTERN = /^(?:(?:script|shared):)?[a-z0-9][a-z0-9-]*$/;

export const StorageNamespaceSchema = z
  .string()
  .min(1, "Storage namespace cannot be empty")
  .max(128, "Storage namespace cannot exceed 128 characters")
  .regex(
    STORAGE_NAMESPACE_PATTERN,
    'Storage namespace must be a safe identifier (e.g. "shared:<name>" or "script:<self>")',
  );

export const StorageKeySchema = z
  .string()
  .min(1, "Storage key is required")
  .max(256, "Storage key cannot exceed 256 characters");

export const StorageGetInputSchema = z.object({
  key: StorageKeySchema,
  namespace: StorageNamespaceSchema.optional(),
});

export const StorageGetOutputSchema = z.object({
  key: z.string(),
  namespace: z.string(),
  found: z.boolean(),
  value: JsonValueSchema.nullable(),
});

export const StorageSetInputSchema = z.object({
  key: StorageKeySchema,
  value: JsonValueSchema,
  namespace: StorageNamespaceSchema.optional(),
});

export const StorageSetOutputSchema = z.object({
  key: z.string(),
  namespace: z.string(),
  value: JsonValueSchema,
});

export const StorageDeleteInputSchema = z.object({
  key: StorageKeySchema,
  namespace: StorageNamespaceSchema.optional(),
});

export const StorageDeleteOutputSchema = z.object({
  key: z.string(),
  namespace: z.string(),
  deleted: z.boolean(),
});

export type StorageGetInput = z.infer<typeof StorageGetInputSchema>;
export type StorageGetOutput = z.infer<typeof StorageGetOutputSchema>;
export type StorageSetInput = z.infer<typeof StorageSetInputSchema>;
export type StorageSetOutput = z.infer<typeof StorageSetOutputSchema>;
export type StorageDeleteInput = z.infer<typeof StorageDeleteInputSchema>;
export type StorageDeleteOutput = z.infer<typeof StorageDeleteOutputSchema>;

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function isPathInside(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveAuthorizedNamespace(requested: string | undefined, scriptId: string): string {
  const ownNamespace = `script:${scriptId}`;
  if (requested === undefined) {
    return ownNamespace;
  }
  if (requested.startsWith("script:")) {
    if (requested !== ownNamespace) {
      throw new DaemonError(
        403,
        "STORAGE_NAMESPACE_FORBIDDEN",
        `Script "${scriptId}" cannot access private namespace "${requested}"`,
      );
    }
    return ownNamespace;
  }
  if (requested.startsWith("shared:")) {
    return requested;
  }
  return `shared:${requested}`;
}

function resolveNamespaceFilePath(
  ctx: Pick<CapabilityContext, "localStateDir" | "workspacePath">,
  namespace: string,
): { storageDir: string; filePath: string } {
  const storageDir = path.resolve(ctx.localStateDir, "storage");
  const safeFileName = `${namespace.replace(":", "__")}.json`;
  const filePath = path.resolve(storageDir, safeFileName);

  if (!isPathInside(storageDir, filePath)) {
    throw new DaemonError(400, "INVALID_NAMESPACE", `Unsafe storage namespace "${namespace}"`);
  }

  const workspaceAbs = path.resolve(ctx.workspacePath);
  const relToWorkspace = path.relative(workspaceAbs, filePath);
  if (
    relToWorkspace === "" ||
    (!relToWorkspace.startsWith("..") && !path.isAbsolute(relToWorkspace))
  ) {
    throw new DaemonError(
      500,
      "STORAGE_BOUNDARY_VIOLATION",
      "Storage state directory must never reside inside the Git-tracked Workspace",
    );
  }

  return { storageDir, filePath };
}

async function readNamespaceRecord(filePath: string): Promise<Record<string, JsonValue>> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return Object.create(null) as Record<string, JsonValue>;
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new DaemonError(
      500,
      "STORAGE_CORRUPT",
      `Corrupt storage file at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DaemonError(
      500,
      "STORAGE_CORRUPT",
      `Storage file at ${filePath} is not a JSON object`,
    );
  }

  const record = Object.create(null) as Record<string, JsonValue>;
  for (const [key, value] of Object.entries(parsed)) {
    record[key] = value as JsonValue;
  }
  return record;
}

async function writeNamespaceRecordAtomically(
  storageDir: string,
  filePath: string,
  record: Record<string, JsonValue>,
): Promise<void> {
  await mkdir(storageDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    storageDir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  const plainObject: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(record)) {
    plainObject[key] = value;
  }
  const serialized = `${JSON.stringify(plainObject, null, 2)}\n`;

  try {
    await writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

function createKeyedSerialQueue() {
  const queues = new Map<string, Promise<unknown>>();
  return async function run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = queues.get(key) ?? Promise.resolve();
    const next = prev.then(task, task);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    queues.set(key, settled);
    try {
      return await next;
    } finally {
      if (queues.get(key) === settled) {
        queues.delete(key);
      }
    }
  };
}

export function createStorageCapabilities(): [
  CapabilityHandler<StorageGetInput, StorageGetOutput>,
  CapabilityHandler<StorageSetInput, StorageSetOutput>,
  CapabilityHandler<StorageDeleteInput, StorageDeleteOutput>,
] {
  const serializeByFile = createKeyedSerialQueue();

  const storageGet: CapabilityHandler<StorageGetInput, StorageGetOutput> = {
    id: "storage.get",
    inputSchema: StorageGetInputSchema,
    outputSchema: StorageGetOutputSchema,
    async handle(input, ctx): Promise<StorageGetOutput> {
      const namespace = resolveAuthorizedNamespace(input.namespace, ctx.scriptId);
      const { filePath } = resolveNamespaceFilePath(ctx, namespace);
      return serializeByFile(filePath, async () => {
        const record = await readNamespaceRecord(filePath);
        const found = Object.hasOwn(record, input.key);
        return {
          key: input.key,
          namespace,
          found,
          value: found ? (record[input.key] ?? null) : null,
        };
      });
    },
  };

  const storageSet: CapabilityHandler<StorageSetInput, StorageSetOutput> = {
    id: "storage.set",
    inputSchema: StorageSetInputSchema,
    outputSchema: StorageSetOutputSchema,
    async handle(input, ctx): Promise<StorageSetOutput> {
      const namespace = resolveAuthorizedNamespace(input.namespace, ctx.scriptId);
      const { storageDir, filePath } = resolveNamespaceFilePath(ctx, namespace);
      return serializeByFile(filePath, async () => {
        const record = await readNamespaceRecord(filePath);
        record[input.key] = input.value;
        await writeNamespaceRecordAtomically(storageDir, filePath, record);
        return {
          key: input.key,
          namespace,
          value: input.value,
        };
      });
    },
  };

  const storageDelete: CapabilityHandler<StorageDeleteInput, StorageDeleteOutput> = {
    id: "storage.delete",
    inputSchema: StorageDeleteInputSchema,
    outputSchema: StorageDeleteOutputSchema,
    async handle(input, ctx): Promise<StorageDeleteOutput> {
      const namespace = resolveAuthorizedNamespace(input.namespace, ctx.scriptId);
      const { storageDir, filePath } = resolveNamespaceFilePath(ctx, namespace);
      return serializeByFile(filePath, async () => {
        const record = await readNamespaceRecord(filePath);
        const existed = Object.hasOwn(record, input.key);
        if (existed) {
          delete record[input.key];
          await writeNamespaceRecordAtomically(storageDir, filePath, record);
        }
        return {
          key: input.key,
          namespace,
          deleted: existed,
        };
      });
    },
  };

  return [storageGet, storageSet, storageDelete];
}
