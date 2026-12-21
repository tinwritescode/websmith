import { CliUsageError, type GlobalOptions } from "./types.js";

export interface FlagSpec {
  readonly type: "boolean" | "string" | "string[]";
  readonly alias?: string;
}

export type FlagSchema = Record<string, FlagSpec>;

export interface ParsedCommandArgs {
  readonly positionals: string[];
  readonly flags: Record<string, boolean | string | string[]>;
  readonly global: GlobalOptions;
}

const GLOBAL_FLAGS: FlagSchema = {
  json: { type: "boolean" },
  "local-config": { type: "string" },
  workspace: { type: "string" },
  help: { type: "boolean", alias: "h" },
  version: { type: "boolean", alias: "v" },
};

function buildLookup(schema: FlagSchema): {
  byLong: Map<string, FlagSpec>;
  byAlias: Map<string, string>;
} {
  const byLong = new Map<string, FlagSpec>();
  const byAlias = new Map<string, string>();
  for (const [name, spec] of Object.entries({ ...GLOBAL_FLAGS, ...schema })) {
    byLong.set(name, spec);
    if (spec.alias) {
      byAlias.set(spec.alias, name);
    }
  }
  return { byLong, byAlias };
}

export function extractCommand(argv: readonly string[]): {
  readonly command?: string;
  readonly rest: string[];
} {
  const valueTakingGlobal = new Set(["--local-config", "--workspace"]);
  let commandIndex = -1;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === "--") {
      break;
    }
    if (valueTakingGlobal.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      continue;
    }
    commandIndex = i;
    break;
  }

  if (commandIndex === -1) {
    return { rest: [...argv] };
  }

  const command = argv[commandIndex];
  const rest = [...argv.slice(0, commandIndex), ...argv.slice(commandIndex + 1)];
  return { command, rest };
}

export function parseCommandArgs(
  argv: readonly string[],
  schema: FlagSchema = {},
): ParsedCommandArgs {
  const { byLong, byAlias } = buildLookup(schema);
  const positionals: string[] = [];
  const flags: Record<string, boolean | string | string[]> = {};

  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }

    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }

    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }

    let flagName: string;
    let inlineValue: string | undefined;

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flagName = token.slice(2, eqIdx);
        inlineValue = token.slice(eqIdx + 1);
      } else {
        flagName = token.slice(2);
      }
    } else {
      const aliasKey = token.slice(1);
      const mapped = byAlias.get(aliasKey);
      if (!mapped) {
        throw new CliUsageError(`Unknown option: ${token}`);
      }
      flagName = mapped;
    }

    const spec = byLong.get(flagName);
    if (!spec) {
      throw new CliUsageError(`Unknown option: --${flagName}`);
    }

    if (spec.type === "boolean") {
      if (inlineValue !== undefined) {
        if (inlineValue === "true") {
          flags[flagName] = true;
        } else if (inlineValue === "false") {
          flags[flagName] = false;
        } else {
          throw new CliUsageError(`Invalid boolean value for --${flagName}: ${inlineValue}`);
        }
      } else {
        flags[flagName] = true;
      }
      continue;
    }

    let value = inlineValue;
    if (value === undefined) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new CliUsageError(`Option --${flagName} requires a value`);
      }
      value = next;
      i += 1;
    }

    if (spec.type === "string") {
      flags[flagName] = value;
    } else {
      const existing = flags[flagName];
      if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        flags[flagName] = [value];
      }
    }
  }

  const global: GlobalOptions = {
    json: flags.json === true,
    localConfig: typeof flags["local-config"] === "string" ? flags["local-config"] : undefined,
    workspace: typeof flags.workspace === "string" ? flags.workspace : undefined,
    help: flags.help === true,
    version: flags.version === true,
  };

  return { positionals, flags, global };
}
