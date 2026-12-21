import {
  DEFAULT_DAEMON_PORT,
  type LocalConfig,
  type LogEntry,
  type Manifest,
  resolveLocalConfigPath,
  tryReadLocalConfig,
} from "@websmith/core";
import {
  type CustomActionLoadError,
  LOOPBACK_HOST,
  type LoadedCustomActionSummary,
} from "@websmith/daemon";
import { CliRuntimeError, CliUsageError, CliValidationError } from "./types.js";

export interface DaemonHealthResponse {
  readonly ok: true;
  readonly version: string;
  readonly port: number;
  readonly revision: number;
}

export interface DaemonStatusResponse {
  readonly ok: true;
  readonly version: string;
  readonly host: string;
  readonly port: number;
  readonly revision: number;
  readonly workspacePath: string;
  readonly localConfigPath: string;
  readonly startedAt: string;
  readonly uptimeMs: number;
  readonly scriptCount: number;
  readonly enabledScriptCount: number;
  readonly sseClients: number;
  readonly logCount: number;
  readonly registeredCapabilities: string[];
  readonly actions?: LoadedCustomActionSummary[];
  readonly actionErrors?: CustomActionLoadError[];
}

export interface DaemonScriptSummary {
  readonly id: string;
  readonly manifest: Manifest;
  readonly hash: string;
  readonly byteLength: number;
  readonly warnings: string[];
}

export interface DaemonScriptsResponse {
  readonly ok: true;
  readonly revision: number;
  readonly scripts: DaemonScriptSummary[];
}

export interface DaemonDeployResponse {
  readonly ok: true;
  readonly revision: number;
  readonly reload: boolean;
  readonly scripts: Array<{
    readonly id: string;
    readonly enabled: boolean;
    readonly hash: string;
    readonly byteLength: number;
    readonly warnings: string[];
  }>;
  readonly actions?: LoadedCustomActionSummary[];
  readonly actionErrors?: CustomActionLoadError[];
}

export interface DaemonToggleResponse {
  readonly ok: true;
  readonly id: string;
  readonly enabled: boolean;
  readonly revision: number;
  readonly manifest: Manifest;
}

export interface DaemonLogsResponse {
  readonly ok: true;
  readonly entries: LogEntry[];
  readonly total: number;
}

export interface DaemonProbeResult {
  readonly running: boolean;
  readonly url: string;
  readonly port: number;
  readonly version?: string;
  readonly revision?: number;
  readonly status?: DaemonStatusResponse;
}

export function daemonBaseUrl(port: number): string {
  return `http://${LOOPBACK_HOST}:${port}`;
}

export async function requireLocalConfig(localConfigOverride?: string): Promise<{
  readonly localConfigPath: string;
  readonly config: LocalConfig;
}> {
  const localConfigPath = resolveLocalConfigPath(localConfigOverride);
  const config = await tryReadLocalConfig(localConfigPath);
  if (!config) {
    throw new CliUsageError(
      `Local Config not found at ${localConfigPath}. Run \`websmith init\` first.`,
    );
  }
  return { localConfigPath, config };
}

export async function requestDaemon<T>(
  config: Pick<LocalConfig, "daemonPort" | "pairingToken">,
  method: "GET" | "POST",
  routePath: string,
  body?: unknown,
): Promise<T> {
  const url = `${daemonBaseUrl(config.daemonPort)}${routePath}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.pairingToken}`,
  };
  let serializedBody: string | undefined;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    serializedBody = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: serializedBody,
    });
  } catch {
    throw new CliRuntimeError(
      `Daemon is not reachable at ${daemonBaseUrl(config.daemonPort)}. Start it with \`websmith daemon start\`.`,
      { daemonUrl: daemonBaseUrl(config.daemonPort), reason: "DAEMON_UNREACHABLE" },
    );
  }

  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new CliRuntimeError(
        `Daemon returned non-JSON response (${response.status}): ${text.slice(0, 200)}`,
      );
    }
  }

  if (!response.ok) {
    const message =
      typeof parsed.error === "string"
        ? parsed.error
        : `Daemon request failed with HTTP ${response.status}`;
    const details: Record<string, unknown> = {
      status: response.status,
      ...(typeof parsed.code === "string" ? { daemonCode: parsed.code } : {}),
      ...(typeof parsed.details === "object" && parsed.details !== null
        ? (parsed.details as Record<string, unknown>)
        : {}),
    };

    if (response.status === 400 || response.status === 422) {
      throw new CliValidationError(message, details);
    }
    throw new CliRuntimeError(message, details);
  }

  return parsed as T;
}

export async function probeDaemon(
  port: number = DEFAULT_DAEMON_PORT,
  pairingToken?: string,
): Promise<DaemonProbeResult> {
  const baseUrl = daemonBaseUrl(port);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);

  try {
    const healthRes = await fetch(`${baseUrl}/health`, { signal: controller.signal });
    if (!healthRes.ok) {
      return { running: false, url: baseUrl, port };
    }
    const health = (await healthRes.json()) as DaemonHealthResponse;

    let status: DaemonStatusResponse | undefined;
    if (pairingToken) {
      const statusRes = await fetch(`${baseUrl}/api/status`, {
        headers: { Authorization: `Bearer ${pairingToken}` },
        signal: controller.signal,
      });
      if (statusRes.ok) {
        status = (await statusRes.json()) as DaemonStatusResponse;
      }
    }

    return {
      running: true,
      url: baseUrl,
      port: health.port,
      version: health.version,
      revision: health.revision,
      status,
    };
  } catch {
    return { running: false, url: baseUrl, port };
  } finally {
    clearTimeout(timer);
  }
}
