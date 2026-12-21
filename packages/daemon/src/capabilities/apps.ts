import path from "node:path";
import { type AppDefinition, AppIdSchema, expandHome } from "@websmith/core";
import { z } from "zod";
import { RepoSlugSchema } from "../repos/remote-url.js";
import { canonicalizeExistingPath, isExistingDirectory } from "../repos/repo-index.js";
import { DaemonError } from "../types.js";
import type { CapabilityContext, CapabilityRegistry } from "./registry.js";

const CONTROL_CHAR_PATTERN = /[\0\r\n]/;
const TRAVERSAL_SEGMENT_PATTERN = /(^|[\\/])\.\.([\\/]|$)/;
const PLACEHOLDER_PATTERN = /\{([A-Za-z0-9_]+)\}/g;
const BRANCH_PATTERN = /^[A-Za-z0-9._/@+-]+$/;
const ALLOWED_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:$/i;
const BLOCKED_URL_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:"]);

export const AppsListInputSchema = z.object({}).optional();

const BranchSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      BRANCH_PATTERN.test(value) &&
      !value.startsWith("-") &&
      !value.includes("..") &&
      !CONTROL_CHAR_PATTERN.test(value),
    { message: "Invalid Git branch name" },
  );

export const RepoOpenTargetSchema = z.object({
  kind: z.literal("repo"),
  path: z.string().min(1),
  repo: RepoSlugSchema.optional(),
});

export const PrOpenTargetSchema = z.object({
  kind: z.literal("pr"),
  repo: RepoSlugSchema,
  pr: z.number().int().positive(),
  path: z.string().min(1).optional(),
  branch: BranchSchema.optional(),
});

export const AppsOpenInputSchema = z.object({
  appId: AppIdSchema,
  target: z.discriminatedUnion("kind", [RepoOpenTargetSchema, PrOpenTargetSchema]),
});

export type AppsOpenInput = z.infer<typeof AppsOpenInputSchema>;

export interface AppsListResult {
  readonly apps: AppDefinition[];
}

export interface AppsOpenResult {
  readonly launched: true;
  readonly appId: string;
  readonly appName: string;
  readonly targetKind: "repo" | "pr";
  readonly command: string;
  readonly args: string[];
  readonly url?: string;
}

export async function validateExistingDirectoryPath(
  rawPath: string,
  fieldName = "path",
): Promise<string> {
  if (CONTROL_CHAR_PATTERN.test(rawPath)) {
    throw new DaemonError(
      400,
      "INVALID_PATH",
      `${fieldName} contains disallowed control characters`,
    );
  }
  if (TRAVERSAL_SEGMENT_PATTERN.test(rawPath)) {
    throw new DaemonError(400, "INVALID_PATH", `${fieldName} must not contain ".." segments`);
  }
  const resolved = path.resolve(expandHome(rawPath));
  if (!(await isExistingDirectory(resolved))) {
    throw new DaemonError(
      400,
      "INVALID_PATH",
      `${fieldName} does not exist or is not a directory: ${resolved}`,
    );
  }
  return canonicalizeExistingPath(resolved);
}

function interpolateTemplate(
  template: string,
  values: Readonly<Record<string, string | undefined>>,
  options: { readonly encodeValues: boolean },
): string {
  if (CONTROL_CHAR_PATTERN.test(template)) {
    throw new DaemonError(400, "UNSAFE_TEMPLATE", "App template contains control characters");
  }

  return template.replace(PLACEHOLDER_PATTERN, (_full, key: string) => {
    if (!(key in values)) {
      throw new DaemonError(400, "UNKNOWN_PLACEHOLDER", `Unsupported placeholder "{${key}}"`);
    }
    const val = values[key];
    if (val === undefined) {
      throw new DaemonError(
        400,
        "MISSING_TARGET_FIELD",
        `Target is missing required value for placeholder "{${key}}"`,
      );
    }
    if (!options.encodeValues) {
      return val;
    }
    // Keep validated repo slug ("owner/repo") and numeric PR readable in custom deep links
    if (key === "repo" || key === "pr") {
      return val;
    }
    return encodeURIComponent(val);
  });
}

function validateLaunchUrl(resolvedUrl: string): string {
  if (CONTROL_CHAR_PATTERN.test(resolvedUrl) || /\s/.test(resolvedUrl)) {
    throw new DaemonError(
      400,
      "UNSAFE_URL",
      "Resolved app URL contains whitespace or control chars",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(resolvedUrl);
  } catch {
    throw new DaemonError(400, "UNSAFE_URL", `Resolved app URL is invalid: ${resolvedUrl}`);
  }

  const protocol = parsed.protocol.toLowerCase();
  if (!ALLOWED_SCHEME_PATTERN.test(protocol) || BLOCKED_URL_SCHEMES.has(protocol)) {
    throw new DaemonError(
      400,
      "UNSAFE_URL",
      `URL scheme "${parsed.protocol}" is not allowed for app launching`,
    );
  }

  return resolvedUrl;
}

function getUrlOpenerCommand(): string {
  if (process.platform === "linux") {
    return "xdg-open";
  }
  return "open";
}

export async function assertAppConfiguredForRepo(
  appId: string,
  ctx: CapabilityContext,
): Promise<AppDefinition> {
  const workspaceConfig = await ctx.getWorkspaceConfig();
  const app = workspaceConfig.apps.find((entry) => entry.id === appId);
  if (!app) {
    throw new DaemonError(
      403,
      "APP_NOT_CONFIGURED",
      `App "${appId}" is not configured in Workspace config.json`,
    );
  }
  if (!app.repoTarget) {
    throw new DaemonError(
      400,
      "UNSUPPORTED_TARGET",
      `App "${appId}" does not support "repo" targets`,
    );
  }
  return app;
}

export async function executeAppOpen(
  input: AppsOpenInput,
  ctx: CapabilityContext,
): Promise<AppsOpenResult> {
  const workspaceConfig = await ctx.getWorkspaceConfig();
  const app = workspaceConfig.apps.find((entry) => entry.id === input.appId);
  if (!app) {
    throw new DaemonError(
      403,
      "APP_NOT_CONFIGURED",
      `App "${input.appId}" is not configured in Workspace config.json`,
    );
  }

  const placeholders: Record<string, string | undefined> = {
    path: undefined,
    repo: undefined,
    pr: undefined,
    branch: undefined,
  };

  let command: string;
  let args: string[];
  let resolvedUrl: string | undefined;

  if (input.target.kind === "repo") {
    if (!app.repoTarget) {
      throw new DaemonError(
        400,
        "UNSUPPORTED_TARGET",
        `App "${app.id}" does not support "repo" targets`,
      );
    }
    placeholders.path = await validateExistingDirectoryPath(input.target.path, "target.path");
    if (input.target.repo) {
      placeholders.repo = input.target.repo;
    }
    if (CONTROL_CHAR_PATTERN.test(app.repoTarget.command)) {
      throw new DaemonError(400, "UNSAFE_COMMAND", "App command contains control characters");
    }
    command = app.repoTarget.command;
    args = app.repoTarget.args.map((arg) =>
      interpolateTemplate(arg, placeholders, { encodeValues: false }),
    );
  } else {
    if (!app.prTarget) {
      throw new DaemonError(
        400,
        "UNSUPPORTED_TARGET",
        `App "${app.id}" does not support "pr" targets`,
      );
    }
    placeholders.repo = input.target.repo;
    placeholders.pr = String(input.target.pr);
    if (input.target.branch) {
      placeholders.branch = input.target.branch;
    }
    const prTemplateUsesPath =
      "urlTemplate" in app.prTarget
        ? app.prTarget.urlTemplate.includes("{path}")
        : app.prTarget.args.some((arg) => arg.includes("{path}"));
    if (prTemplateUsesPath && input.target.path) {
      placeholders.path = await validateExistingDirectoryPath(input.target.path, "target.path");
    }
    if ("urlTemplate" in app.prTarget) {
      resolvedUrl = validateLaunchUrl(
        interpolateTemplate(app.prTarget.urlTemplate, placeholders, { encodeValues: true }),
      );
      command = getUrlOpenerCommand();
      args = [resolvedUrl];
    } else {
      if (CONTROL_CHAR_PATTERN.test(app.prTarget.command)) {
        throw new DaemonError(400, "UNSAFE_COMMAND", "App command contains control characters");
      }
      command = app.prTarget.command;
      args = app.prTarget.args.map((arg) =>
        interpolateTemplate(arg, placeholders, { encodeValues: false }),
      );
    }
  }

  const runResult = await ctx.osRunner.exec(command, args);
  if (runResult.exitCode !== 0) {
    const detail = runResult.stderr.trim() || runResult.stdout.trim() || "unknown error";
    throw new DaemonError(
      500,
      "APP_LAUNCH_FAILED",
      `Failed to launch "${app.name}" (exit code ${runResult.exitCode}): ${detail}`,
    );
  }

  return {
    launched: true,
    appId: app.id,
    appName: app.name,
    targetKind: input.target.kind,
    command,
    args,
    ...(resolvedUrl ? { url: resolvedUrl } : {}),
  };
}

export function registerAppCapabilities(registry: CapabilityRegistry): void {
  registry.registerCapability({
    id: "apps.list",
    inputSchema: AppsListInputSchema,
    async handle(_input, ctx): Promise<AppsListResult> {
      const workspaceConfig = await ctx.getWorkspaceConfig();
      return { apps: workspaceConfig.apps };
    },
  });

  registry.registerCapability({
    id: "apps.open",
    inputSchema: AppsOpenInputSchema,
    async handle(input, ctx): Promise<AppsOpenResult> {
      return executeAppOpen(input, ctx);
    },
  });
}
