import { access, copyFile, mkdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "@websmith/core";
import { parseCommandArgs } from "../args.js";
import { type CliIo, CliRuntimeError, CliUsageError, EXIT_OK } from "../types.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SKILL_NAME = "websmith";
export const BUNDLED_SKILL_PATH = path.resolve(THIS_DIR, "../../skills/websmith/SKILL.md");

export const AGENT_SKILL_TARGETS = ["claude", "codex", "antigravity", "cursor"] as const;
export type AgentSkillTarget = (typeof AGENT_SKILL_TARGETS)[number];

const TARGET_RELATIVE_DIRS: Readonly<Record<AgentSkillTarget, readonly string[]>> = {
  claude: [".claude", "skills", SKILL_NAME],
  codex: [".codex", "skills", SKILL_NAME],
  antigravity: [".gemini", "config", "skills", SKILL_NAME],
  cursor: [".cursor", "skills", SKILL_NAME],
};

export interface InstalledSkillEntry {
  readonly target: AgentSkillTarget | "custom";
  readonly targetDir: string;
  readonly skillPath: string;
  readonly mode: "copy" | "link";
}

export const SKILL_HELP = `Usage: websmith skill <subcommand> [options]

Manage the bundled websmith Agent Skill (SKILL.md).

Subcommands:
  install     Install the bundled websmith Skill into agent skill directories

Options:
  --target <name>         Agent target: claude, codex, antigravity, cursor, or all
                          (repeatable; defaults to all when --dir is omitted)
  --dir <path>            Install into <path>/websmith/SKILL.md instead of standard targets
  --home <path>           Override home directory used for standard target paths
  --link                  Symlink SKILL.md instead of copying
  --json                  Output machine-readable JSON
  -h, --help              Show this help message
`;

function resolveEffectiveHome(homeOverride?: string): string {
  if (homeOverride && homeOverride.trim().length > 0) {
    return path.resolve(expandHome(homeOverride.trim()));
  }
  const envHome = process.env.HOME;
  if (envHome && envHome.trim().length > 0) {
    return path.resolve(envHome.trim());
  }
  return path.resolve(os.homedir());
}

function isAgentSkillTarget(value: string): value is AgentSkillTarget {
  return (AGENT_SKILL_TARGETS as readonly string[]).includes(value);
}

function parseTargets(rawTargets: readonly string[] | undefined): AgentSkillTarget[] {
  if (!rawTargets || rawTargets.length === 0) {
    return [...AGENT_SKILL_TARGETS];
  }

  const resolved: AgentSkillTarget[] = [];
  const seen = new Set<AgentSkillTarget>();

  for (const raw of rawTargets) {
    const parts = raw
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length > 0);

    if (parts.length === 0) {
      throw new CliUsageError(
        `Invalid --target value "${raw}". Expected claude, codex, antigravity, cursor, or all.`,
      );
    }

    for (const part of parts) {
      if (part === "all") {
        for (const target of AGENT_SKILL_TARGETS) {
          if (!seen.has(target)) {
            seen.add(target);
            resolved.push(target);
          }
        }
        continue;
      }

      if (!isAgentSkillTarget(part)) {
        throw new CliUsageError(
          `Unknown --target "${part}". Expected one of: ${AGENT_SKILL_TARGETS.join(", ")}, all.`,
        );
      }

      if (!seen.has(part)) {
        seen.add(part);
        resolved.push(part);
      }
    }
  }

  return resolved;
}

async function ensureBundledSkillExists(sourcePath: string): Promise<void> {
  try {
    await access(sourcePath);
  } catch {
    throw new CliRuntimeError(`Bundled SKILL.md not found at ${sourcePath}`);
  }
}

async function installSkillFile(
  sourcePath: string,
  target: AgentSkillTarget | "custom",
  targetDir: string,
  mode: "copy" | "link",
): Promise<InstalledSkillEntry> {
  await mkdir(targetDir, { recursive: true });
  const skillPath = path.join(targetDir, "SKILL.md");
  await rm(skillPath, { force: true });

  if (mode === "link") {
    await symlink(sourcePath, skillPath);
  } else {
    await copyFile(sourcePath, skillPath);
  }

  return {
    target,
    targetDir,
    skillPath,
    mode,
  };
}

export async function runSkillCommand(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandArgs(argv, {
    target: { type: "string[]" },
    dir: { type: "string" },
    home: { type: "string" },
    link: { type: "boolean" },
  });

  if (parsed.global.help || parsed.positionals.length === 0) {
    io.stdout(SKILL_HELP);
    return EXIT_OK;
  }

  const subcommand = parsed.positionals[0];
  if (parsed.positionals.length > 1) {
    throw new CliUsageError(`Unexpected arguments for \`websmith skill ${subcommand}\``);
  }

  if (subcommand !== "install") {
    throw new CliUsageError(`Unknown skill subcommand "${subcommand}". Expected install.`);
  }

  const rawTargets = Array.isArray(parsed.flags.target) ? parsed.flags.target : undefined;
  const rawDir = typeof parsed.flags.dir === "string" ? parsed.flags.dir.trim() : undefined;
  const rawHome = typeof parsed.flags.home === "string" ? parsed.flags.home.trim() : undefined;
  const mode: "copy" | "link" = parsed.flags.link === true ? "link" : "copy";

  if (rawDir !== undefined && rawDir.length === 0) {
    throw new CliUsageError("Option --dir cannot be empty");
  }

  if (rawDir !== undefined && rawTargets !== undefined) {
    throw new CliUsageError("Cannot combine --dir with --target; choose one or the other");
  }

  await ensureBundledSkillExists(BUNDLED_SKILL_PATH);

  const effectiveHome = resolveEffectiveHome(rawHome);
  const destinations: Array<{ target: AgentSkillTarget | "custom"; targetDir: string }> =
    rawDir !== undefined
      ? [
          {
            target: "custom",
            targetDir: path.join(path.resolve(expandHome(rawDir, effectiveHome)), SKILL_NAME),
          },
        ]
      : parseTargets(rawTargets).map((target) => ({
          target,
          targetDir: path.join(effectiveHome, ...TARGET_RELATIVE_DIRS[target]),
        }));

  const installed: InstalledSkillEntry[] = [];
  for (const dest of destinations) {
    installed.push(await installSkillFile(BUNDLED_SKILL_PATH, dest.target, dest.targetDir, mode));
  }

  if (parsed.global.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: true,
          command: "skill install",
          skillName: SKILL_NAME,
          mode,
          sourcePath: BUNDLED_SKILL_PATH,
          installed,
        },
        null,
        2,
      )}\n`,
    );
    return EXIT_OK;
  }

  io.stdout(`Installed ${SKILL_NAME} skill (${mode}) from ${BUNDLED_SKILL_PATH}:\n`);
  for (const item of installed) {
    io.stdout(`  - ${item.target}: ${item.skillPath}\n`);
  }
  return EXIT_OK;
}
