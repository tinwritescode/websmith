import { lstat, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIo, runCli } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "websmith-skill-test-"));
  tempDirs.push(dir);
  return dir;
}

function captureIo(cwd: string = process.cwd()): {
  io: CliIo;
  getStdout: () => string;
  getStderr: () => string;
} {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      cwd: () => cwd,
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("websmith skill install", () => {
  it("copies bundled SKILL.md into <dir>/websmith/SKILL.md and is idempotent on re-run", async () => {
    const root = await makeTempDir();
    const customDir = path.join(root, "custom-skills");

    const first = captureIo();
    const code1 = await runCli(["skill", "install", "--dir", customDir, "--json"], first.io);
    expect(code1, first.getStderr() || first.getStdout()).toBe(0);

    const payload = JSON.parse(first.getStdout()) as {
      ok: boolean;
      command: string;
      skillName: string;
      mode: string;
      sourcePath: string;
      installed: Array<{ target: string; targetDir: string; skillPath: string; mode: string }>;
    };

    const expectedTargetDir = path.join(customDir, "websmith");
    const expectedSkillPath = path.join(expectedTargetDir, "SKILL.md");

    expect(payload).toMatchObject({
      ok: true,
      command: "skill install",
      skillName: "websmith",
      mode: "copy",
      installed: [
        {
          target: "custom",
          targetDir: expectedTargetDir,
          skillPath: expectedSkillPath,
          mode: "copy",
        },
      ],
    });

    const sourceContent = await readFile(payload.sourcePath, "utf8");
    const installedContent = await readFile(expectedSkillPath, "utf8");
    expect(installedContent).toBe(sourceContent);
    expect(installedContent).toContain("name: websmith");

    // Validate YAML frontmatter formatting (no blank line after opening ---, properly indented folded description)
    const frontmatterMatch = /^---\n([\s\S]*?)\n---\n/.exec(sourceContent);
    expect(frontmatterMatch, "SKILL.md must begin with valid YAML frontmatter").not.toBeNull();
    const frontmatterLines = (frontmatterMatch?.[1] ?? "").split("\n");
    expect(frontmatterLines[0]).toBe("name: websmith");
    expect(frontmatterLines[1]).toBe("description: >");
    expect(frontmatterLines.length).toBeGreaterThan(2);
    for (const continuationLine of frontmatterLines.slice(2)) {
      expect(continuationLine).toMatch(/^ {2}\S/);
    }
    expect(sourceContent).not.toContain(".innerHTML");
    expect(sourceContent).not.toContain('e.g. `"clone.progress"`, `"scripts.updated"`');

    // Mutate installed copy, then re-run to verify idempotent overwrite
    await writeFile(expectedSkillPath, "stale content", "utf8");
    const second = captureIo();
    const code2 = await runCli(["skill", "install", "--dir", customDir], second.io);
    expect(code2, second.getStderr()).toBe(0);
    expect(second.getStdout()).toContain(expectedSkillPath);
    expect(await readFile(expectedSkillPath, "utf8")).toBe(sourceContent);
  });

  it("supports --link symlink installation and cleanly switches between symlink and copy", async () => {
    const root = await makeTempDir();
    const customDir = path.join(root, "linked-skills");

    const linked = captureIo();
    const linkCode = await runCli(
      ["skill", "install", "--dir", customDir, "--link", "--json"],
      linked.io,
    );
    expect(linkCode, linked.getStderr() || linked.getStdout()).toBe(0);

    const linkPayload = JSON.parse(linked.getStdout()) as {
      mode: string;
      sourcePath: string;
      installed: Array<{ skillPath: string; mode: string }>;
    };
    const skillPath = linkPayload.installed[0]?.skillPath ?? "";
    expect(linkPayload.mode).toBe("link");
    expect(linkPayload.installed[0]?.mode).toBe("link");

    const linkStat = await lstat(skillPath);
    expect(linkStat.isSymbolicLink()).toBe(true);
    expect(await readlink(skillPath)).toBe(linkPayload.sourcePath);

    // Switching back to copy replaces the symlink with a regular file without modifying source
    const copied = captureIo();
    const copyCode = await runCli(["skill", "install", "--dir", customDir, "--json"], copied.io);
    expect(copyCode, copied.getStderr() || copied.getStdout()).toBe(0);
    const copyStat = await lstat(skillPath);
    expect(copyStat.isSymbolicLink()).toBe(false);
    expect(copyStat.isFile()).toBe(true);
  });

  it("installs into standard agent skill directories for each --target using --home", async () => {
    const fakeHome = await makeTempDir();

    const single = captureIo();
    const singleCode = await runCli(
      ["skill", "install", "--target", "claude", "--home", fakeHome, "--json"],
      single.io,
    );
    expect(singleCode, single.getStderr() || single.getStdout()).toBe(0);
    const singleJson = JSON.parse(single.getStdout()) as {
      installed: Array<{ target: string; skillPath: string }>;
    };
    expect(singleJson.installed).toEqual([
      {
        target: "claude",
        targetDir: path.join(fakeHome, ".claude", "skills", "websmith"),
        skillPath: path.join(fakeHome, ".claude", "skills", "websmith", "SKILL.md"),
        mode: "copy",
      },
    ]);

    const all = captureIo();
    const allCode = await runCli(
      ["skill", "install", "--target", "all", "--home", fakeHome, "--json"],
      all.io,
    );
    expect(allCode, all.getStderr() || all.getStdout()).toBe(0);
    const allJson = JSON.parse(all.getStdout()) as {
      installed: Array<{ target: string; skillPath: string }>;
    };
    expect(allJson.installed.map((i) => i.target)).toEqual([
      "claude",
      "codex",
      "antigravity",
      "cursor",
    ]);
    expect(allJson.installed.map((i) => i.skillPath)).toEqual([
      path.join(fakeHome, ".claude", "skills", "websmith", "SKILL.md"),
      path.join(fakeHome, ".codex", "skills", "websmith", "SKILL.md"),
      path.join(fakeHome, ".gemini", "config", "skills", "websmith", "SKILL.md"),
      path.join(fakeHome, ".cursor", "skills", "websmith", "SKILL.md"),
    ]);

    for (const item of allJson.installed) {
      const content = await readFile(item.skillPath, "utf8");
      expect(content).toContain("name: websmith");
    }
  });

  it("returns exit code 2 on invalid targets, unknown subcommands, or conflicting flags", async () => {
    const root = await makeTempDir();

    const badTarget = captureIo();
    expect(
      await runCli(
        ["skill", "install", "--target", "unknown-agent", "--home", root, "--json"],
        badTarget.io,
      ),
    ).toBe(2);
    expect(JSON.parse(badTarget.getStdout())).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
    });

    const badSubcmd = captureIo();
    expect(await runCli(["skill", "bogus", "--json"], badSubcmd.io)).toBe(2);

    const conflict = captureIo();
    expect(
      await runCli(
        ["skill", "install", "--target", "claude", "--dir", root, "--json"],
        conflict.io,
      ),
    ).toBe(2);

    const help = captureIo();
    expect(await runCli(["skill", "--help"], help.io)).toBe(0);
    expect(help.getStdout()).toContain("websmith skill");
  });
});
