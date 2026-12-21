import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdir, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  AppIdSchema,
  type CloneProtocol,
  CloneProtocolSchema,
  expandHome,
  type LocalConfig,
} from "@websmith/core";
import { z } from "zod";
import { normalizeRepoSlug, RepoSlugSchema } from "../repos/remote-url.js";
import {
  canonicalizeExistingPath,
  type RepoFindResult,
  type RepoIndex,
  type RepoMatch,
} from "../repos/repo-index.js";
import { DaemonError, type DaemonExtraRoute } from "../types.js";
import {
  type AppsOpenResult,
  assertAppConfiguredForRepo,
  executeAppOpen,
  validateExistingDirectoryPath,
} from "./apps.js";
import type { CapabilityContext, CapabilityRegistry } from "./registry.js";

const CONTROL_CHAR_PATTERN = /[\0\r\n]/;
const TRAVERSAL_SEGMENT_PATTERN = /(^|[\\/])\.\.([\\/]|$)/;
const SAFE_DIR_NAME_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const CLONE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TRACKED_CLONES = 100;

export type CloneStage = "starting" | "cloning" | "indexing" | "opening" | "done" | "error";

export interface CloneStatus {
  readonly cloneId: string;
  readonly repo: string;
  readonly protocol: CloneProtocol;
  readonly targetPath: string;
  readonly stage: CloneStage;
  readonly percent?: number;
  readonly message: string;
  readonly path?: string;
  readonly error?: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
}

export type CloneUrlResolver = (repo: string, protocol: CloneProtocol) => string;

export class CloneTracker {
  private readonly clones = new Map<string, CloneStatus>();

  set(status: CloneStatus): void {
    if (!this.clones.has(status.cloneId) && this.clones.size >= MAX_TRACKED_CLONES) {
      const oldestKey = this.clones.keys().next().value;
      if (oldestKey !== undefined) {
        this.clones.delete(oldestKey);
      }
    }
    this.clones.set(status.cloneId, status);
  }

  get(cloneId: string): CloneStatus | undefined {
    return this.clones.get(cloneId);
  }

  list(): CloneStatus[] {
    return [...this.clones.values()];
  }
}

export function createCloneTracker(): CloneTracker {
  return new CloneTracker();
}

export function createCloneStatusRoute(tracker: CloneTracker): DaemonExtraRoute {
  return ({ req, url, sendJson }) => {
    if ((req.method ?? "GET").toUpperCase() !== "GET") {
      return false;
    }
    const match = /^\/api\/clones\/([^/]+)$/.exec(url.pathname);
    if (!match?.[1]) {
      return false;
    }
    const cloneId = decodeURIComponent(match[1]);
    const status = tracker.get(cloneId);
    if (!status) {
      sendJson(404, {
        ok: false,
        code: "CLONE_NOT_FOUND",
        error: `Clone "${cloneId}" not found`,
      });
      return true;
    }
    sendJson(200, {
      ok: true,
      clone: status,
    });
    return true;
  };
}

export const ReposFindInputSchema = z.object({
  repo: RepoSlugSchema,
  refresh: z.boolean().optional(),
});

export const ReposLinkInputSchema = z.object({
  repo: RepoSlugSchema,
  path: z.string().min(1),
  pin: z.boolean().optional(),
});

export const ReposUnlinkInputSchema = z.object({
  repo: RepoSlugSchema,
  path: z.string().min(1).optional(),
});

export const ReposPinInputSchema = z.object({
  repo: RepoSlugSchema,
  path: z.string().min(1).nullable(),
});

export const ReposPickFolderInputSchema = z
  .object({
    repo: RepoSlugSchema.optional(),
    prompt: z.string().min(1).max(200).optional(),
    pin: z.boolean().optional(),
  })
  .optional();

const DirectoryNameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (name) =>
      SAFE_DIR_NAME_PATTERN.test(name) &&
      name !== "." &&
      name !== ".." &&
      !name.includes("/") &&
      !name.includes("\\"),
    {
      message:
        "directoryName must be a single safe directory name without path separators or leading dashes",
    },
  );

export const ReposCloneInputSchema = z
  .object({
    repo: RepoSlugSchema,
    cloneId: z.string().regex(CLONE_ID_PATTERN, "Invalid cloneId").optional(),
    parentDir: z.string().min(1).optional(),
    directoryName: DirectoryNameSchema.optional(),
    protocol: CloneProtocolSchema.optional(),
    openAppId: AppIdSchema.optional(),
  })
  .strict();

export interface ReposLinkResult {
  readonly repo: string;
  readonly path: string;
  readonly pinned: boolean;
  readonly manualLinks: string[];
  readonly matches: RepoMatch[];
}

export interface ReposUnlinkResult {
  readonly repo: string;
  readonly removedPaths: string[];
  readonly remainingLinks: string[];
}

export interface ReposPinResult {
  readonly repo: string;
  readonly pinnedPath: string | null;
}

export interface ReposPickFolderResult {
  readonly cancelled: boolean;
  readonly path: string | null;
  readonly linked: boolean;
  readonly repo: string | null;
}

export interface ReposCloneResult {
  readonly cloneId: string;
  readonly repo: string;
  readonly protocol: CloneProtocol;
  readonly path: string;
  readonly stage: "done";
  readonly openedApp?: AppsOpenResult;
}

export interface RegisterRepoCapabilitiesOptions {
  readonly repoIndex: RepoIndex;
  readonly cloneTracker: CloneTracker;
  readonly resolveCloneUrl?: CloneUrlResolver;
}

function escapeAppleScriptString(value: string): string {
  if (value.includes("\0")) {
    throw new DaemonError(400, "INVALID_PROMPT", "Prompt must not contain null bytes");
  }
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
}

function isPickerCancelled(exitCode: number, stdout: string, stderr: string): boolean {
  if (exitCode === 0) {
    return stdout.trim().length === 0;
  }
  if (/user canceled|-128/i.test(stderr)) {
    return true;
  }
  return exitCode === 1 && stdout.trim().length === 0 && stderr.trim().length === 0;
}

function addManualLinkToConfig(
  current: LocalConfig,
  repo: string,
  canonicalPath: string,
  pin: boolean,
): LocalConfig {
  const nextManualLinks: Record<string, string[]> = {};
  const existingForRepo: string[] = [];

  for (const [key, paths] of Object.entries(current.manualLinks)) {
    if (key.toLowerCase() === repo) {
      existingForRepo.push(...paths);
    } else {
      nextManualLinks[key] = [...paths];
    }
  }

  if (!existingForRepo.includes(canonicalPath)) {
    existingForRepo.push(canonicalPath);
  }
  nextManualLinks[repo] = existingForRepo;

  const nextPinnedDefaults = { ...current.pinnedDefaults };
  if (pin) {
    for (const key of Object.keys(nextPinnedDefaults)) {
      if (key.toLowerCase() === repo && key !== repo) {
        delete nextPinnedDefaults[key];
      }
    }
    nextPinnedDefaults[repo] = canonicalPath;
  }

  return {
    ...current,
    manualLinks: nextManualLinks,
    pinnedDefaults: nextPinnedDefaults,
  };
}

function isInsideAnyRoot(candidatePath: string, canonicalRoots: readonly string[]): boolean {
  for (const root of canonicalRoots) {
    const rel = path.relative(root, candidatePath);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

async function canonicalizePathOrNearestAncestor(targetPath: string): Promise<string> {
  const resolved = path.resolve(expandHome(targetPath));
  const trailingSegments: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const canonicalBase = await realpath(cursor);
      return trailingSegments.length === 0
        ? canonicalBase
        : path.join(canonicalBase, ...trailingSegments.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function getProtectedCloneRoots(
  ctx: Pick<CapabilityContext, "workspacePath" | "localConfigPath">,
): Promise<string[]> {
  const localConfigDir = path.dirname(ctx.localConfigPath);
  return Promise.all([
    canonicalizePathOrNearestAncestor(ctx.workspacePath),
    canonicalizePathOrNearestAncestor(localConfigDir),
  ]);
}

async function resolveCloneParentDir(
  rawParentDir: string,
  protectedRoots: readonly string[],
): Promise<string> {
  if (CONTROL_CHAR_PATTERN.test(rawParentDir)) {
    throw new DaemonError(400, "INVALID_PATH", "parentDir contains disallowed control characters");
  }
  if (TRAVERSAL_SEGMENT_PATTERN.test(rawParentDir)) {
    throw new DaemonError(400, "INVALID_PATH", 'parentDir must not contain ".." segments');
  }

  const resolved = path.resolve(expandHome(rawParentDir));
  const preCanonical = await canonicalizePathOrNearestAncestor(resolved);
  if (isInsideAnyRoot(preCanonical, protectedRoots)) {
    throw new DaemonError(
      400,
      "INVALID_PATH",
      "parentDir must not be inside the websmith Workspace or Local Config directory",
    );
  }

  try {
    const info = await stat(resolved);
    if (!info.isDirectory()) {
      throw new DaemonError(400, "INVALID_PATH", `parentDir is not a directory: ${resolved}`);
    }
  } catch (error) {
    if (error instanceof DaemonError) {
      throw error;
    }
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") {
      await mkdir(resolved, { recursive: true });
    } else {
      throw error;
    }
  }

  const canonicalParent = await canonicalizeExistingPath(resolved);
  if (isInsideAnyRoot(canonicalParent, protectedRoots)) {
    throw new DaemonError(
      400,
      "INVALID_PATH",
      "parentDir must not be inside the websmith Workspace or Local Config directory",
    );
  }
  return canonicalParent;
}

async function assertCloneTargetAvailable(targetPath: string): Promise<void> {
  try {
    const info = await stat(targetPath);
    if (!info.isDirectory()) {
      throw new DaemonError(
        409,
        "TARGET_EXISTS",
        `Target path already exists and is not a directory: ${targetPath}`,
      );
    }
    const entries = await readdir(targetPath);
    if (entries.length > 0) {
      throw new DaemonError(
        409,
        "TARGET_EXISTS",
        `Target directory already exists and is not empty: ${targetPath}`,
      );
    }
  } catch (error) {
    if (error instanceof DaemonError) {
      throw error;
    }
    const code = (error as { code?: unknown }).code;
    if (code !== "ENOENT") {
      throw error;
    }
  }
}

function buildCloneCommand(
  repo: string,
  protocol: CloneProtocol,
  targetPath: string,
  resolveCloneUrl?: CloneUrlResolver,
): { command: string; args: string[] } {
  if (resolveCloneUrl) {
    const resolvedUrl = resolveCloneUrl(repo, protocol);
    return {
      command: "git",
      args: ["clone", "--progress", "--", resolvedUrl, targetPath],
    };
  }

  if (protocol === "gh") {
    return {
      command: "gh",
      args: ["repo", "clone", repo, targetPath, "--", "--progress"],
    };
  }

  const remoteUrl =
    protocol === "https" ? `https://github.com/${repo}.git` : `git@github.com:${repo}.git`;
  return {
    command: "git",
    args: ["clone", "--progress", "--", remoteUrl, targetPath],
  };
}

function parseGitProgressPercent(line: string): number | undefined {
  const match = /(\d{1,3})%/.exec(line);
  if (!match?.[1]) {
    return undefined;
  }
  const value = Number.parseInt(match[1], 10);
  if (Number.isNaN(value)) {
    return undefined;
  }
  return Math.max(0, Math.min(100, value));
}

async function runCloneSubprocess(
  command: string,
  args: readonly string[],
  onProgress: (message: string, percent?: number) => void,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...args], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      },
    });

    let stderrRemainder = "";
    const stderrLines: string[] = [];

    const flushLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) {
        return;
      }
      stderrLines.push(trimmed);
      if (stderrLines.length > 30) {
        stderrLines.shift();
      }
      onProgress(trimmed, parseGitProgressPercent(trimmed));
    };

    child.stderr.on("data", (chunk: Buffer) => {
      stderrRemainder += chunk.toString("utf8");
      const parts = stderrRemainder.split(/[\r\n]+/);
      stderrRemainder = parts.pop() ?? "";
      for (const part of parts) {
        flushLine(part);
      }
    });

    child.once("error", (error) => {
      reject(new Error(`Failed to start ${command}: ${error.message}`));
    });

    child.once("close", (code, signal) => {
      if (stderrRemainder.trim().length > 0) {
        flushLine(stderrRemainder);
      }
      if (code === 0) {
        resolve();
        return;
      }
      const tail = stderrLines.slice(-3).join(" | ");
      reject(
        new Error(
          `${command} exited with ${code !== null ? `code ${code}` : `signal ${signal}`}${tail ? `: ${tail}` : ""}`,
        ),
      );
    });
  });
}

export function registerRepoCapabilities(
  registry: CapabilityRegistry,
  options: RegisterRepoCapabilitiesOptions,
): void {
  const { repoIndex, cloneTracker, resolveCloneUrl } = options;

  registry.registerCapability({
    id: "repos.find",
    inputSchema: ReposFindInputSchema,
    async handle(input, ctx): Promise<RepoFindResult> {
      const localConfig = await ctx.getLocalConfig();
      return repoIndex.find(input.repo, localConfig, { refresh: input.refresh });
    },
  });

  registry.registerCapability({
    id: "repos.link",
    inputSchema: ReposLinkInputSchema,
    async handle(input, ctx): Promise<ReposLinkResult> {
      const repo = normalizeRepoSlug(input.repo);
      const canonicalPath = await validateExistingDirectoryPath(input.path, "path");
      const shouldPin = Boolean(input.pin);

      const updatedConfig = await ctx.updateLocalConfig((current) =>
        addManualLinkToConfig(current, repo, canonicalPath, shouldPin),
      );

      await repoIndex.refresh(updatedConfig);
      const found = await repoIndex.find(repo, updatedConfig);

      return {
        repo,
        path: canonicalPath,
        pinned: shouldPin,
        manualLinks: updatedConfig.manualLinks[repo] ?? [],
        matches: found.matches,
      };
    },
  });

  registry.registerCapability({
    id: "repos.unlink",
    inputSchema: ReposUnlinkInputSchema,
    async handle(input, ctx): Promise<ReposUnlinkResult> {
      const repo = normalizeRepoSlug(input.repo);
      const targetCanonical = input.path ? await canonicalizeExistingPath(input.path) : null;
      const targetResolved = input.path ? path.resolve(expandHome(input.path)) : null;

      const currentConfig = await ctx.getLocalConfig();
      const discoveredBefore = await repoIndex.find(repo, currentConfig);
      const discoveredPaths = new Set(
        discoveredBefore.matches.filter((m) => m.source === "discovered").map((m) => m.path),
      );

      let removedPaths: string[] = [];

      const updatedConfig = await ctx.updateLocalConfig(async (current) => {
        const nextManualLinks: Record<string, string[]> = {};
        const existingForRepo: string[] = [];
        const removedThisRun: string[] = [];

        for (const [key, paths] of Object.entries(current.manualLinks)) {
          if (key.toLowerCase() === repo) {
            existingForRepo.push(...paths);
          } else {
            nextManualLinks[key] = [...paths];
          }
        }

        if (!targetCanonical) {
          removedThisRun.push(...existingForRepo);
        } else {
          const kept: string[] = [];
          for (const linkedPath of existingForRepo) {
            const resolvedLinked = path.resolve(expandHome(linkedPath));
            const canonicalLinked = await canonicalizeExistingPath(linkedPath);
            if (
              linkedPath === targetCanonical ||
              resolvedLinked === targetCanonical ||
              resolvedLinked === targetResolved ||
              canonicalLinked === targetCanonical
            ) {
              removedThisRun.push(linkedPath);
            } else {
              kept.push(linkedPath);
            }
          }
          if (kept.length > 0) {
            nextManualLinks[repo] = kept;
          }
        }

        const removedPathSet = new Set<string>();
        for (const removed of removedThisRun) {
          removedPathSet.add(removed);
          removedPathSet.add(path.resolve(expandHome(removed)));
          removedPathSet.add(await canonicalizeExistingPath(removed));
        }

        const nextPinnedDefaults = { ...current.pinnedDefaults };
        for (const [key, pinnedPath] of Object.entries(nextPinnedDefaults)) {
          if (key.toLowerCase() !== repo) {
            continue;
          }
          const resolvedPinned = path.resolve(expandHome(pinnedPath));
          const canonicalPinned = await canonicalizeExistingPath(pinnedPath);
          const wasRemoved =
            removedPathSet.has(pinnedPath) ||
            removedPathSet.has(resolvedPinned) ||
            removedPathSet.has(canonicalPinned);
          if (wasRemoved && !discoveredPaths.has(canonicalPinned)) {
            delete nextPinnedDefaults[key];
          }
        }

        removedPaths = removedThisRun;

        return {
          ...current,
          manualLinks: nextManualLinks,
          pinnedDefaults: nextPinnedDefaults,
        };
      });

      await repoIndex.refresh(updatedConfig);

      return {
        repo,
        removedPaths,
        remainingLinks: updatedConfig.manualLinks[repo] ?? [],
      };
    },
  });

  registry.registerCapability({
    id: "repos.pin",
    inputSchema: ReposPinInputSchema,
    async handle(input, ctx): Promise<ReposPinResult> {
      const repo = normalizeRepoSlug(input.repo);
      const canonicalPath =
        input.path === null ? null : await validateExistingDirectoryPath(input.path, "path");

      await ctx.updateLocalConfig((current) => {
        const nextPinned = { ...current.pinnedDefaults };
        for (const key of Object.keys(nextPinned)) {
          if (key.toLowerCase() === repo) {
            delete nextPinned[key];
          }
        }
        if (canonicalPath !== null) {
          nextPinned[repo] = canonicalPath;
        }
        return {
          ...current,
          pinnedDefaults: nextPinned,
        };
      });

      return {
        repo,
        pinnedPath: canonicalPath,
      };
    },
  });

  registry.registerCapability({
    id: "repos.pickFolder",
    inputSchema: ReposPickFolderInputSchema,
    async handle(input, ctx): Promise<ReposPickFolderResult> {
      const opts = input ?? {};
      const repo = opts.repo ? normalizeRepoSlug(opts.repo) : null;
      const promptText =
        opts.prompt ??
        (repo ? `Choose local folder for ${repo}` : "Choose local repository folder");
      const escapedPrompt = escapeAppleScriptString(promptText);
      const script = `POSIX path of (choose folder with prompt "${escapedPrompt}")`;

      const result = await ctx.osRunner.exec("osascript", ["-e", script]);
      if (isPickerCancelled(result.exitCode, result.stdout, result.stderr)) {
        return {
          cancelled: true,
          path: null,
          linked: false,
          repo,
        };
      }

      if (result.exitCode !== 0) {
        const detail = result.stderr.trim() || result.stdout.trim() || "osascript failed";
        throw new DaemonError(500, "PICK_FOLDER_FAILED", `Folder picker failed: ${detail}`);
      }

      const rawSelected = result.stdout.trim();
      const canonicalPath = await validateExistingDirectoryPath(rawSelected, "selected folder");

      if (!repo) {
        return {
          cancelled: false,
          path: canonicalPath,
          linked: false,
          repo: null,
        };
      }

      const updatedConfig = await ctx.updateLocalConfig((current) =>
        addManualLinkToConfig(current, repo, canonicalPath, Boolean(opts.pin)),
      );
      await repoIndex.refresh(updatedConfig);

      return {
        cancelled: false,
        path: canonicalPath,
        linked: true,
        repo,
      };
    },
  });

  registry.registerCapability({
    id: "repos.clone",
    inputSchema: ReposCloneInputSchema,
    async handle(input, ctx): Promise<ReposCloneResult> {
      if (input.openAppId && !ctx.hasCapability("apps.open")) {
        throw new DaemonError(
          403,
          "CAPABILITY_NOT_ALLOWED",
          `Opening an app after clone requires the "apps.open" capability in Manifest for Script "${ctx.scriptId}"`,
        );
      }

      const repo = normalizeRepoSlug(input.repo);
      const [, defaultDirName] = repo.split("/");
      const parsedDirName = DirectoryNameSchema.safeParse(input.directoryName ?? defaultDirName);
      if (!parsedDirName.success) {
        throw new DaemonError(
          400,
          "INVALID_PAYLOAD",
          "Unable to derive a safe target directory name",
        );
      }
      const directoryName = parsedDirName.data;

      const localConfig = await ctx.getLocalConfig();
      const protocol: CloneProtocol = input.protocol ?? localConfig.cloneDefaults.protocol;
      const protectedRoots = await getProtectedCloneRoots(ctx);
      const parentDir = await resolveCloneParentDir(
        input.parentDir ?? localConfig.cloneDefaults.baseDir,
        protectedRoots,
      );
      const targetPath = path.resolve(parentDir, directoryName);
      if (path.dirname(targetPath) !== parentDir) {
        throw new DaemonError(400, "INVALID_PATH", "Target path escapes destination parentDir");
      }
      const canonicalTargetCandidate = await canonicalizePathOrNearestAncestor(targetPath);
      if (isInsideAnyRoot(canonicalTargetCandidate, protectedRoots)) {
        throw new DaemonError(
          400,
          "INVALID_PATH",
          "Target clone path must not be inside the websmith Workspace or Local Config directory",
        );
      }

      await assertCloneTargetAvailable(targetPath);

      if (input.openAppId) {
        await assertAppConfiguredForRepo(input.openAppId, ctx);
      }

      const cloneId = input.cloneId ?? crypto.randomUUID();
      const startedAt = new Date().toISOString();

      const emitProgress = (update: {
        stage: CloneStage;
        message: string;
        percent?: number;
        path?: string;
        error?: string;
      }) => {
        const timestamp = new Date().toISOString();
        const isTerminal = update.stage === "done" || update.stage === "error";
        cloneTracker.set({
          cloneId,
          repo,
          protocol,
          targetPath: update.path ?? targetPath,
          stage: update.stage,
          percent: update.percent,
          message: update.message,
          path: update.path,
          error: update.error,
          startedAt,
          updatedAt: timestamp,
          ...(isTerminal ? { completedAt: timestamp } : {}),
        });

        ctx.emitEvent({
          type: "clone.progress",
          cloneId,
          repo,
          stage: update.stage,
          percent: update.percent,
          message: update.message,
          path: update.path,
          error: update.error,
          timestamp,
        });
      };

      emitProgress({
        stage: "starting",
        percent: 0,
        message: `Preparing to clone ${repo} into ${targetPath}`,
      });

      const { command, args } = buildCloneCommand(repo, protocol, targetPath, resolveCloneUrl);

      try {
        emitProgress({
          stage: "cloning",
          percent: 5,
          message: `Cloning ${repo} via ${protocol}...`,
        });

        await runCloneSubprocess(command, args, (message, rawPercent) => {
          const scaledPercent =
            rawPercent !== undefined
              ? Math.min(85, Math.max(5, Math.round(rawPercent * 0.85)))
              : undefined;
          emitProgress({
            stage: "cloning",
            percent: scaledPercent,
            message,
          });
        });

        const canonicalTarget = await canonicalizeExistingPath(targetPath);

        emitProgress({
          stage: "indexing",
          percent: 90,
          message: "Refreshing Repo Index...",
          path: canonicalTarget,
        });

        if (resolveCloneUrl) {
          repoIndex.recordClonedRepoHint(repo, canonicalTarget);
        }

        let latestLocalConfig = await ctx.getLocalConfig();
        const canonicalRoots = await Promise.all(
          latestLocalConfig.scanRoots.map((root) => canonicalizeExistingPath(root)),
        );
        if (!isInsideAnyRoot(canonicalTarget, canonicalRoots)) {
          latestLocalConfig = await ctx.updateLocalConfig((current) =>
            addManualLinkToConfig(current, repo, canonicalTarget, false),
          );
        }

        await repoIndex.refresh(latestLocalConfig);

        let openedApp: AppsOpenResult | undefined;
        if (input.openAppId) {
          if (!ctx.hasCapability("apps.open")) {
            throw new DaemonError(
              403,
              "CAPABILITY_NOT_ALLOWED",
              `Opening an app after clone requires the "apps.open" capability in Manifest for Script "${ctx.scriptId}"`,
            );
          }
          emitProgress({
            stage: "opening",
            percent: 95,
            message: `Opening ${canonicalTarget} in ${input.openAppId}...`,
            path: canonicalTarget,
          });
          openedApp = await executeAppOpen(
            {
              appId: input.openAppId,
              target: {
                kind: "repo",
                path: canonicalTarget,
                repo,
              },
            },
            ctx,
          );
        }

        emitProgress({
          stage: "done",
          percent: 100,
          message: `Cloned ${repo} to ${canonicalTarget}`,
          path: canonicalTarget,
        });

        return {
          cloneId,
          repo,
          protocol,
          path: canonicalTarget,
          stage: "done",
          ...(openedApp ? { openedApp } : {}),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        emitProgress({
          stage: "error",
          message: `Clone failed: ${message}`,
          error: message,
        });
        if (error instanceof DaemonError) {
          throw error;
        }
        throw new DaemonError(500, "CLONE_FAILED", `Failed to clone ${repo}: ${message}`);
      }
    },
  });
}
