import { execFile } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DAEMON_VERSION = "0.1.0";
export const LOOPBACK_HOST = "127.0.0.1" as const;

export interface OsCommandOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface OsCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface OsRunner {
  exec(
    command: string,
    args: readonly string[],
    options?: OsCommandOptions,
  ): Promise<OsCommandResult>;
}

export function createDefaultOsRunner(): OsRunner {
  return {
    async exec(
      command: string,
      args: readonly string[],
      options: OsCommandOptions = {},
    ): Promise<OsCommandResult> {
      try {
        const { stdout, stderr } = await execFileAsync(command, [...args], {
          cwd: options.cwd,
          env: options.env,
          timeout: options.timeoutMs,
          encoding: "utf8",
        });
        return { exitCode: 0, stdout, stderr };
      } catch (error) {
        const err = error as { code?: number | string; stdout?: string; stderr?: string };
        return {
          exitCode: typeof err.code === "number" ? err.code : 1,
          stdout: typeof err.stdout === "string" ? err.stdout : "",
          stderr: typeof err.stderr === "string" ? err.stderr : String(error),
        };
      }
    },
  };
}

export class DaemonError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DaemonError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface DaemonExtraRouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly sendJson: (statusCode: number, body: unknown) => void;
  readonly readJsonBody: () => Promise<unknown>;
}

export type DaemonExtraRoute = (ctx: DaemonExtraRouteContext) => Promise<boolean> | boolean;
