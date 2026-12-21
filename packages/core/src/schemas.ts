import path from "node:path";
import { ZodError, z } from "zod";
import { isValidMatchPattern } from "./match-pattern.js";

export { ZodError };

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const CUSTOM_ACTION_CAPABILITY_PATTERN = /^action\.[a-z][a-z0-9-]*$/;
export const PAIRING_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
export const DEFAULT_DAEMON_PORT = 47821;

export const BUILTIN_CAPABILITIES = [
  "repos.find",
  "repos.link",
  "repos.unlink",
  "repos.pin",
  "repos.pickFolder",
  "repos.clone",
  "apps.open",
  "apps.list",
  "http.fetch",
  "storage.get",
  "storage.set",
  "storage.delete",
] as const;

export type BuiltinCapabilityId = (typeof BUILTIN_CAPABILITIES)[number];

export const ScriptIdSchema = z
  .string()
  .regex(ID_PATTERN, "Script ID must match /^[a-z0-9][a-z0-9-]*$/");

export const AppIdSchema = z.string().regex(ID_PATTERN, "App ID must match /^[a-z0-9][a-z0-9-]*$/");

export const CapabilityIdSchema = z.union([
  z.enum(BUILTIN_CAPABILITIES),
  z
    .string()
    .regex(
      CUSTOM_ACTION_CAPABILITY_PATTERN,
      "Custom action capability must match /^action\\.[a-z][a-z0-9-]*$/",
    ),
]);

export type CapabilityId = z.infer<typeof CapabilityIdSchema>;

export const RunAtSchema = z.enum(["document_start", "document_end", "document_idle"]);
export type RunAt = z.infer<typeof RunAtSchema>;

export const MatchPatternSchema = z
  .string()
  .min(1, "Match pattern cannot be empty")
  .refine(isValidMatchPattern, {
    message: "Invalid WebExtension match pattern (expected <all_urls> or <scheme>://<host>/<path>)",
  });

function isSafeRelativeEntryPath(entry: string): boolean {
  if (
    entry.length === 0 ||
    path.isAbsolute(entry) ||
    entry.startsWith("/") ||
    entry.includes("\\")
  ) {
    return false;
  }
  const normalized = path.posix.normalize(entry);
  return normalized !== "." && !normalized.startsWith("../") && normalized !== "..";
}

export const ManifestSchema = z.object({
  id: ScriptIdSchema,
  name: z.string().min(1, "Script name is required"),
  version: z.string().min(1, "Script version is required"),
  enabled: z.boolean().default(true),
  matches: z.array(MatchPatternSchema).min(1, "At least one match pattern is required"),
  excludeMatches: z.array(MatchPatternSchema).optional(),
  runAt: RunAtSchema.default("document_idle"),
  capabilities: z.array(CapabilityIdSchema).default([]),
  description: z.string().optional(),
  entry: z
    .string()
    .min(1)
    .refine(isSafeRelativeEntryPath, {
      message: "Entry path must be a relative path inside the script directory",
    })
    .default("index.ts"),
});

export type Manifest = z.infer<typeof ManifestSchema>;
export type ManifestInput = z.input<typeof ManifestSchema>;

export const AppCommandTargetSchema = z.object({
  command: z.string().min(1, "Command is required"),
  args: z.array(z.string()),
});

export const AppUrlTargetSchema = z.object({
  urlTemplate: z.string().min(1, "URL template is required"),
});

export const AppKindSchema = z.enum(["editor", "diff", "terminal", "finder", "custom"]);

export const AppDefinitionSchema = z
  .object({
    id: AppIdSchema,
    name: z.string().min(1, "App name is required"),
    kind: AppKindSchema.optional(),
    repoTarget: AppCommandTargetSchema.optional(),
    prTarget: z.union([AppUrlTargetSchema, AppCommandTargetSchema]).optional(),
  })
  .refine((app) => app.repoTarget !== undefined || app.prTarget !== undefined, {
    message: "App definition must define at least one of repoTarget or prTarget",
  });

export type AppDefinition = z.infer<typeof AppDefinitionSchema>;

export const WorkspaceConfigSchema = z
  .object({
    version: z.literal(1),
    apps: z.array(AppDefinitionSchema),
  })
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    for (const [index, app] of config.apps.entries()) {
      if (seen.has(app.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["apps", index, "id"],
          message: `Duplicate app id "${app.id}"`,
        });
      }
      seen.add(app.id);
    }
  });

export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;

export const DEFAULT_WORKSPACE_CONFIG: WorkspaceConfig = {
  version: 1,
  apps: [
    {
      id: "zed",
      name: "Zed",
      kind: "editor",
      repoTarget: {
        command: "zed",
        args: ["{path}"],
      },
    },
    {
      id: "git-tree-compare",
      name: "Git Tree Compare",
      kind: "diff",
      repoTarget: {
        command: "open",
        args: ["-n", "-a", "git-tree-compare", "--args", "{path}"],
      },
      prTarget: {
        urlTemplate: "git-tree-compare://open?repo={repo}&pr={pr}",
      },
    },
  ],
};

export const CloneProtocolSchema = z.enum(["ssh", "https", "gh"]);
export type CloneProtocol = z.infer<typeof CloneProtocolSchema>;

export const CloneDefaultsSchema = z.object({
  protocol: CloneProtocolSchema.default("ssh"),
  baseDir: z.string().min(1).default("~/Coding"),
});

export const LocalConfigSchema = z.object({
  version: z.literal(1),
  workspacePath: z.string().min(1, "workspacePath is required"),
  daemonPort: z.number().int().min(1).max(65535).default(DEFAULT_DAEMON_PORT),
  pairingToken: z
    .string()
    .regex(PAIRING_TOKEN_PATTERN, "Pairing token must be 64 lowercase hex characters"),
  scanRoots: z.array(z.string().min(1)).default(["~/Coding"]),
  scanDepth: z.number().int().min(1).max(10).default(3),
  cloneDefaults: CloneDefaultsSchema.default({
    protocol: "ssh",
    baseDir: "~/Coding",
  }),
  manualLinks: z.record(z.string(), z.array(z.string().min(1))).default({}),
  pinnedDefaults: z.record(z.string(), z.string().min(1)).default({}),
});

export type LocalConfig = z.infer<typeof LocalConfigSchema>;
export type LocalConfigInput = z.input<typeof LocalConfigSchema>;

export const LogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export const LogEntrySchema = z.object({
  id: z.string().min(1),
  timestamp: z.string().min(1),
  scriptId: ScriptIdSchema,
  level: LogLevelSchema,
  message: z.string(),
  meta: z.record(z.string(), z.unknown()).optional(),
  url: z.string().optional(),
  stack: z.string().optional(),
});

export type LogEntry = z.infer<typeof LogEntrySchema>;

export const ScriptsUpdatedEventSchema = z.object({
  type: z.literal("scripts.updated"),
  revision: z.number().int().nonnegative(),
  reload: z.boolean(),
  scriptIds: z.array(ScriptIdSchema).optional(),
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

export const DaemonEventSchema = z.discriminatedUnion("type", [
  ScriptsUpdatedEventSchema,
  CloneProgressEventSchema,
  HeartbeatEventSchema,
]);

export type DaemonEvent = z.infer<typeof DaemonEventSchema>;

export interface FormattedSchemaIssue {
  readonly path: string;
  readonly message: string;
}

export function formatZodError(error: ZodError): FormattedSchemaIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join(".") : "$",
    message: issue.message,
  }));
}
