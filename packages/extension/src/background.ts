import {
  type BridgeCallRequestMessage,
  type BridgeCallResponseMessage,
  type BridgeEventPushMessage,
  type BridgeLogRequestMessage,
  type BridgeLogResponseMessage,
  WEBSMITH_EVENT_PORT_NAME,
} from "@websmith/bridge";
import { matchesUrl } from "./match-pattern.js";
import {
  isPopupRequestMessage,
  type PopupActionResult,
  type PopupRequestMessage,
  type PopupScriptSummary,
  type PopupState,
  STORAGE_CONFIG_KEY,
  SYNC_ALARM_NAME,
} from "./protocol.js";
import {
  type DaemonStatusResponse,
  DaemonStatusResponseSchema,
  DEFAULT_DAEMON_URL,
  type ExtensionDaemonEvent,
  type ExtensionScriptManifest,
  normalizeLoopbackDaemonUrl,
  parsePairLink,
  type ScriptBundleItem,
  ScriptsBundlesResponseSchema,
  ScriptsMetaResponseSchema,
  type StoredExtensionConfig,
  StoredExtensionConfigSchema,
  ToggleScriptResponseSchema,
} from "./schemas.js";
import { wrapScriptCode } from "./script-wrapper.js";
import { createSseClient, type SseClient, type SseConnectionStatus } from "./sse-client.js";
import type {
  RegisteredUserScript,
  WebExtAlarm,
  WebExtApi,
  WebExtMessageListener,
  WebExtMessageSender,
  WebExtPort,
  WebExtTab,
  WebExtTabChangeInfo,
} from "./webext-api.js";

export interface CreateBackgroundControllerOptions {
  readonly api: WebExtApi;
  readonly fetchImpl?: typeof fetch;
  readonly sseReconnectBaseDelayMs?: number;
  readonly sseReconnectMaxDelayMs?: number;
  readonly syncAlarmPeriodMinutes?: number;
}

export interface PairResult {
  readonly ok: boolean;
  readonly status?: DaemonStatusResponse;
  readonly code?: string;
  readonly error?: string;
}

export interface SyncResult {
  readonly ok: boolean;
  readonly revision: number;
  readonly registeredCount: number;
  readonly error?: string;
}

export interface ConnectionState {
  readonly paired: boolean;
  readonly connected: boolean;
  readonly sseStatus: SseConnectionStatus;
  readonly daemonUrl: string;
  readonly revision: number;
  readonly lastError: string | null;
}

export interface BackgroundController {
  start(): Promise<void>;
  stop(): void;
  pair(daemonUrl: string, pairingToken: string): Promise<PairResult>;
  pairFromLink(pairLink: string): Promise<PairResult>;
  unpair(): Promise<void>;
  syncScripts(): Promise<SyncResult>;
  toggleScript(scriptId: string, enabled?: boolean): Promise<PopupActionResult>;
  getPopupState(): Promise<PopupState>;
  getConnectionState(): ConnectionState;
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

function isBridgeCallMessage(value: unknown): value is BridgeCallRequestMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const msg = value as Record<string, unknown>;
  return (
    msg.type === "websmith:bridge.call" &&
    typeof msg.scriptId === "string" &&
    typeof msg.capability === "string"
  );
}

function isBridgeLogMessage(value: unknown): value is BridgeLogRequestMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const msg = value as Record<string, unknown>;
  return (
    msg.type === "websmith:bridge.log" &&
    typeof msg.scriptId === "string" &&
    typeof msg.level === "string" &&
    typeof msg.message === "string"
  );
}

function buildRegistrationSignature(bundle: ScriptBundleItem): string {
  return `${bundle.hash}:${JSON.stringify(bundle.manifest)}`;
}

function toRegisteredUserScript(bundle: ScriptBundleItem): RegisteredUserScript {
  return {
    id: bundle.id,
    matches: [...bundle.manifest.matches],
    ...(bundle.manifest.excludeMatches && bundle.manifest.excludeMatches.length > 0
      ? { excludeMatches: [...bundle.manifest.excludeMatches] }
      : {}),
    runAt: bundle.manifest.runAt,
    world: "USER_SCRIPT",
    js: [{ code: wrapScriptCode(bundle.id, bundle.code) }],
  };
}

function isLoopbackPairPageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "http:" && parsed.hostname === "127.0.0.1" && parsed.pathname === "/pair"
    );
  } catch {
    return false;
  }
}

function authHeaders(pairingToken: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${pairingToken}`,
    ...extra,
  };
}

export function createBackgroundController(
  options: CreateBackgroundControllerOptions,
): BackgroundController {
  const { api } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const syncAlarmPeriodMinutes = options.syncAlarmPeriodMinutes ?? 1;
  const runSyncSerial = createSerialQueue();

  let started = false;
  let config: StoredExtensionConfig | null = null;
  let sseClient: SseClient | null = null;
  let sseStatus: SseConnectionStatus = "disconnected";
  let daemonReachable = false;
  let revision = 0;
  let lastError: string | null = null;

  const scriptsById = new Map<string, ExtensionScriptManifest>();
  const registeredSignatures = new Map<string, string>();
  const eventPorts = new Set<WebExtPort>();

  async function loadStoredConfig(): Promise<StoredExtensionConfig | null> {
    const raw = await api.storage.local.get(STORAGE_CONFIG_KEY);
    const parsed = StoredExtensionConfigSchema.safeParse(raw[STORAGE_CONFIG_KEY]);
    if (!parsed.success) {
      config = null;
      return null;
    }
    try {
      const normalizedUrl = normalizeLoopbackDaemonUrl(parsed.data.daemonUrl);
      config = { daemonUrl: normalizedUrl, pairingToken: parsed.data.pairingToken };
      return config;
    } catch {
      config = null;
      return null;
    }
  }

  function stopSse(): void {
    if (sseClient) {
      sseClient.stop();
      sseClient = null;
    }
    sseStatus = "disconnected";
  }

  function ensureSseConnected(): void {
    if (!config) {
      stopSse();
      return;
    }
    if (sseClient?.isRunning()) {
      return;
    }
    stopSse();
    const activeConfig = config;
    sseClient = createSseClient({
      daemonUrl: activeConfig.daemonUrl,
      pairingToken: activeConfig.pairingToken,
      fetchImpl,
      reconnectBaseDelayMs: options.sseReconnectBaseDelayMs,
      reconnectMaxDelayMs: options.sseReconnectMaxDelayMs,
      onEvent(event) {
        void handleDaemonEvent(event);
      },
      onStatusChange(status, detail) {
        sseStatus = status;
        if (status === "connected") {
          daemonReachable = true;
          lastError = null;
        } else if (status === "unauthorized") {
          daemonReachable = false;
          lastError = detail ?? "Pairing Token rejected by Daemon";
        } else if (status === "disconnected") {
          daemonReachable = false;
          if (detail) {
            lastError = detail;
          }
        }
      },
    });
    sseClient.start();
  }

  async function ensureSyncAlarm(): Promise<void> {
    await api.alarms.create(SYNC_ALARM_NAME, {
      periodInMinutes: syncAlarmPeriodMinutes,
    });
  }

  async function hasUserScriptsPermission(): Promise<boolean> {
    if (!api.permissions?.contains) {
      return true;
    }
    try {
      return await api.permissions.contains({ permissions: ["userScripts"] });
    } catch {
      return true;
    }
  }

  async function ensureUserScriptWorldConfigured(): Promise<void> {
    if (!api.userScripts.configureWorld) {
      return;
    }
    await api.userScripts.configureWorld({ messaging: true });
  }

  async function syncScriptsInternal(): Promise<SyncResult> {
    if (!config) {
      await loadStoredConfig();
    }
    if (!config) {
      scriptsById.clear();
      registeredSignatures.clear();
      if (await hasUserScriptsPermission()) {
        const existing = await api.userScripts.getScripts();
        if (existing.length > 0) {
          await api.userScripts.unregister({ ids: existing.map((s) => s.id) });
        }
      }
      daemonReachable = false;
      return { ok: false, revision, registeredCount: 0, error: "Not paired with Daemon" };
    }

    const activeConfig = config;
    try {
      const [bundlesRes, metaRes] = await Promise.all([
        fetchImpl(`${activeConfig.daemonUrl}/api/scripts/bundles`, {
          method: "GET",
          headers: authHeaders(activeConfig.pairingToken),
        }),
        fetchImpl(`${activeConfig.daemonUrl}/api/scripts`, {
          method: "GET",
          headers: authHeaders(activeConfig.pairingToken),
        }),
      ]);

      if (bundlesRes.status === 401 || metaRes.status === 401) {
        daemonReachable = false;
        lastError = "Daemon rejected Pairing Token (401 Unauthorized)";
        return {
          ok: false,
          revision,
          registeredCount: registeredSignatures.size,
          error: lastError,
        };
      }

      if (!bundlesRes.ok) {
        throw new Error(`GET /api/scripts/bundles failed with HTTP ${bundlesRes.status}`);
      }
      if (!metaRes.ok) {
        throw new Error(`GET /api/scripts failed with HTTP ${metaRes.status}`);
      }

      const bundlesPayload = ScriptsBundlesResponseSchema.parse(await bundlesRes.json());
      const metaPayload = ScriptsMetaResponseSchema.parse(await metaRes.json());

      revision = Math.max(bundlesPayload.revision, metaPayload.revision);
      daemonReachable = true;
      lastError = null;

      scriptsById.clear();
      for (const item of metaPayload.scripts) {
        scriptsById.set(item.id, item.manifest);
      }
      for (const bundle of bundlesPayload.scripts) {
        scriptsById.set(bundle.id, bundle.manifest);
      }

      if (!(await hasUserScriptsPermission())) {
        registeredSignatures.clear();
        lastError = 'Grant the "User Scripts" permission in the extension popup to inject Scripts.';
        return {
          ok: false,
          revision,
          registeredCount: 0,
          error: lastError,
        };
      }

      await ensureUserScriptWorldConfigured();

      const desiredEnabled = bundlesPayload.scripts.filter((b) => b.manifest.enabled);
      const desiredById = new Map(desiredEnabled.map((b) => [b.id, b]));

      const currentlyRegistered = await api.userScripts.getScripts();
      const currentlyRegisteredIds = new Set(currentlyRegistered.map((s) => s.id));

      const idsToUnregister: string[] = [];
      const toRegister: RegisteredUserScript[] = [];

      for (const existing of currentlyRegistered) {
        const desired = desiredById.get(existing.id);
        if (!desired) {
          idsToUnregister.push(existing.id);
          registeredSignatures.delete(existing.id);
          continue;
        }
        const nextSig = buildRegistrationSignature(desired);
        const prevSig = registeredSignatures.get(existing.id);
        if (prevSig !== nextSig) {
          idsToUnregister.push(existing.id);
          toRegister.push(toRegisteredUserScript(desired));
          registeredSignatures.set(existing.id, nextSig);
        }
      }

      for (const desired of desiredEnabled) {
        if (!currentlyRegisteredIds.has(desired.id)) {
          toRegister.push(toRegisteredUserScript(desired));
          registeredSignatures.set(desired.id, buildRegistrationSignature(desired));
        }
      }

      if (idsToUnregister.length > 0) {
        await api.userScripts.unregister({ ids: idsToUnregister });
      }
      if (toRegister.length > 0) {
        await api.userScripts.register(toRegister);
      }

      return {
        ok: true,
        revision,
        registeredCount: desiredEnabled.length,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      daemonReachable = false;
      lastError = message;
      return {
        ok: false,
        revision,
        registeredCount: registeredSignatures.size,
        error: message,
      };
    }
  }

  function syncScripts(): Promise<SyncResult> {
    return runSyncSerial(syncScriptsInternal);
  }

  async function reloadMatchingTabs(manifests: readonly ExtensionScriptManifest[]): Promise<void> {
    if (manifests.length === 0) {
      return;
    }
    const openTabs = await api.tabs.query({});
    const reloaded = new Set<number>();

    for (const tab of openTabs) {
      const tabUrl = tab.url;
      if (!tabUrl || reloaded.has(tab.id)) {
        continue;
      }
      const matched = manifests.some((manifest) =>
        matchesUrl(tabUrl, manifest.matches, manifest.excludeMatches),
      );
      if (matched) {
        reloaded.add(tab.id);
        await api.tabs.reload(tab.id).catch(() => {
          // Tab may have closed concurrently
        });
      }
    }
  }

  function matchesAnyEnabledScript(url: string, requiredCapability?: string): boolean {
    for (const manifest of scriptsById.values()) {
      if (!manifest.enabled) {
        continue;
      }
      if (requiredCapability && !manifest.capabilities.includes(requiredCapability)) {
        continue;
      }
      if (matchesUrl(url, manifest.matches, manifest.excludeMatches)) {
        return true;
      }
    }
    return false;
  }

  async function forwardEventToMatchingScripts(event: ExtensionDaemonEvent): Promise<void> {
    const pushMessage: BridgeEventPushMessage = {
      type: "websmith:event",
      event,
    };
    const requiredCapability = event.type === "clone.progress" ? "repos.clone" : undefined;

    const deliveredTabIds = new Set<number>();

    for (const port of [...eventPorts]) {
      const senderUrl = port.sender?.tab?.url ?? port.sender?.url;
      if (!senderUrl || !matchesAnyEnabledScript(senderUrl, requiredCapability)) {
        continue;
      }
      try {
        port.postMessage(pushMessage);
        if (port.sender?.tab?.id !== undefined) {
          deliveredTabIds.add(port.sender.tab.id);
        }
      } catch {
        eventPorts.delete(port);
      }
    }

    if (!api.tabs.sendMessage) {
      return;
    }

    const openTabs = await api.tabs.query({});
    for (const tab of openTabs) {
      if (deliveredTabIds.has(tab.id) || !tab.url) {
        continue;
      }
      if (!matchesAnyEnabledScript(tab.url, requiredCapability)) {
        continue;
      }
      await api.tabs.sendMessage(tab.id, pushMessage).catch(() => {
        // Tab may not have an active runtime.onMessage listener
      });
    }
  }

  async function handleDaemonEvent(event: ExtensionDaemonEvent): Promise<void> {
    if (event.type === "heartbeat") {
      return;
    }

    if (event.type === "scripts.updated") {
      const previousManifests = new Map(scriptsById);
      const syncResult = await syncScripts();
      if (syncResult.ok && event.reload) {
        const affectedManifests: ExtensionScriptManifest[] = [];
        if (event.scriptIds && event.scriptIds.length > 0) {
          for (const id of event.scriptIds) {
            const manifest = scriptsById.get(id) ?? previousManifests.get(id);
            if (manifest) {
              affectedManifests.push(manifest);
            }
          }
        } else {
          const allIds = new Set([...scriptsById.keys(), ...previousManifests.keys()]);
          for (const id of allIds) {
            const manifest = scriptsById.get(id) ?? previousManifests.get(id);
            if (manifest) {
              affectedManifests.push(manifest);
            }
          }
        }
        await reloadMatchingTabs(affectedManifests);
      }
      return;
    }

    // Forward clone.progress (and future non-heartbeat events) to matching tabs/scripts
    await forwardEventToMatchingScripts(event);
  }

  async function handleBridgeCall(
    message: BridgeCallRequestMessage,
    sender: WebExtMessageSender,
  ): Promise<BridgeCallResponseMessage> {
    if (!config) {
      await loadStoredConfig();
    }
    if (!config) {
      return {
        ok: false,
        error: {
          code: "NOT_PAIRED",
          message: "Extension is not paired with the local websmith Daemon",
        },
      };
    }

    const effectiveUrl = sender.tab?.url ?? sender.url;
    if (!effectiveUrl) {
      return {
        ok: false,
        error: {
          code: "FORBIDDEN",
          message: "Forbidden (403): browser-verified sender URL is required for capability calls",
          details: { status: 403 },
        },
      };
    }

    let manifest = scriptsById.get(message.scriptId);
    if (!manifest) {
      await syncScripts();
      manifest = scriptsById.get(message.scriptId);
    }

    if (!manifest) {
      return {
        ok: false,
        error: {
          code: "SCRIPT_NOT_FOUND",
          message: `Script "${message.scriptId}" is not registered`,
        },
      };
    }

    if (!manifest.enabled) {
      return {
        ok: false,
        error: {
          code: "SCRIPT_DISABLED",
          message: `Script "${message.scriptId}" is disabled`,
        },
      };
    }

    if (!matchesUrl(effectiveUrl, manifest.matches, manifest.excludeMatches)) {
      return {
        ok: false,
        error: {
          code: "URL_NOT_MATCHED",
          message: `URL "${effectiveUrl}" does not match Manifest patterns for Script "${message.scriptId}"`,
        },
      };
    }

    if (!manifest.capabilities.includes(message.capability)) {
      return {
        ok: false,
        error: {
          code: "CAPABILITY_NOT_ALLOWED",
          message: `Capability "${message.capability}" is not allowlisted in Manifest for Script "${message.scriptId}"`,
        },
      };
    }

    try {
      const response = await fetchImpl(`${config.daemonUrl}/api/capabilities/call`, {
        method: "POST",
        headers: authHeaders(config.pairingToken, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          scriptId: message.scriptId,
          url: effectiveUrl,
          capability: message.capability,
          ...(message.payload !== undefined ? { payload: message.payload } : {}),
        }),
      });

      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (response.ok && body?.ok === true) {
        return {
          ok: true,
          data: body.result,
        };
      }

      return {
        ok: false,
        error: {
          code: typeof body?.code === "string" ? body.code : `HTTP_${response.status}`,
          message:
            typeof body?.error === "string"
              ? body.error
              : `Daemon capability call failed with HTTP ${response.status}`,
          ...(body?.details !== undefined ? { details: body.details } : {}),
        },
      };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "DAEMON_UNREACHABLE",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  async function handleBridgeLog(
    message: BridgeLogRequestMessage,
    sender: WebExtMessageSender,
  ): Promise<BridgeLogResponseMessage> {
    if (!config) {
      await loadStoredConfig();
    }
    if (!config) {
      return { ok: false, error: "Extension is not paired with Daemon" };
    }

    const effectiveUrl = sender.tab?.url ?? sender.url ?? message.url;
    try {
      const response = await fetchImpl(`${config.daemonUrl}/api/logs`, {
        method: "POST",
        headers: authHeaders(config.pairingToken, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          scriptId: message.scriptId,
          level: message.level,
          message: message.message,
          ...(message.meta !== undefined ? { meta: message.meta } : {}),
          ...(effectiveUrl ? { url: effectiveUrl } : {}),
          ...(message.stack ? { stack: message.stack } : {}),
          ...(message.timestamp ? { timestamp: message.timestamp } : {}),
        }),
      });
      if (!response.ok) {
        return { ok: false, error: `POST /api/logs returned HTTP ${response.status}` };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function pair(rawDaemonUrl: string, rawPairingToken: string): Promise<PairResult> {
    let daemonUrl: string;
    try {
      daemonUrl = normalizeLoopbackDaemonUrl(rawDaemonUrl);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      lastError = msg;
      return { ok: false, code: "INVALID_DAEMON_URL", error: msg };
    }

    const pairingToken = rawPairingToken.trim();
    if (pairingToken.length === 0) {
      const msg = "Pairing Token is required";
      lastError = msg;
      return { ok: false, code: "MISSING_TOKEN", error: msg };
    }

    try {
      const response = await fetchImpl(`${daemonUrl}/api/status`, {
        method: "GET",
        headers: authHeaders(pairingToken),
      });

      if (response.status === 401 || response.status === 403) {
        const msg = "Invalid Pairing Token (Daemon returned 401 Unauthorized)";
        lastError = msg;
        return { ok: false, code: "UNAUTHORIZED", error: msg };
      }

      if (!response.ok) {
        const msg = `Daemon status check failed with HTTP ${response.status}`;
        lastError = msg;
        return { ok: false, code: `HTTP_${response.status}`, error: msg };
      }

      const status = DaemonStatusResponseSchema.parse(await response.json());
      const nextConfig: StoredExtensionConfig = { daemonUrl, pairingToken };
      await api.storage.local.set({ [STORAGE_CONFIG_KEY]: nextConfig });
      config = nextConfig;
      daemonReachable = true;
      lastError = null;
      revision = status.revision;

      await ensureSyncAlarm();
      await syncScripts();
      ensureSseConnected();

      return { ok: true, status };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      lastError = msg;
      return { ok: false, code: "CONNECTION_ERROR", error: msg };
    }
  }

  async function pairFromLink(pairLink: string): Promise<PairResult> {
    const parsed = parsePairLink(pairLink);
    if (!parsed) {
      const msg = "Invalid pair link (expected http://127.0.0.1:<port>/pair?token=<token>)";
      lastError = msg;
      return { ok: false, code: "INVALID_PAIR_LINK", error: msg };
    }
    return pair(parsed.daemonUrl, parsed.pairingToken);
  }

  async function unpair(): Promise<void> {
    stopSse();
    config = null;
    daemonReachable = false;
    lastError = null;
    scriptsById.clear();
    registeredSignatures.clear();
    await api.storage.local.remove(STORAGE_CONFIG_KEY);
    if (await hasUserScriptsPermission()) {
      const existing = await api.userScripts.getScripts();
      if (existing.length > 0) {
        await api.userScripts.unregister({ ids: existing.map((s) => s.id) });
      }
    }
  }

  async function getActiveTabUrl(): Promise<string | null> {
    const activeTabs = await api.tabs.query({ active: true, currentWindow: true });
    return activeTabs[0]?.url ?? null;
  }

  async function getPopupState(): Promise<PopupState> {
    if (!config) {
      await loadStoredConfig();
    }
    if (config && scriptsById.size === 0) {
      await syncScripts();
    }

    const activeTabUrl = await getActiveTabUrl();
    const allScripts: PopupScriptSummary[] = [...scriptsById.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((manifest) => ({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        enabled: manifest.enabled,
        matches: manifest.matches,
        ...(manifest.excludeMatches ? { excludeMatches: manifest.excludeMatches } : {}),
        capabilities: manifest.capabilities,
        ...(manifest.description ? { description: manifest.description } : {}),
        matchesActiveTab:
          activeTabUrl !== null &&
          matchesUrl(activeTabUrl, manifest.matches, manifest.excludeMatches),
      }));

    const userScriptsPermissionGranted = await hasUserScriptsPermission();

    return {
      paired: config !== null,
      connected: config !== null && (sseStatus === "connected" || daemonReachable),
      userScriptsPermissionGranted,
      daemonUrl: config?.daemonUrl ?? DEFAULT_DAEMON_URL,
      revision,
      activeTabUrl,
      matchingScripts: allScripts.filter((s) => s.matchesActiveTab),
      allScripts,
      lastError,
    };
  }

  async function toggleScript(scriptId: string, enabled?: boolean): Promise<PopupActionResult> {
    if (!config) {
      await loadStoredConfig();
    }
    if (!config) {
      return {
        ok: false,
        code: "NOT_PAIRED",
        error: "Extension is not paired with Daemon",
        state: await getPopupState(),
      };
    }

    try {
      const response = await fetchImpl(
        `${config.daemonUrl}/api/scripts/${encodeURIComponent(scriptId)}/toggle`,
        {
          method: "POST",
          headers: authHeaders(config.pairingToken, { "Content-Type": "application/json" }),
          body: JSON.stringify(enabled !== undefined ? { enabled } : {}),
        },
      );

      if (!response.ok) {
        const errBody = (await response.json().catch(() => null)) as {
          code?: string;
          error?: string;
        } | null;
        return {
          ok: false,
          code: errBody?.code ?? `HTTP_${response.status}`,
          error: errBody?.error ?? `Toggle failed with HTTP ${response.status}`,
          state: await getPopupState(),
        };
      }

      const toggled = ToggleScriptResponseSchema.parse(await response.json());
      scriptsById.set(toggled.id, toggled.manifest);
      await syncScripts();

      return {
        ok: true,
        state: await getPopupState(),
      };
    } catch (error) {
      return {
        ok: false,
        code: "DAEMON_UNREACHABLE",
        error: error instanceof Error ? error.message : String(error),
        state: await getPopupState(),
      };
    }
  }

  async function handlePopupCommand(message: PopupRequestMessage): Promise<unknown> {
    switch (message.type) {
      case "websmith:popup.getState":
        return getPopupState();
      case "websmith:popup.pair": {
        const result = await pair(message.daemonUrl, message.pairingToken);
        return {
          ok: result.ok,
          ...(result.code ? { code: result.code } : {}),
          ...(result.error ? { error: result.error } : {}),
          state: await getPopupState(),
        } satisfies PopupActionResult;
      }
      case "websmith:popup.pairFromLink": {
        const result = await pairFromLink(message.pairLink);
        return {
          ok: result.ok,
          ...(result.code ? { code: result.code } : {}),
          ...(result.error ? { error: result.error } : {}),
          state: await getPopupState(),
        } satisfies PopupActionResult;
      }
      case "websmith:popup.unpair": {
        await unpair();
        return {
          ok: true,
          state: await getPopupState(),
        } satisfies PopupActionResult;
      }
      case "websmith:popup.toggleScript":
        return toggleScript(message.scriptId, message.enabled);
      case "websmith:popup.syncNow": {
        const result = await syncScripts();
        if (config) {
          ensureSseConnected();
        }
        return {
          ok: result.ok,
          ...(result.error ? { error: result.error } : {}),
          state: await getPopupState(),
        } satisfies PopupActionResult;
      }
    }
  }

  const onUserScriptMessageListener: WebExtMessageListener = (message, sender, sendResponse) => {
    if (isBridgeCallMessage(message)) {
      void handleBridgeCall(message, sender).then(sendResponse);
      return true;
    }
    if (isBridgeLogMessage(message)) {
      void handleBridgeLog(message, sender).then(sendResponse);
      return true;
    }
    // Reject popup or unknown commands coming from a web page USER_SCRIPT world
    sendResponse({
      ok: false,
      error: {
        code: "FORBIDDEN",
        message: "User scripts are only allowed to send bridge.call and bridge.log messages",
      },
    });
    return false;
  };

  const onRuntimeMessageListener: WebExtMessageListener = (message, sender, sendResponse) => {
    if (isPopupRequestMessage(message)) {
      if (sender.tab) {
        sendResponse({
          ok: false,
          error: {
            code: "FORBIDDEN",
            message: "Popup commands are restricted to Extension pages",
          },
        });
        return false;
      }
      void handlePopupCommand(message).then(sendResponse);
      return true;
    }

    // Fallback path when a browser/test delivers user-script bridge messages via runtime.onMessage
    if (isBridgeCallMessage(message)) {
      void handleBridgeCall(message, sender).then(sendResponse);
      return true;
    }
    if (isBridgeLogMessage(message)) {
      void handleBridgeLog(message, sender).then(sendResponse);
      return true;
    }
    return undefined;
  };

  const onUserScriptConnectListener = (port: WebExtPort): void => {
    if (port.name !== WEBSMITH_EVENT_PORT_NAME) {
      return;
    }
    eventPorts.add(port);
    port.onDisconnect.addListener(() => {
      eventPorts.delete(port);
    });
  };

  const onWakeAndSync = (): void => {
    void (async () => {
      await loadStoredConfig();
      await ensureSyncAlarm();
      if (config) {
        await syncScripts();
        ensureSseConnected();
      }
    })();
  };

  const onAlarmListener = (alarm: WebExtAlarm): void => {
    if (alarm.name !== SYNC_ALARM_NAME) {
      return;
    }
    void (async () => {
      if (!config) {
        await loadStoredConfig();
      }
      if (config) {
        ensureSseConnected();
        await syncScripts();
      }
    })();
  };

  const onTabUpdatedListener = (
    _tabId: number,
    changeInfo: WebExtTabChangeInfo,
    tab: WebExtTab,
  ): void => {
    if (changeInfo.status !== "loading" && !changeInfo.url) {
      return;
    }
    const candidateUrl = changeInfo.url ?? tab.url;
    const parsedPair =
      candidateUrl && isLoopbackPairPageUrl(candidateUrl) ? parsePairLink(candidateUrl) : null;
    if (parsedPair && candidateUrl) {
      void (async () => {
        if (!config) {
          await loadStoredConfig();
        }
        if (
          config &&
          config.daemonUrl === parsedPair.daemonUrl &&
          config.pairingToken === parsedPair.pairingToken &&
          daemonReachable
        ) {
          return;
        }
        await pairFromLink(candidateUrl);
      })();
      return;
    }
    void (async () => {
      if (!config) {
        await loadStoredConfig();
      }
      if (config && sseStatus !== "connected") {
        ensureSseConnected();
        await syncScripts();
      }
    })();
  };

  return {
    async start(): Promise<void> {
      if (started) {
        return;
      }
      started = true;

      api.runtime.onMessage.addListener(onRuntimeMessageListener);
      api.runtime.onUserScriptMessage?.addListener(onUserScriptMessageListener);
      api.runtime.onUserScriptConnect?.addListener(onUserScriptConnectListener);
      api.runtime.onStartup.addListener(onWakeAndSync);
      api.runtime.onInstalled.addListener(onWakeAndSync);
      api.alarms.onAlarm.addListener(onAlarmListener);
      api.tabs.onUpdated.addListener(onTabUpdatedListener);

      await ensureSyncAlarm();
      await loadStoredConfig();
      if (config) {
        await syncScripts();
        ensureSseConnected();
      }
    },

    stop(): void {
      if (!started) {
        return;
      }
      started = false;
      stopSse();
      eventPorts.clear();

      api.runtime.onMessage.removeListener(onRuntimeMessageListener);
      api.runtime.onUserScriptMessage?.removeListener(onUserScriptMessageListener);
      api.runtime.onUserScriptConnect?.removeListener(onUserScriptConnectListener);
      api.runtime.onStartup.removeListener(onWakeAndSync);
      api.runtime.onInstalled.removeListener(onWakeAndSync);
      api.alarms.onAlarm.removeListener(onAlarmListener);
      api.tabs.onUpdated.removeListener(onTabUpdatedListener);
    },

    pair,
    pairFromLink,
    unpair,
    syncScripts,
    toggleScript,
    getPopupState,
    getConnectionState(): ConnectionState {
      return {
        paired: config !== null,
        connected: config !== null && sseStatus === "connected",
        sseStatus,
        daemonUrl: config?.daemonUrl ?? DEFAULT_DAEMON_URL,
        revision,
        lastError,
      };
    },
  };
}
