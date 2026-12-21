import { z } from "zod";

export const DEFAULT_DAEMON_PORT = 47821;
export const DEFAULT_DAEMON_URL = `http://127.0.0.1:${DEFAULT_DAEMON_PORT}`;

export const ScriptRunAtSchema = z.enum(["document_start", "document_end", "document_idle"]);
export type ScriptRunAt = z.infer<typeof ScriptRunAtSchema>;

export const ExtensionScriptManifestSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  enabled: z.boolean(),
  matches: z.array(z.string().min(1)),
  excludeMatches: z.array(z.string().min(1)).optional(),
  runAt: ScriptRunAtSchema.default("document_idle"),
  capabilities: z.array(z.string().min(1)).default([]),
  description: z.string().optional(),
});

export type ExtensionScriptManifest = z.infer<typeof ExtensionScriptManifestSchema>;

export const ScriptBundleItemSchema = z.object({
  id: z.string().min(1),
  manifest: ExtensionScriptManifestSchema,
  code: z.string(),
  hash: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
});

export type ScriptBundleItem = z.infer<typeof ScriptBundleItemSchema>;

export const ScriptMetaItemSchema = z.object({
  id: z.string().min(1),
  manifest: ExtensionScriptManifestSchema,
  hash: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
  warnings: z.array(z.string()).optional(),
});

export type ScriptMetaItem = z.infer<typeof ScriptMetaItemSchema>;

export const DaemonStatusResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string(),
  host: z.string(),
  port: z.number().int(),
  revision: z.number().int().nonnegative(),
  workspacePath: z.string().optional(),
  scriptCount: z.number().int().nonnegative().optional(),
  enabledScriptCount: z.number().int().nonnegative().optional(),
});

export type DaemonStatusResponse = z.infer<typeof DaemonStatusResponseSchema>;

export const ScriptsBundlesResponseSchema = z.object({
  ok: z.literal(true),
  revision: z.number().int().nonnegative(),
  scripts: z.array(ScriptBundleItemSchema),
});

export const ScriptsMetaResponseSchema = z.object({
  ok: z.literal(true),
  revision: z.number().int().nonnegative(),
  scripts: z.array(ScriptMetaItemSchema),
});

export const ToggleScriptResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string().min(1),
  enabled: z.boolean(),
  revision: z.number().int().nonnegative(),
  manifest: ExtensionScriptManifestSchema,
});

export const ScriptsUpdatedEventSchema = z.object({
  type: z.literal("scripts.updated"),
  revision: z.number().int().nonnegative(),
  reload: z.boolean(),
  scriptIds: z.array(z.string().min(1)).optional(),
  timestamp: z.string().min(1),
});

export const CloneProgressEventSchema = z.object({
  type: z.literal("clone.progress"),
  cloneId: z.string().min(1),
  repo: z.string().min(1),
  stage: z.enum(["starting", "cloning", "indexing", "opening", "done", "error"]),
  percent: z.number().min(0).max(100).optional(),
  message: z.string(),
  path: z.string().optional(),
  error: z.string().optional(),
  timestamp: z.string().min(1),
});

export const HeartbeatEventSchema = z.object({
  type: z.literal("heartbeat"),
  timestamp: z.string().min(1),
});

export const ExtensionDaemonEventSchema = z.discriminatedUnion("type", [
  ScriptsUpdatedEventSchema,
  CloneProgressEventSchema,
  HeartbeatEventSchema,
]);

export type ExtensionDaemonEvent = z.infer<typeof ExtensionDaemonEventSchema>;

export const StoredExtensionConfigSchema = z.object({
  daemonUrl: z.string().min(1),
  pairingToken: z.string().min(1),
});

export type StoredExtensionConfig = z.infer<typeof StoredExtensionConfigSchema>;

export function normalizeLoopbackDaemonUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new Error("Daemon URL is required");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Daemon URL "${rawUrl}"`);
  }

  if (parsed.protocol !== "http:") {
    throw new Error(`Daemon URL must use http:// loopback (received "${parsed.protocol}")`);
  }

  if (parsed.hostname !== "127.0.0.1") {
    throw new Error(
      `Daemon URL must target loopback host 127.0.0.1 exclusively (received "${parsed.hostname}")`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error("Daemon URL must not include embedded credentials");
  }

  const portPart = parsed.port ? `:${parsed.port}` : "";
  return `http://127.0.0.1${portPart}`;
}

export interface ParsedPairLink {
  readonly daemonUrl: string;
  readonly pairingToken: string;
}

export function parsePairLink(rawInput: string): ParsedPairLink | null {
  const trimmed = rawInput.trim();
  if (!trimmed.includes("://")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
  const token =
    parsed.searchParams.get("token")?.trim() ||
    parsed.searchParams.get("pairingToken")?.trim() ||
    hashParams.get("token")?.trim() ||
    hashParams.get("pairingToken")?.trim();

  if (!token) {
    return null;
  }

  const explicitUrl =
    parsed.searchParams.get("daemonUrl")?.trim() ||
    parsed.searchParams.get("url")?.trim() ||
    hashParams.get("daemonUrl")?.trim();

  if (parsed.protocol === "websmith:") {
    const targetUrl = explicitUrl || DEFAULT_DAEMON_URL;
    try {
      return {
        daemonUrl: normalizeLoopbackDaemonUrl(targetUrl),
        pairingToken: token,
      };
    } catch {
      return null;
    }
  }

  const baseUrl = explicitUrl || `${parsed.protocol}//${parsed.host}`;
  try {
    return {
      daemonUrl: normalizeLoopbackDaemonUrl(baseUrl),
      pairingToken: token,
    };
  } catch {
    return null;
  }
}
