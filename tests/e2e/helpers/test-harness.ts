import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import {
  type AppDefinition,
  readLocalConfig,
  readWorkspaceConfig,
  writeLocalConfig,
} from "../../../packages/core/dist/index.js";
import {
  createDaemon,
  type DaemonInstance,
  type OsCommandResult,
  type OsRunner,
} from "../../../packages/daemon/dist/index.js";
import { type FixtureServer, startFixtureServer } from "./fixtures.js";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "../../..");
const CLI_ENTRY = path.join(REPO_ROOT, "packages/cli/dist/bin.js");

export interface RecordedOsCall {
  readonly command: string;
  readonly args: string[];
}

export interface E2eTestEnv {
  readonly tempRoot: string;
  readonly workspacePath: string;
  readonly localConfigPath: string;
  readonly scanRoot: string;
  readonly cloneBaseDir: string;
  readonly daemon: DaemonInstance;
  readonly pairingToken: string;
  readonly fixtureServer: FixtureServer;
  readonly bundleCode: string;
  readonly osCalls: RecordedOsCall[];
  readonly sseEvents: Array<Record<string, unknown>>;
  setPickFolderResponse(folderPath: string | null): void;
  setCloneSource(repoSlug: string, bareRepoPath: string): void;
  clearOsCalls(): void;
  createRenamedClone(dirName: string, remoteUrl: string, branch?: string): Promise<string>;
  addWorktree(mainClonePath: string, worktreeDirName: string, branch: string): Promise<string>;
  createBareRepo(name: string): Promise<string>;
  createExternalFolder(name: string): Promise<string>;
  addWorkspaceApp(app: AppDefinition): Promise<void>;
  attachToPage(page: Page): Promise<() => void>;
  turboNavigate(page: Page, pathname: string): Promise<void>;
  cleanup(): Promise<void>;
}

async function runGit(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Websmith Test",
      GIT_AUTHOR_EMAIL: "test@websmith.dev",
      GIT_COMMITTER_NAME: "Websmith Test",
      GIT_COMMITTER_EMAIL: "test@websmith.dev",
    },
  });
  return stdout.trim();
}

async function runCli(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
    },
  });
}

async function canonical(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export async function createE2eTestEnv(): Promise<E2eTestEnv> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "websmith-e2e-"));
  const workspacePath = path.join(tempRoot, "workspace");
  const localConfigPath = path.join(tempRoot, "config", "local.json");
  const scanRoot = path.join(tempRoot, "Coding");
  const cloneBaseDir = path.join(tempRoot, "Coding");
  const bundleOutDir = path.join(tempRoot, "dist");

  await mkdir(scanRoot, { recursive: true });

  // 1. Run REAL `websmith init` CLI
  await runCli(["init", workspacePath, "--local-config", localConfigPath, "--json"]);

  // Configure cloneDefaults.baseDir to point to temp scanRoot so cloned repos land in temp space
  const initialLocal = await readLocalConfig(localConfigPath);
  await writeLocalConfig(
    {
      ...initialLocal,
      scanRoots: [scanRoot],
      cloneDefaults: {
        protocol: "ssh",
        baseDir: cloneBaseDir,
      },
    },
    localConfigPath,
  );
  const pairingToken = initialLocal.pairingToken;

  // 2. Run REAL `websmith build` CLI to produce the exact bundled github-launcher.js
  await runCli([
    "build",
    "github-launcher",
    "--workspace",
    workspacePath,
    "--out-dir",
    bundleOutDir,
    "--json",
  ]);

  const bundleCode = await readFile(path.join(bundleOutDir, "github-launcher.js"), "utf8");

  // 3. Stub ONLY OS GUI boundary (`osRunner`) and `resolveCloneUrl`
  const osCalls: RecordedOsCall[] = [];
  let pickFolderPath: string | null = null;
  const cloneSources = new Map<string, string>();

  const osRunner: OsRunner = {
    async exec(command: string, args: readonly string[]): Promise<OsCommandResult> {
      osCalls.push({ command, args: [...args] });
      if (command === "osascript") {
        if (pickFolderPath === null) {
          return { exitCode: 1, stdout: "", stderr: "execution error: User canceled. (-128)" };
        }
        return { exitCode: 0, stdout: `${pickFolderPath}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  // 4. Start LIVE Daemon on 127.0.0.1:0 + local loopback GitHub fixture server
  const daemon = await createDaemon({
    port: 0,
    localConfigPath,
    osRunner,
    resolveCloneUrl(repo) {
      const mapped = cloneSources.get(repo.toLowerCase());
      if (!mapped) {
        throw new Error(`No local bare repo configured for ${repo}`);
      }
      return mapped;
    },
  });
  await daemon.start();

  const fixtureServer = await startFixtureServer();
  const sseEvents: Array<Record<string, unknown>> = [];
  const activeCleanups: Array<() => void> = [];

  return {
    tempRoot,
    workspacePath,
    localConfigPath,
    scanRoot,
    cloneBaseDir,
    daemon,
    pairingToken,
    fixtureServer,
    bundleCode,
    osCalls,
    sseEvents,

    setPickFolderResponse(folderPath: string | null) {
      pickFolderPath = folderPath;
    },

    setCloneSource(repoSlug: string, bareRepoPath: string) {
      cloneSources.set(repoSlug.toLowerCase(), bareRepoPath);
    },

    clearOsCalls() {
      osCalls.length = 0;
    },

    async createRenamedClone(dirName: string, remoteUrl: string, branch = "main"): Promise<string> {
      const repoDir = path.join(scanRoot, dirName);
      await mkdir(repoDir, { recursive: true });
      await runGit(["init", "-b", branch], repoDir);
      await writeFile(path.join(repoDir, "README.md"), `# ${dirName}\n`, "utf8");
      await runGit(["add", "README.md"], repoDir);
      await runGit(["commit", "-m", "Initial commit"], repoDir);
      await runGit(["remote", "add", "origin", remoteUrl], repoDir);
      return canonical(repoDir);
    },

    async addWorktree(
      mainClonePath: string,
      worktreeDirName: string,
      branch: string,
    ): Promise<string> {
      const wtDir = path.join(scanRoot, worktreeDirName);
      await runGit(["worktree", "add", "-b", branch, wtDir], mainClonePath);
      return canonical(wtDir);
    },

    async createBareRepo(name: string): Promise<string> {
      const bareDir = path.join(tempRoot, "remotes", `${name}.git`);
      const seedDir = path.join(tempRoot, "seed", name);
      await mkdir(bareDir, { recursive: true });
      await mkdir(seedDir, { recursive: true });

      await runGit(["init", "--bare", "-b", "main"], bareDir);
      await runGit(["init", "-b", "main"], seedDir);
      await writeFile(path.join(seedDir, "README.md"), `# ${name}\n`, "utf8");
      await runGit(["add", "README.md"], seedDir);
      await runGit(["commit", "-m", "Seed commit"], seedDir);
      await runGit(["remote", "add", "origin", bareDir], seedDir);
      await runGit(["push", "-u", "origin", "main"], seedDir);
      return canonical(bareDir);
    },

    async createExternalFolder(name: string): Promise<string> {
      const externalDir = path.join(tempRoot, "external", name);
      await mkdir(externalDir, { recursive: true });
      await writeFile(path.join(externalDir, "notes.txt"), "linked folder\n", "utf8");
      return canonical(externalDir);
    },

    async addWorkspaceApp(app: AppDefinition): Promise<void> {
      const current = await readWorkspaceConfig(workspacePath);
      const next = {
        ...current,
        apps: [...current.apps.filter((existing) => existing.id !== app.id), app],
      };
      await writeFile(
        path.join(workspacePath, "config.json"),
        `${JSON.stringify(next, null, 2)}\n`,
        "utf8",
      );
    },

    async attachToPage(page: Page): Promise<() => void> {
      // Intercept https://github.com/** and serve realistic local HTML fixtures (zero network calls)
      await page.route("https://github.com/**", async (route) => {
        const reqUrl = new URL(route.request().url());
        const target = `${fixtureServer.url}${reqUrl.pathname}${reqUrl.search}`;
        const response = await fetch(target);
        const body = await response.text();
        await route.fulfill({
          status: response.status,
          contentType: "text/html; charset=utf-8",
          body,
        });
      });

      // Expose bridge RPC from browser page to LIVE loopback Daemon
      await page.exposeFunction("__wsHostSendMessage", async (rawMessage: unknown) => {
        const message = rawMessage as Record<string, unknown>;
        if (message.type === "websmith:bridge.call") {
          const response = await fetch(`${daemon.url}/api/capabilities/call`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${pairingToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              scriptId: message.scriptId,
              url: message.url,
              capability: message.capability,
              ...(message.payload !== undefined ? { payload: message.payload } : {}),
            }),
          });
          const json = (await response.json()) as Record<string, unknown>;
          if (response.ok && json.ok === true) {
            return { ok: true, data: json.result };
          }
          return {
            ok: false,
            error: {
              code: typeof json.code === "string" ? json.code : `HTTP_${response.status}`,
              message: typeof json.error === "string" ? json.error : "Capability call failed",
              details: json.details,
            },
          };
        }

        if (message.type === "websmith:bridge.log") {
          await fetch(`${daemon.url}/api/logs`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${pairingToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              scriptId: message.scriptId,
              level: message.level,
              message: message.message,
              meta: message.meta,
              url: message.url,
              stack: message.stack,
              timestamp: message.timestamp,
            }),
          });
          return { ok: true };
        }

        return {
          ok: false,
          error: { code: "UNKNOWN_MESSAGE", message: "Unsupported bridge message type" },
        };
      });

      // Inject __WEBSMITH_TRANSPORT__ + event dispatcher before any page scripts run
      await page.addInitScript(() => {
        const g = globalThis as Record<string, unknown>;
        const listeners = new Set<(message: unknown) => void>();

        g.__WEBSMITH_SCRIPT_ID__ = "github-launcher";
        g.__wsDispatchDaemonEvent = (event: unknown) => {
          const pushMessage = { type: "websmith:event", event };
          for (const listener of [...listeners]) {
            listener(pushMessage);
          }
        };

        g.__WEBSMITH_TRANSPORT__ = {
          sendMessage(message: unknown) {
            const hostFn = g.__wsHostSendMessage as (msg: unknown) => Promise<unknown>;
            return hostFn(message);
          },
          onMessage(listener: (message: unknown) => void) {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
        };
      });

      // Execute the REAL bundled github-launcher.js on DOMContentLoaded (mirroring document_idle)
      await page.addInitScript((code: string) => {
        const boot = () => {
          const scriptEl = document.createElement("script");
          scriptEl.textContent = code;
          document.documentElement.appendChild(scriptEl);
        };
        if (document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", boot, { once: true });
        } else {
          boot();
        }
      }, bundleCode);

      // Subscribe to LIVE Daemon SSE stream and forward clone.progress & other events into the page
      const abortController = new AbortController();
      const sseReady = new Promise<void>((resolve) => {
        void (async () => {
          try {
            const response = await fetch(`${daemon.url}/api/events`, {
              headers: {
                Authorization: `Bearer ${pairingToken}`,
                Accept: "text/event-stream",
              },
              signal: abortController.signal,
            });
            resolve();
            if (!response.body) {
              return;
            }
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            while (!abortController.signal.aborted) {
              const { value, done } = await reader.read();
              if (done) {
                break;
              }
              buffer += decoder.decode(value, { stream: true });
              const frames = buffer.split(/\r?\n\r?\n/);
              buffer = frames.pop() ?? "";
              for (const frame of frames) {
                const dataLines = frame
                  .split(/\r?\n/)
                  .filter((line) => line.startsWith("data:"))
                  .map((line) => line.slice(5).trim());
                if (dataLines.length === 0) {
                  continue;
                }
                const payload = dataLines.join("\n");
                try {
                  const parsed = JSON.parse(payload) as Record<string, unknown>;
                  sseEvents.push(parsed);
                  if (!page.isClosed()) {
                    await page
                      .evaluate((ev) => {
                        const fn = (globalThis as Record<string, unknown>)
                          .__wsDispatchDaemonEvent as ((event: unknown) => void) | undefined;
                        fn?.(ev);
                      }, parsed)
                      .catch(() => {});
                  }
                } catch {
                  // Ignore malformed SSE frames
                }
              }
            }
          } catch {
            resolve();
          }
        })();
      });

      await sseReady;

      const detach = () => {
        abortController.abort();
      };
      activeCleanups.push(detach);
      return detach;
    },

    async turboNavigate(page: Page, pathname: string): Promise<void> {
      const fragmentHtml = fixtureServer.renderMainFragment(pathname);
      await page.evaluate(
        ({ nextPath, html }) => {
          const main = document.querySelector("main");
          if (main) {
            main.innerHTML = html;
          }
          window.history.pushState({}, "", nextPath);
          document.dispatchEvent(new CustomEvent("turbo:render"));
          document.dispatchEvent(new CustomEvent("turbo:load"));
          window.dispatchEvent(new CustomEvent("turbo:load"));
        },
        { nextPath: pathname, html: fragmentHtml },
      );
    },

    async cleanup(): Promise<void> {
      for (const fn of activeCleanups.splice(0)) {
        fn();
      }
      await daemon.stop();
      await fixtureServer.stop();
      await rm(tempRoot, { recursive: true, force: true });
    },
  };
}
