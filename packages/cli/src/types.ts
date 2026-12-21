export const EXIT_OK = 0;
export const EXIT_RUNTIME_ERROR = 1;
export const EXIT_USAGE_ERROR = 2;

export const CLI_VERSION = "0.1.0";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly cwd: () => string;
}

export const DEFAULT_CLI_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  cwd: () => process.cwd(),
};

export interface GlobalOptions {
  readonly json: boolean;
  readonly localConfig?: string;
  readonly workspace?: string;
  readonly help: boolean;
  readonly version: boolean;
}

export class CliError extends Error {
  readonly exitCode: number;
  readonly code: "USAGE_ERROR" | "VALIDATION_ERROR" | "RUNTIME_ERROR";
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    exitCode: number,
    code: "USAGE_ERROR" | "VALIDATION_ERROR" | "RUNTIME_ERROR",
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
    this.code = code;
    this.details = details;
  }
}

export class CliUsageError extends CliError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, EXIT_USAGE_ERROR, "USAGE_ERROR", details);
    this.name = "CliUsageError";
  }
}

export class CliValidationError extends CliError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, EXIT_USAGE_ERROR, "VALIDATION_ERROR", details);
    this.name = "CliValidationError";
  }
}

export class CliRuntimeError extends CliError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, EXIT_RUNTIME_ERROR, "RUNTIME_ERROR", details);
    this.name = "CliRuntimeError";
  }
}
