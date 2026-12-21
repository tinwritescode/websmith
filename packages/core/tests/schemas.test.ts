import { describe, expect, it } from "vitest";
import {
  AppDefinitionSchema,
  BUILTIN_CAPABILITIES,
  CapabilityIdSchema,
  DaemonEventSchema,
  DEFAULT_DAEMON_PORT,
  DEFAULT_WORKSPACE_CONFIG,
  LocalConfigSchema,
  LogEntrySchema,
  ManifestSchema,
  WorkspaceConfigSchema,
} from "../src/index.js";

describe("CapabilityIdSchema", () => {
  it("accepts all built-in capabilities and valid custom action capabilities", () => {
    for (const cap of BUILTIN_CAPABILITIES) {
      expect(CapabilityIdSchema.parse(cap)).toBe(cap);
    }
    expect(CapabilityIdSchema.parse("action.notify")).toBe("action.notify");
    expect(CapabilityIdSchema.parse("action.open-ticket-1")).toBe("action.open-ticket-1");
  });

  it("rejects arbitrary shell or malformed capabilities", () => {
    const invalid = [
      "",
      "shell.exec",
      "repos.unknown",
      "action.",
      "action.1bad",
      "action.UpperCase",
      "action.has_underscore",
      "action.-dash",
    ];
    for (const cap of invalid) {
      expect(CapabilityIdSchema.safeParse(cap).success, `expected ${cap} to fail`).toBe(false);
    }
  });
});

describe("ManifestSchema", () => {
  it("parses a minimal manifest and applies canonical defaults", () => {
    const parsed = ManifestSchema.parse({
      id: "my-script",
      name: "My Script",
      version: "0.1.0",
      matches: ["https://github.com/*"],
    });

    expect(parsed).toEqual({
      id: "my-script",
      name: "My Script",
      version: "0.1.0",
      enabled: true,
      matches: ["https://github.com/*"],
      runAt: "document_idle",
      capabilities: [],
      entry: "index.ts",
    });
  });

  it("parses a full manifest with optional fields", () => {
    const parsed = ManifestSchema.parse({
      id: "github-launcher",
      name: "GitHub Launcher",
      version: "1.0.0",
      enabled: false,
      description: "Launch local apps from GitHub",
      matches: ["https://github.com/*"],
      excludeMatches: ["https://github.com/settings/*"],
      runAt: "document_end",
      capabilities: ["repos.find", "apps.open", "action.notify"],
      entry: "src/main.tsx",
    });

    expect(parsed.enabled).toBe(false);
    expect(parsed.excludeMatches).toEqual(["https://github.com/settings/*"]);
    expect(parsed.entry).toBe("src/main.tsx");
  });

  it("rejects invalid script IDs, empty matches, bad patterns, and unsafe entry paths", () => {
    const base = {
      id: "valid-id",
      name: "Valid",
      version: "0.1.0",
      matches: ["https://github.com/*"],
    };

    expect(ManifestSchema.safeParse({ ...base, id: "Bad_ID" }).success).toBe(false);
    expect(ManifestSchema.safeParse({ ...base, id: "-leading" }).success).toBe(false);
    expect(ManifestSchema.safeParse({ ...base, matches: [] }).success).toBe(false);
    expect(ManifestSchema.safeParse({ ...base, matches: ["not-a-pattern"] }).success).toBe(false);
    expect(ManifestSchema.safeParse({ ...base, capabilities: ["shell.exec"] }).success).toBe(false);
    expect(ManifestSchema.safeParse({ ...base, entry: "../escape.ts" }).success).toBe(false);
    expect(ManifestSchema.safeParse({ ...base, entry: "/etc/passwd" }).success).toBe(false);
    expect(ManifestSchema.safeParse({ ...base, runAt: "document_now" }).success).toBe(false);
  });
});

describe("WorkspaceConfigSchema & AppDefinitionSchema", () => {
  it("validates DEFAULT_WORKSPACE_CONFIG with zed and git-tree-compare", () => {
    const parsed = WorkspaceConfigSchema.parse(DEFAULT_WORKSPACE_CONFIG);
    expect(parsed.version).toBe(1);
    expect(parsed.apps.map((a) => a.id)).toEqual(["zed", "git-tree-compare"]);

    const zed = parsed.apps.find((a) => a.id === "zed");
    expect(zed?.repoTarget).toEqual({ command: "zed", args: ["{path}"] });

    const gtc = parsed.apps.find((a) => a.id === "git-tree-compare");
    expect(gtc?.repoTarget).toEqual({
      command: "open",
      args: ["-n", "-a", "git-tree-compare", "--args", "{path}"],
    });
    expect(gtc?.prTarget).toEqual({
      urlTemplate: "git-tree-compare://open?repo={repo}&pr={pr}",
    });
  });

  it("rejects an app with neither repoTarget nor prTarget", () => {
    const res = AppDefinitionSchema.safeParse({
      id: "empty-app",
      name: "Empty",
    });
    expect(res.success).toBe(false);
  });

  it("rejects duplicate app IDs in Workspace config", () => {
    const res = WorkspaceConfigSchema.safeParse({
      version: 1,
      apps: [
        { id: "zed", name: "Zed 1", repoTarget: { command: "zed", args: ["{path}"] } },
        { id: "zed", name: "Zed 2", repoTarget: { command: "zed", args: ["{path}"] } },
      ],
    });
    expect(res.success).toBe(false);
  });
});

describe("LocalConfigSchema", () => {
  const validToken = "a".repeat(64);

  it("parses minimal local config and applies defaults", () => {
    const parsed = LocalConfigSchema.parse({
      version: 1,
      workspacePath: "/Users/dev/websmith-scripts",
      pairingToken: validToken,
    });

    expect(parsed).toEqual({
      version: 1,
      workspacePath: "/Users/dev/websmith-scripts",
      daemonPort: DEFAULT_DAEMON_PORT,
      pairingToken: validToken,
      scanRoots: ["~/Coding"],
      scanDepth: 3,
      cloneDefaults: {
        protocol: "ssh",
        baseDir: "~/Coding",
      },
      manualLinks: {},
      pinnedDefaults: {},
    });
  });

  it("rejects malformed pairing token, invalid port, or out-of-range scanDepth", () => {
    const base = {
      version: 1,
      workspacePath: "/tmp/ws",
      pairingToken: validToken,
    };

    expect(LocalConfigSchema.safeParse({ ...base, pairingToken: "too-short" }).success).toBe(false);
    expect(LocalConfigSchema.safeParse({ ...base, pairingToken: "Z".repeat(64) }).success).toBe(
      false,
    );
    expect(LocalConfigSchema.safeParse({ ...base, daemonPort: 0 }).success).toBe(false);
    expect(LocalConfigSchema.safeParse({ ...base, daemonPort: 70000 }).success).toBe(false);
    expect(LocalConfigSchema.safeParse({ ...base, scanDepth: 0 }).success).toBe(false);
    expect(LocalConfigSchema.safeParse({ ...base, scanDepth: 11 }).success).toBe(false);
  });
});

describe("LogEntrySchema & DaemonEventSchema", () => {
  it("validates log entries and discriminated daemon events", () => {
    const log = LogEntrySchema.parse({
      id: "log-1",
      timestamp: "2026-01-01T00:00:00.000Z",
      scriptId: "github-launcher",
      level: "error",
      message: "Selector not found",
      url: "https://github.com/org/repo",
      stack: "Error: Selector not found",
      meta: { selector: ".btn" },
    });
    expect(log.level).toBe("error");

    const updated = DaemonEventSchema.parse({
      type: "scripts.updated",
      revision: 3,
      reload: false,
      scriptIds: ["github-launcher"],
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    expect(updated.type).toBe("scripts.updated");

    const cloneEvent = DaemonEventSchema.parse({
      type: "clone.progress",
      cloneId: "clone-1",
      repo: "tinwritescode/websmith",
      stage: "cloning",
      percent: 45,
      message: "Receiving objects",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    expect(cloneEvent.type).toBe("clone.progress");

    const hb = DaemonEventSchema.parse({
      type: "heartbeat",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    expect(hb.type).toBe("heartbeat");

    expect(
      DaemonEventSchema.safeParse({
        type: "unknown.event",
        timestamp: "2026-01-01T00:00:00.000Z",
      }).success,
    ).toBe(false);
  });
});
