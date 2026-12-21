import crypto from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  type BundledScript,
  buildAllScripts,
  buildScript,
  type CapabilityId,
  type DaemonEvent,
  expandHome,
  formatZodError,
  type LocalConfig,
  LogLevelSchema,
  ManifestSchema,
  matchesUrl,
  readLocalConfig,
  readWorkspaceConfig,
  resolveLocalConfigPath,
  resolveLocalStateDir,
  SCRIPT_MANIFEST_FILENAME,
  ScriptIdSchema,
  tryReadLocalConfig,
  validateWorkspace,
  WORKSPACE_SCRIPTS_DIRNAME,
  writeLocalConfig,
  ZodError,
} from "@websmith/core";
import { z } from "zod";
import { registerAppCapabilities } from "./capabilities/apps.js";
import { createHttpFetchCapability } from "./capabilities/http-fetch.js";
import {
  type CapabilityContext,
  type CapabilityRegistry,
  createCapabilityRegistry,
} from "./capabilities/registry.js";
import {
  type CloneUrlResolver,
  createCloneStatusRoute,
  createCloneTracker,
  registerRepoCapabilities,
} from "./capabilities/repos.js";
import { createStorageCapabilities } from "./capabilities/storage.js";
import { createCustomActionLoader } from "./custom-actions/loader.js";
import { type LogAppendInput, LogBuffer } from "./log-buffer.js";
import { createRepoIndex } from "./repos/repo-index.js";
import { SseHub } from "./sse.js";
import {
  createDefaultOsRunner,
  DAEMON_VERSION,
  DaemonError,
  type DaemonExtraRoute,
  LOOPBACK_HOST,
  type OsRunner,
} from "./types.js";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

const DeployBodySchema = z.object({
  reload: z.boolean().optional(),
  scriptId: ScriptIdSchema.optional(),
});

const ToggleBodySchema = z.object({
  enabled: z.boolean().optional(),
});

const CapabilityCallBodySchema = z.object({
  scriptId: ScriptIdSchema,
  url: z.string().url("Valid page URL is required"),
  capability: z.string().min(1, "Capability name is required"),
  payload: z.unknown().optional(),
});

const SingleLogInputSchema = z.object({
  id: z.string().min(1).optional(),
  timestamp: z.string().min(1).optional(),
  scriptId: ScriptIdSchema,
  level: LogLevelSchema,
  message: z.string(),
  meta: z.record(z.string(), z.unknown()).optional(),
  url: z.string().optional(),
  stack: z.string().optional(),
});

const PostLogsBodySchema = z.union([
  z.object({
    entries: z.array(SingleLogInputSchema).min(1, "entries must contain at least one log entry"),
  }),
  SingleLogInputSchema,
]);

export interface CreateDaemonOptions {
  readonly host?: string;
  readonly port?: number;
  readonly localConfigPath?: string;
  readonly workspacePath?: string;
  readonly pairingToken?: string;
  readonly registry?: CapabilityRegistry;
  readonly osRunner?: OsRunner;
  readonly fetchImpl?: typeof fetch;
  readonly resolveCloneUrl?: CloneUrlResolver;
  readonly bridgeEntryPath?: string;
  readonly maxLogsPerScript?: number;
  readonly maxTotalLogs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly extraRoutes?: readonly DaemonExtraRoute[];
}

export interface DaemonAddress {
  readonly host: typeof LOOPBACK_HOST;
  readonly port: number;
  readonly url: string;
}

export interface DaemonInstance {
  readonly host: typeof LOOPBACK_HOST;
  readonly port: number;
  readonly url: string;
  readonly workspacePath: string;
  readonly localConfigPath: string;
  readonly localStateDir: string;
  readonly registry: CapabilityRegistry;
  readonly logBuffer: LogBuffer;
  readonly startedAt: string;
  getRevision(): number;
  emitEvent(event: DaemonEvent): void;
  start(): Promise<DaemonAddress>;
  stop(): Promise<void>;
}

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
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

function extractRequestToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  const tokenHeader = req.headers["x-websmith-token"];
  if (typeof tokenHeader === "string" && tokenHeader.trim().length > 0) {
    return tokenHeader.trim();
  }
  return null;
}

function isTokenValid(provided: string | null, expectedHash: Buffer): boolean {
  if (!provided || provided.length === 0) {
    return false;
  }
  const providedHash = sha256(provided);
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

function sendHtml(res: ServerResponse, statusCode: number, html: string): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html, "utf8"),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  res.end(html);
}

const PAIR_PAGE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>websmith — Extension Pairing</title>
  </head>
  <body>
    <main>
      <h1>websmith Extension Pairing</h1>
      <p>If the websmith browser Extension is installed, it will pair with your local Daemon automatically.</p>
      <p>If not paired automatically, open the websmith Extension popup and paste your Pairing Token from <code>~/.config/websmith/local.json</code>.</p>
    </main>
  </body>
</html>
`;

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new DaemonError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 1 MiB limit");
    }
    chunks.push(buf);
  }

  if (totalBytes === 0) {
    return {};
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    return {};
  }

  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new DaemonError(
      400,
      "INVALID_JSON",
      `Malformed JSON request body: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function parseBody<T>(schema: z.ZodType<T>, raw: unknown): T {
  try {
    return schema.parse(raw);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new DaemonError(400, "INVALID_REQUEST", "Request validation failed", {
        issues: formatZodError(error),
      });
    }
    throw error;
  }
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

function serializeBundleForApi(bundle: BundledScript) {
  return {
    id: bundle.id,
    manifest: bundle.manifest,
    code: bundle.code,
    hash: bundle.hash,
    byteLength: bundle.byteLength,
  };
}

function serializeScriptMetaForApi(bundle: BundledScript) {
  return {
    id: bundle.id,
    manifest: bundle.manifest,
    hash: bundle.hash,
    byteLength: bundle.byteLength,
    warnings: bundle.warnings,
  };
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export async function createDaemon(options: CreateDaemonOptions = {}): Promise<DaemonInstance> {
  const requestedHost = options.host ?? LOOPBACK_HOST;
  if (requestedHost !== LOOPBACK_HOST) {
    throw new Error(
      `Daemon must bind exclusively to loopback host "${LOOPBACK_HOST}" (received "${requestedHost}")`,
    );
  }

  const localConfigPath = resolveLocalConfigPath(options.localConfigPath);
  const localStateDir = resolveLocalStateDir(localConfigPath);
  const existingLocalConfig: LocalConfig | null =
    options.workspacePath !== undefined && options.pairingToken !== undefined
      ? await tryReadLocalConfig(localConfigPath)
      : await readLocalConfig(localConfigPath);

  const rawWorkspacePath = (
    options.workspacePath ??
    existingLocalConfig?.workspacePath ??
    ""
  ).trim();
  if (!rawWorkspacePath) {
    throw new Error("Workspace path is required to start the Daemon");
  }
  const workspacePath = path.resolve(expandHome(rawWorkspacePath));

  const rawPairingToken = options.pairingToken ?? existingLocalConfig?.pairingToken;
  if (!rawPairingToken || rawPairingToken.trim().length === 0) {
    throw new Error("Pairing Token is required to start the Daemon");
  }
  const pairingToken: string = rawPairingToken;

  const configuredPort = options.port ?? existingLocalConfig?.daemonPort ?? 47821;
  if (!Number.isInteger(configuredPort) || configuredPort < 0 || configuredPort > 65535) {
    throw new Error(`Invalid Daemon port: ${configuredPort}`);
  }

  const expectedTokenHash = sha256(pairingToken);
  const registry = options.registry ?? createCapabilityRegistry();
  const [storageGet, storageSet, storageDelete] = createStorageCapabilities();
  if (!registry.has("http.fetch")) {
    registry.registerCapability(createHttpFetchCapability());
  }
  if (!registry.has("storage.get")) {
    registry.registerCapability(storageGet);
  }
  if (!registry.has("storage.set")) {
    registry.registerCapability(storageSet);
  }
  if (!registry.has("storage.delete")) {
    registry.registerCapability(storageDelete);
  }
  const customActionLoader = createCustomActionLoader(workspacePath);
  registry.registerDynamicCapabilityResolver((capability) =>
    customActionLoader.resolveCapability(capability),
  );
  registry.onReload(async () => {
    await customActionLoader.reload();
  });
  const repoIndex = createRepoIndex();
  const cloneTracker = createCloneTracker();
  if (!options.registry) {
    registerRepoCapabilities(registry, {
      repoIndex,
      cloneTracker,
      resolveCloneUrl: options.resolveCloneUrl,
    });
    registerAppCapabilities(registry);
  }
  const osRunner = options.osRunner ?? createDefaultOsRunner();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const logBuffer = new LogBuffer({
    maxEntriesPerScript: options.maxLogsPerScript,
    maxTotalEntries: options.maxTotalLogs,
  });
  const sseHub = new SseHub({
    heartbeatIntervalMs: options.heartbeatIntervalMs,
  });
  const extraRoutes: readonly DaemonExtraRoute[] = [
    createCloneStatusRoute(cloneTracker),
    ...(options.extraRoutes ?? []),
  ];
  const runWorkspaceMutation = createSerialQueue();
  const runLocalConfigWrite = createSerialQueue();

  let revision = 0;
  let boundPort = configuredPort;
  let startedAtMs = Date.now();
  let startedAt = new Date(startedAtMs).toISOString();
  let bundlesById = new Map<string, BundledScript>();
  let server: http.Server | null = null;

  async function loadAllBundles(): Promise<BundledScript[]> {
    const bundles = await buildAllScripts({
      workspacePath,
      writeToDisk: false,
      bridgeEntryPath: options.bridgeEntryPath,
    });
    bundlesById = new Map(bundles.map((b) => [b.id, b]));
    revision += 1;
    return bundles;
  }

  function sortedBundles(): BundledScript[] {
    return [...bundlesById.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  function emitEvent(event: DaemonEvent): void {
    sseHub.broadcast(event);
  }

  async function getLocalConfigForContext(): Promise<LocalConfig> {
    const loaded = await tryReadLocalConfig(localConfigPath);
    if (loaded) {
      return loaded;
    }
    return {
      version: 1,
      workspacePath,
      daemonPort: boundPort || configuredPort,
      pairingToken,
      scanRoots: ["~/Coding"],
      scanDepth: 3,
      cloneDefaults: { protocol: "ssh", baseDir: "~/Coding" },
      manualLinks: {},
      pinnedDefaults: {},
    };
  }

  async function updateLocalConfigSerialized(
    updater: (current: LocalConfig) => LocalConfig | Promise<LocalConfig>,
  ): Promise<LocalConfig> {
    return runLocalConfigWrite(async () => {
      const current = await getLocalConfigForContext();
      const updated = await updater(current);
      await writeLocalConfig(updated, localConfigPath);
      return readLocalConfig(localConfigPath);
    });
  }

  async function handleDeploy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = parseBody(DeployBodySchema, await readJsonBody(req));
    const reload = Boolean(body.reload);

    const outcome = await runWorkspaceMutation(async () => {
      const validation = await validateWorkspace(workspacePath, {
        scriptId: body.scriptId,
      });
      if (!validation.valid) {
        const summary = validation.errors.map((e) => e.message).join("; ");
        throw new DaemonError(422, "VALIDATION_ERROR", `Workspace validation failed: ${summary}`, {
          errors: validation.errors,
        });
      }

      let deployedBundles: BundledScript[];
      if (body.scriptId) {
        const rebuilt = await buildScript({
          workspacePath,
          scriptId: body.scriptId,
          writeToDisk: false,
          bridgeEntryPath: options.bridgeEntryPath,
        });
        bundlesById.set(rebuilt.id, rebuilt);
        deployedBundles = [rebuilt];
      } else {
        const rebuiltAll = await buildAllScripts({
          workspacePath,
          writeToDisk: false,
          bridgeEntryPath: options.bridgeEntryPath,
        });
        bundlesById = new Map(rebuiltAll.map((b) => [b.id, b]));
        deployedBundles = rebuiltAll;
      }

      await registry.runReloadHooks({
        workspacePath,
        localConfigPath,
        scriptId: body.scriptId,
      });

      revision += 1;
      const scriptIds = deployedBundles.map((b) => b.id);
      emitEvent({
        type: "scripts.updated",
        revision,
        reload,
        scriptIds,
        timestamp: new Date().toISOString(),
      });

      return { deployedBundles, revision };
    });

    sendJson(res, 200, {
      ok: true,
      revision: outcome.revision,
      reload,
      scripts: outcome.deployedBundles.map((b) => ({
        id: b.id,
        enabled: b.manifest.enabled,
        hash: b.hash,
        byteLength: b.byteLength,
        warnings: b.warnings,
      })),
      actions: customActionLoader.listActions(),
      actionErrors: customActionLoader.listErrors(),
    });
  }

  async function handleToggle(
    rawId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const parsedId = ScriptIdSchema.safeParse(rawId);
    if (!parsedId.success) {
      throw new DaemonError(404, "SCRIPT_NOT_FOUND", `Script "${rawId}" not found`);
    }
    const scriptId = parsedId.data;
    const body = parseBody(ToggleBodySchema, await readJsonBody(req));

    const outcome = await runWorkspaceMutation(async () => {
      const manifestPath = path.join(
        workspacePath,
        WORKSPACE_SCRIPTS_DIRNAME,
        scriptId,
        SCRIPT_MANIFEST_FILENAME,
      );

      let rawManifest: string;
      try {
        rawManifest = await readFile(manifestPath, "utf8");
      } catch (error) {
        if (isEnoent(error)) {
          throw new DaemonError(404, "SCRIPT_NOT_FOUND", `Script "${scriptId}" not found`);
        }
        throw error;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawManifest);
      } catch (error) {
        throw new DaemonError(
          422,
          "INVALID_MANIFEST",
          `Invalid JSON in manifest for "${scriptId}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      const manifest = ManifestSchema.parse(parsedJson);
      const nextEnabled = body.enabled !== undefined ? body.enabled : !manifest.enabled;
      const updatedManifest = ManifestSchema.parse({
        ...manifest,
        enabled: nextEnabled,
      });

      await writeFileAtomically(manifestPath, `${JSON.stringify(updatedManifest, null, 2)}\n`);

      const rebuilt = await buildScript({
        workspacePath,
        scriptId,
        writeToDisk: false,
        bridgeEntryPath: options.bridgeEntryPath,
      });
      bundlesById.set(rebuilt.id, rebuilt);

      revision += 1;
      emitEvent({
        type: "scripts.updated",
        revision,
        reload: false,
        scriptIds: [scriptId],
        timestamp: new Date().toISOString(),
      });

      return {
        manifest: updatedManifest,
        enabled: nextEnabled,
        revision,
      };
    });

    sendJson(res, 200, {
      ok: true,
      id: scriptId,
      enabled: outcome.enabled,
      revision: outcome.revision,
      manifest: outcome.manifest,
    });
  }

  async function handleCapabilityCall(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = parseBody(CapabilityCallBodySchema, await readJsonBody(req));

    const bundle = bundlesById.get(body.scriptId);
    if (!bundle) {
      throw new DaemonError(403, "SCRIPT_NOT_FOUND", `Script "${body.scriptId}" is not registered`);
    }

    if (!bundle.manifest.enabled) {
      throw new DaemonError(403, "SCRIPT_DISABLED", `Script "${body.scriptId}" is disabled`);
    }

    if (!matchesUrl(body.url, bundle.manifest.matches, bundle.manifest.excludeMatches)) {
      throw new DaemonError(
        403,
        "URL_NOT_MATCHED",
        `URL "${body.url}" does not match Manifest patterns for Script "${body.scriptId}"`,
      );
    }

    const allowedCapabilities = new Set<string>(bundle.manifest.capabilities);
    if (!allowedCapabilities.has(body.capability)) {
      throw new DaemonError(
        403,
        "CAPABILITY_NOT_ALLOWED",
        `Capability "${body.capability}" is not allowlisted in Manifest for Script "${body.scriptId}"`,
      );
    }

    const capability = body.capability as CapabilityId;
    const ctx: CapabilityContext = {
      scriptId: body.scriptId,
      url: body.url,
      allowedCapabilities,
      hasCapability: (cap) => allowedCapabilities.has(cap),
      workspacePath,
      localConfigPath,
      localStateDir,
      getLocalConfig: getLocalConfigForContext,
      updateLocalConfig: updateLocalConfigSerialized,
      getWorkspaceConfig: () => readWorkspaceConfig(workspacePath),
      emitEvent,
      osRunner,
      fetchImpl,
    };

    const result = await registry.execute(capability, body.payload, ctx);
    sendJson(res, 200, { ok: true, result });
  }

  async function handlePostLogs(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = parseBody(PostLogsBodySchema, await readJsonBody(req));
    if ("entries" in parsed) {
      const stored = parsed.entries.map((entry) => logBuffer.append(entry as LogAppendInput));
      sendJson(res, 201, {
        ok: true,
        entries: stored,
        count: stored.length,
      });
      return;
    }

    const stored = logBuffer.append(parsed as LogAppendInput);
    sendJson(res, 201, {
      ok: true,
      entry: stored,
    });
  }

  function handleGetLogs(requestUrl: URL, res: ServerResponse): void {
    const rawScriptId = requestUrl.searchParams.get("scriptId")?.trim();
    const rawLevel = requestUrl.searchParams.get("level")?.trim();
    const rawLimit = requestUrl.searchParams.get("limit")?.trim();

    let scriptId: string | undefined;
    if (rawScriptId && rawScriptId.length > 0) {
      const parsedId = ScriptIdSchema.safeParse(rawScriptId);
      if (!parsedId.success) {
        throw new DaemonError(400, "INVALID_QUERY", `Invalid scriptId: ${rawScriptId}`);
      }
      scriptId = parsedId.data;
    }

    let level: z.infer<typeof LogLevelSchema> | undefined;
    if (rawLevel && rawLevel.length > 0) {
      const parsedLevel = LogLevelSchema.safeParse(rawLevel);
      if (!parsedLevel.success) {
        throw new DaemonError(
          400,
          "INVALID_QUERY",
          `Invalid level: ${rawLevel} (expected debug, info, warn, or error)`,
        );
      }
      level = parsedLevel.data;
    }

    let limit: number | undefined;
    if (rawLimit && rawLimit.length > 0) {
      const parsedNum = Number(rawLimit);
      if (!Number.isInteger(parsedNum) || parsedNum < 1) {
        throw new DaemonError(
          400,
          "INVALID_QUERY",
          `Invalid limit: ${rawLimit} (expected positive integer)`,
        );
      }
      limit = parsedNum;
    }

    const result = logBuffer.query({ scriptId, level, limit });
    sendJson(res, 200, {
      ok: true,
      entries: result.entries,
      total: result.total,
    });
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const requestUrl = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}:${boundPort || 80}`);
    const pathname = requestUrl.pathname;

    // 1. Public endpoints (never leak secrets)
    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        version: DAEMON_VERSION,
        port: boundPort,
        revision,
      });
      return;
    }

    if (method === "GET" && pathname === "/pair") {
      sendHtml(res, 200, PAIR_PAGE_HTML);
      return;
    }

    // 2. Authentication gate for all protected routes
    const providedToken = extractRequestToken(req);
    if (!isTokenValid(providedToken, expectedTokenHash)) {
      sendJson(res, 401, {
        ok: false,
        code: "UNAUTHORIZED",
        error: "Missing or invalid Pairing Token",
      });
      return;
    }

    // 3. Protected API routes
    if (method === "GET" && pathname === "/api/status") {
      const all = sortedBundles();
      const enabledCount = all.filter((b) => b.manifest.enabled).length;
      const registeredCapabilities = Array.from(
        new Set([...registry.listRegistered(), ...customActionLoader.listCapabilityIds()]),
      ).sort((a, b) => a.localeCompare(b));
      sendJson(res, 200, {
        ok: true,
        version: DAEMON_VERSION,
        host: LOOPBACK_HOST,
        port: boundPort,
        revision,
        workspacePath,
        localConfigPath,
        startedAt,
        uptimeMs: Math.max(0, Date.now() - startedAtMs),
        scriptCount: all.length,
        enabledScriptCount: enabledCount,
        sseClients: sseHub.clientCount(),
        logCount: logBuffer.size(),
        registeredCapabilities,
        actions: customActionLoader.listActions(),
        actionErrors: customActionLoader.listErrors(),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/events") {
      sseHub.subscribe(req, res);
      return;
    }

    if (method === "GET" && pathname === "/api/scripts") {
      sendJson(res, 200, {
        ok: true,
        revision,
        scripts: sortedBundles().map(serializeScriptMetaForApi),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/scripts/bundles") {
      const includeAll = requestUrl.searchParams.get("all") === "true";
      const all = sortedBundles();
      const selected = includeAll ? all : all.filter((b) => b.manifest.enabled);
      sendJson(res, 200, {
        ok: true,
        revision,
        scripts: selected.map(serializeBundleForApi),
      });
      return;
    }

    const singleBundleMatch = /^\/api\/scripts\/([^/]+)\/bundle$/.exec(pathname);
    if (method === "GET" && singleBundleMatch?.[1]) {
      const rawId = decodeURIComponent(singleBundleMatch[1]);
      const parsedId = ScriptIdSchema.safeParse(rawId);
      if (!parsedId.success) {
        throw new DaemonError(404, "SCRIPT_NOT_FOUND", `Script "${rawId}" not found`);
      }
      const bundle = bundlesById.get(parsedId.data);
      if (!bundle) {
        throw new DaemonError(404, "SCRIPT_NOT_FOUND", `Script "${parsedId.data}" not found`);
      }
      sendJson(res, 200, {
        ok: true,
        revision,
        script: serializeBundleForApi(bundle),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/deploy") {
      await handleDeploy(req, res);
      return;
    }

    const toggleMatch = /^\/api\/scripts\/([^/]+)\/toggle$/.exec(pathname);
    if (method === "POST" && toggleMatch?.[1]) {
      await handleToggle(decodeURIComponent(toggleMatch[1]), req, res);
      return;
    }

    if (method === "POST" && pathname === "/api/capabilities/call") {
      await handleCapabilityCall(req, res);
      return;
    }

    if (method === "POST" && pathname === "/api/logs") {
      await handlePostLogs(req, res);
      return;
    }

    if (method === "GET" && pathname === "/api/logs") {
      handleGetLogs(requestUrl, res);
      return;
    }

    for (const extraRoute of extraRoutes) {
      const handled = await extraRoute({
        req,
        res,
        url: requestUrl,
        sendJson: (statusCode, body) => sendJson(res, statusCode, body),
        readJsonBody: () => readJsonBody(req),
      });
      if (handled) {
        return;
      }
    }

    sendJson(res, 404, {
      ok: false,
      code: "NOT_FOUND",
      error: `Route not found: ${method} ${pathname}`,
    });
  }

  const instance: DaemonInstance = {
    host: LOOPBACK_HOST,
    get port() {
      return boundPort;
    },
    get url() {
      return `http://${LOOPBACK_HOST}:${boundPort}`;
    },
    workspacePath,
    localConfigPath,
    localStateDir,
    registry,
    logBuffer,
    get startedAt() {
      return startedAt;
    },
    getRevision() {
      return revision;
    },
    emitEvent,
    async start(): Promise<DaemonAddress> {
      if (server) {
        return {
          host: LOOPBACK_HOST,
          port: boundPort,
          url: `http://${LOOPBACK_HOST}:${boundPort}`,
        };
      }

      await loadAllBundles();
      await customActionLoader.reload();
      startedAtMs = Date.now();
      startedAt = new Date(startedAtMs).toISOString();

      const httpServer = http.createServer((req, res) => {
        void handleRequest(req, res).catch((error) => {
          if (res.headersSent) {
            res.end();
            return;
          }
          if (error instanceof DaemonError) {
            sendJson(res, error.statusCode, {
              ok: false,
              code: error.code,
              error: error.message,
              ...(error.details ? { details: error.details } : {}),
            });
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          sendJson(res, 500, {
            ok: false,
            code: "INTERNAL_ERROR",
            error: message,
          });
        });
      });

      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(configuredPort, LOOPBACK_HOST, () => {
          httpServer.off("error", reject);
          resolve();
        });
      });

      const address = httpServer.address() as AddressInfo | null;
      if (!address) {
        httpServer.close();
        throw new Error("Failed to determine bound Daemon address");
      }

      boundPort = address.port;
      server = httpServer;
      return {
        host: LOOPBACK_HOST,
        port: boundPort,
        url: `http://${LOOPBACK_HOST}:${boundPort}`,
      };
    },
    async stop(): Promise<void> {
      sseHub.closeAll();
      if (!server) {
        return;
      }
      const closing = server;
      server = null;
      await new Promise<void>((resolve, reject) => {
        closing.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    },
  };

  return instance;
}
