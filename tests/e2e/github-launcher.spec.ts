import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { createE2eTestEnv, type E2eTestEnv } from "./helpers/test-harness.js";

const SHADOW_HOST = '[data-websmith-shadow-id="github-launcher:controls"]';
const PRIMARY_BTN = `${SHADOW_HOST} [data-ws-action="primary-open"]`;
const CHEVRON_BTN = `${SHADOW_HOST} [data-ws-action="toggle-popover"]`;
const PR_DIFF_BTN = `${SHADOW_HOST} [data-ws-action="open-pr-diff"]`;
const POPOVER = `${SHADOW_HOST} [data-ws-role="popover"]`;

let currentEnv: E2eTestEnv | undefined;

function getEnv(): E2eTestEnv {
  if (!currentEnv) {
    throw new Error("E2E test environment not initialized");
  }
  return currentEnv;
}

test.beforeEach(async () => {
  currentEnv = await createE2eTestEnv();
});

test.afterEach(async () => {
  await currentEnv?.cleanup();
  currentEnv = undefined;
});

test("1. mounts inside Shadow DOM near <> Code with full CSS isolation from GitHub host styles", async ({
  page,
}) => {
  const env = getEnv();
  await env.createRenamedClone("c3-nest", "git@github.com:tinwritescode/c3-ts.git");
  await env.attachToPage(page);

  await page.goto("https://github.com/tinwritescode/c3-ts");

  const host = page.locator(SHADOW_HOST);
  await expect(host).toHaveCount(1);
  await expect(page.locator(`${SHADOW_HOST} [data-ws-loaded="true"]`)).toBeVisible();

  // Verify host page button received aggressive host CSS, while Shadow DOM button is completely isolated
  const styles = await page.evaluate((hostSelector) => {
    const codeBtn = document.querySelector('[data-testid="code-button"]');
    const shadowHost = document.querySelector(hostSelector);
    const primaryBtn = shadowHost?.shadowRoot?.querySelector('[data-ws-action="primary-open"]');

    if (!codeBtn || !shadowHost || !primaryBtn) {
      return null;
    }

    const codeStyle = getComputedStyle(codeBtn);
    const primaryStyle = getComputedStyle(primaryBtn);
    return {
      hasShadowRoot: Boolean(shadowHost.shadowRoot),
      codeBg: codeStyle.backgroundColor,
      codeFontSize: codeStyle.fontSize,
      primaryBg: primaryStyle.backgroundColor,
      primaryFontSize: primaryStyle.fontSize,
    };
  }, SHADOW_HOST);

  expect(styles).not.toBeNull();
  expect(styles?.hasShadowRoot).toBe(true);
  expect(styles?.codeBg).toBe("rgb(255, 0, 255)");
  expect(styles?.codeFontSize).toBe("42px");
  expect(styles?.primaryBg).not.toBe("rgb(255, 0, 255)");
  expect(styles?.primaryFontSize).toBe("12px");
});

test("2. single renamed local clone: primary button opens Zed immediately without popover", async ({
  page,
}) => {
  const env = getEnv();
  const clonePath = await env.createRenamedClone(
    "c3-nest",
    "git@github.com:tinwritescode/c3-ts.git",
  );
  await env.attachToPage(page);

  await page.goto("https://github.com/tinwritescode/c3-ts");
  await expect(page.locator(`${SHADOW_HOST} [data-ws-loaded="true"]`)).toBeVisible();

  await page.locator(PRIMARY_BTN).click();

  await expect.poll(() => env.osCalls.length).toBe(1);
  expect(env.osCalls[0]).toEqual({
    command: "zed",
    args: [clonePath],
  });
  await expect(page.locator(POPOVER)).toHaveCount(0);
});

test("3. multiple unpinned matches: opens popover with branch badges, pins worktree, and launches Zed & Git Tree Compare", async ({
  page,
}) => {
  const env = getEnv();
  const mainClonePath = await env.createRenamedClone(
    "c3-nest",
    "git@github.com:tinwritescode/c3-ts.git",
    "main",
  );
  const worktreePath = await env.addWorktree(
    mainClonePath,
    "c3-nest.feat-web-redesign",
    "feat/web-redesign",
  );

  await env.attachToPage(page);
  await page.goto("https://github.com/tinwritescode/c3-ts");
  await expect(page.locator(`${SHADOW_HOST} [data-ws-loaded="true"]`)).toBeVisible();

  // Primary click with 2 unpinned matches opens popover instead of launching Zed
  await page.locator(PRIMARY_BTN).click();
  await expect(page.locator(POPOVER)).toBeVisible();
  expect(env.osCalls).toHaveLength(0);

  // Verify both local matches and their branch + worktree badges render cleanly
  const mainRow = page.locator(
    `${SHADOW_HOST} .ws-match-row[data-ws-match-path="${mainClonePath}"]`,
  );
  const wtRow = page.locator(`${SHADOW_HOST} .ws-match-row[data-ws-match-path="${worktreePath}"]`);

  await expect(mainRow).toContainText("c3-nest");
  await expect(mainRow.locator('[data-ws-badge="branch"]')).toHaveText("main");
  await expect(mainRow.locator('[data-ws-badge="kind"]')).toHaveText("main");

  await expect(wtRow).toContainText("c3-nest.feat-web-redesign");
  await expect(wtRow.locator('[data-ws-badge="branch"]')).toHaveText("feat/web-redesign");
  await expect(wtRow.locator('[data-ws-badge="kind"]')).toHaveText("worktree");

  // Clicking an individual match row opens that specific local path in Zed
  await mainRow.locator('[data-ws-action="open-match"]').click();
  await expect.poll(() => env.osCalls.length).toBe(1);
  expect(env.osCalls[0]).toEqual({
    command: "zed",
    args: [mainClonePath],
  });
  env.clearOsCalls();

  // Reopen popover via chevron and pin the worktree as default
  await page.locator(CHEVRON_BTN).click();
  await expect(page.locator(POPOVER)).toBeVisible();
  const wtPinBtn = wtRow.locator('[data-ws-action="pin-match"]');
  await wtPinBtn.click();
  await expect(wtPinBtn).toHaveAttribute("data-ws-pinned", "true");
  await expect(wtPinBtn).toHaveText("Pinned");

  // Verify persistence in Local Config
  const savedLocal = JSON.parse(await readFile(env.localConfigPath, "utf8")) as {
    pinnedDefaults: Record<string, string>;
  };
  expect(savedLocal.pinnedDefaults["tinwritescode/c3-ts"]).toBe(worktreePath);

  // Close popover via Escape, then click primary button -> immediately opens pinned worktree in Zed
  await page.keyboard.press("Escape");
  await expect(page.locator(POPOVER)).toHaveCount(0);

  await page.locator(PRIMARY_BTN).click();
  await expect.poll(() => env.osCalls.length).toBe(1);
  expect(env.osCalls[0]).toEqual({
    command: "zed",
    args: [worktreePath],
  });

  // Open popover via chevron and click "Open in Git Tree Compare"
  env.clearOsCalls();
  await page.locator(CHEVRON_BTN).click();
  await expect(page.locator(POPOVER)).toBeVisible();
  await page
    .locator(`${SHADOW_HOST} [data-ws-action="open-app"][data-ws-app-id="git-tree-compare"]`)
    .click();

  await expect.poll(() => env.osCalls.length).toBe(1);
  expect(env.osCalls[0]).toEqual({
    command: "open",
    args: ["-n", "-a", "git-tree-compare", "--args", worktreePath],
  });
});

test("4. 0 matches: links existing folder via Finder picker and clones from real bare Git repo with live SSE progress", async ({
  page,
}) => {
  const env = getEnv();
  const manualFolder = await env.createExternalFolder("manual-uncloned-folder");
  const bareRepo = await env.createBareRepo("clone-target");
  env.setPickFolderResponse(manualFolder);
  env.setCloneSource("tinwritescode/clone-target", bareRepo);

  await env.attachToPage(page);

  // Part A: Link existing folder on a 0-match repo
  await page.goto("https://github.com/tinwritescode/uncloned-repo");
  await expect(page.locator(`${SHADOW_HOST} [data-ws-loaded="true"]`)).toBeVisible();

  await page.locator(PRIMARY_BTN).click();
  await expect(page.locator(POPOVER)).toBeVisible();
  await expect(page.locator(POPOVER)).toContainText("No local clones found");

  await page.locator(`${SHADOW_HOST} [data-ws-action="pick-folder"]`).click();

  const linkedRow = page.locator(
    `${SHADOW_HOST} .ws-match-row[data-ws-match-path="${manualFolder}"]`,
  );
  await expect(linkedRow).toBeVisible();
  await expect(linkedRow).toContainText("manual-uncloned-folder");
  expect(env.osCalls.some((call) => call.command === "osascript")).toBe(true);

  // Part B: Clone to Mac on a fresh 0-match repo with live SSE progress + auto-open in Zed
  env.clearOsCalls();
  await page.goto("https://github.com/tinwritescode/clone-target");
  await expect(page.locator(`${SHADOW_HOST} [data-ws-loaded="true"]`)).toBeVisible();

  await page.locator(PRIMARY_BTN).click();
  await expect(page.locator(POPOVER)).toBeVisible();

  await page.locator(`${SHADOW_HOST} [data-ws-action="clone-repo"]`).click();

  const progressBox = page.locator(`${SHADOW_HOST} [data-ws-role="clone-progress"]`);
  await expect(progressBox).toBeVisible();
  await expect(progressBox).toHaveAttribute("data-ws-clone-stage", "done");
  await expect(progressBox.locator("[data-ws-clone-percent]")).toHaveText("100%");

  // Verify live Daemon SSE clone.progress events were streamed during clone
  const cloneProgressStages = env.sseEvents
    .filter((ev) => ev.type === "clone.progress")
    .map((ev) => ev.stage);
  expect(cloneProgressStages).toContain("starting");
  expect(cloneProgressStages).toContain("cloning");
  expect(cloneProgressStages).toContain("done");

  // Verify Daemon auto-opened the newly cloned directory in Zed and popover lists it
  const expectedClonedPath = await page
    .locator(`${SHADOW_HOST} .ws-match-row`)
    .first()
    .getAttribute("data-ws-match-path");
  expect(expectedClonedPath).toBeTruthy();
  expect(path.basename(expectedClonedPath ?? "")).toBe("clone-target");

  await expect.poll(() => env.osCalls.some((c) => c.command === "zed")).toBe(true);
  const zedCall = env.osCalls.find((c) => c.command === "zed");
  expect(zedCall?.args).toEqual([expectedClonedPath]);
});

test("5. Pull Request page: Open in Zed auto-prefers PR head-branch worktree and Open in Git Tree Compare launches PR deep link", async ({
  page,
}) => {
  const env = getEnv();
  const mainClonePath = await env.createRenamedClone(
    "c3-nest",
    "git@github.com:tinwritescode/c3-ts.git",
    "main",
  );
  const prWorktreePath = await env.addWorktree(
    mainClonePath,
    "c3-nest.feat-web-redesign",
    "feat/web-redesign",
  );

  // Pin the main clone as repo default first to prove PR head-branch auto-preference takes precedence
  const localCfg = JSON.parse(await readFile(env.localConfigPath, "utf8")) as Record<
    string,
    unknown
  >;
  localCfg.pinnedDefaults = { "tinwritescode/c3-ts": mainClonePath };
  await writeFile(env.localConfigPath, `${JSON.stringify(localCfg, null, 2)}\n`, "utf8");

  await env.attachToPage(page);
  await page.goto("https://github.com/tinwritescode/c3-ts/pull/42");
  await expect(page.locator(`${SHADOW_HOST} [data-ws-loaded="true"]`)).toBeVisible();

  // Verify PR head branch was detected and PR diff button is mounted
  await expect(page.locator(`${SHADOW_HOST} [data-ws-page-kind="pr"]`)).toHaveAttribute(
    "data-ws-head-branch",
    "feat/web-redesign",
  );
  await expect(page.locator(PR_DIFF_BTN)).toBeVisible();

  // Open popover briefly to confirm PR branch badge highlights the matching worktree
  await page.locator(CHEVRON_BTN).click();
  await expect(
    page.locator(
      `${SHADOW_HOST} .ws-match-row[data-ws-match-path="${prWorktreePath}"] [data-ws-badge="pr-branch"]`,
    ),
  ).toHaveText("PR branch");
  await page.keyboard.press("Escape");

  // Click primary "Open in Zed" -> auto-selects feat/web-redesign worktree
  await page.locator(PRIMARY_BTN).click();
  await expect.poll(() => env.osCalls.length).toBe(1);
  expect(env.osCalls[0]).toEqual({
    command: "zed",
    args: [prWorktreePath],
  });

  // Click "Open in Git Tree Compare" -> opens git-tree-compare://open?repo=tinwritescode/c3-ts&pr=42
  env.clearOsCalls();
  await page.locator(PR_DIFF_BTN).click();
  await expect.poll(() => env.osCalls.length).toBe(1);
  expect(env.osCalls[0]).toEqual({
    command: process.platform === "linux" ? "xdg-open" : "open",
    args: ["git-tree-compare://open?repo=tinwritescode/c3-ts&pr=42"],
  });
});

test("6. GitHub Turbo SPA navigation swaps controls cleanly with zero duplicate mounts or leaked listeners", async ({
  page,
}) => {
  const env = getEnv();
  const mainClonePath = await env.createRenamedClone(
    "c3-nest",
    "git@github.com:tinwritescode/c3-ts.git",
    "main",
  );
  await env.attachToPage(page);

  // Start on Repo page
  await page.goto("https://github.com/tinwritescode/c3-ts");
  await expect(page.locator(SHADOW_HOST)).toHaveCount(1);
  await expect(page.locator(`${SHADOW_HOST} [data-ws-page-kind="repo"]`)).toBeVisible();
  await expect(page.locator(PR_DIFF_BTN)).toHaveCount(0);

  // Turbo -> PR page
  await env.turboNavigate(page, "/tinwritescode/c3-ts/pull/42");
  await expect(page.locator(SHADOW_HOST)).toHaveCount(1);
  await expect(page.locator(`${SHADOW_HOST} [data-ws-page-kind="pr"]`)).toBeVisible();
  await expect(page.locator(PR_DIFF_BTN)).toBeVisible();

  // Turbo -> Repo page
  await env.turboNavigate(page, "/tinwritescode/c3-ts");
  await expect(page.locator(SHADOW_HOST)).toHaveCount(1);
  await expect(page.locator(`${SHADOW_HOST} [data-ws-page-kind="repo"]`)).toBeVisible();
  await expect(page.locator(PR_DIFF_BTN)).toHaveCount(0);

  // Turbo -> Non-repo GitHub page (/notifications)
  await env.turboNavigate(page, "/notifications");
  await expect(page.locator(SHADOW_HOST)).toHaveCount(0);

  // Turbo -> Repo page again
  await env.turboNavigate(page, "/tinwritescode/c3-ts");
  await expect(page.locator(SHADOW_HOST)).toHaveCount(1);
  await expect(page.locator(`${SHADOW_HOST} [data-ws-loaded="true"]`)).toBeVisible();

  // Single click must trigger EXACTLY ONE Zed launch (no duplicate listeners)
  env.clearOsCalls();
  await page.locator(PRIMARY_BTN).click();
  await expect.poll(() => env.osCalls.length).toBe(1);
  // Give a brief settle window to ensure no duplicate second call fires
  await page.waitForTimeout(150);
  expect(env.osCalls).toEqual([
    {
      command: "zed",
      args: [mainClonePath],
    },
  ]);
});

test("7. config-driven extra app added to Workspace config.json appears automatically without editing github-launcher", async ({
  page,
}) => {
  const env = getEnv();
  const clonePath = await env.createRenamedClone(
    "c3-nest",
    "git@github.com:tinwritescode/c3-ts.git",
  );

  // Add Cursor to Workspace config.json without modifying github-launcher at all
  await env.addWorkspaceApp({
    id: "cursor",
    name: "Cursor",
    kind: "editor",
    repoTarget: {
      command: "cursor",
      args: ["{path}"],
    },
  });

  await env.attachToPage(page);
  await page.goto("https://github.com/tinwritescode/c3-ts");
  await expect(page.locator(`${SHADOW_HOST} [data-ws-loaded="true"]`)).toBeVisible();

  await page.locator(CHEVRON_BTN).click();
  const cursorBtn = page.locator(
    `${SHADOW_HOST} [data-ws-action="open-app"][data-ws-app-id="cursor"]`,
  );
  await expect(cursorBtn).toBeVisible();
  await expect(cursorBtn).toContainText("Open in Cursor");

  await cursorBtn.click();
  await expect.poll(() => env.osCalls.length).toBe(1);
  expect(env.osCalls[0]).toEqual({
    command: "cursor",
    args: [clonePath],
  });

  // Also verify extra app surfaces cleanly on Pull Request pages
  env.clearOsCalls();
  await env.turboNavigate(page, "/tinwritescode/c3-ts/pull/42");
  await expect(page.locator(`${SHADOW_HOST} [data-ws-page-kind="pr"]`)).toBeVisible();
  await expect(page.locator(`${SHADOW_HOST} [data-ws-loaded="true"]`)).toBeVisible();

  await page.locator(CHEVRON_BTN).click();
  const prCursorBtn = page.locator(
    `${SHADOW_HOST} [data-ws-action="open-app"][data-ws-app-id="cursor"]`,
  );
  await expect(prCursorBtn).toBeVisible();
  await prCursorBtn.click();
  await expect.poll(() => env.osCalls.length).toBe(1);
  expect(env.osCalls[0]).toEqual({
    command: "cursor",
    args: [clonePath],
  });
});

test("8. PR Open in Git Tree Compare succeeds with stale manual link and SPA navigation works without turbo:* events", async ({
  page,
}) => {
  const env = getEnv();

  // Configure a stale (deleted) manual link for this repo in Local Config
  const localCfg = JSON.parse(await readFile(env.localConfigPath, "utf8")) as Record<
    string,
    unknown
  >;
  localCfg.manualLinks = { "tinwritescode/c3-ts": ["/nonexistent/deleted-manual-folder"] };
  localCfg.pinnedDefaults = { "tinwritescode/c3-ts": "/nonexistent/deleted-manual-folder" };
  await writeFile(env.localConfigPath, `${JSON.stringify(localCfg, null, 2)}\n`, "utf8");

  await env.attachToPage(page);
  await page.goto("https://github.com/tinwritescode/c3-ts/pull/42");
  await expect(page.locator(`${SHADOW_HOST} [data-ws-loaded="true"]`)).toBeVisible();

  // Clicking "Open in Git Tree Compare" on PR page must succeed even with a stale manual link
  await page.locator(PR_DIFF_BTN).click();
  await expect.poll(() => env.osCalls.length).toBe(1);
  expect(env.osCalls[0]).toEqual({
    command: process.platform === "linux" ? "xdg-open" : "open",
    args: ["git-tree-compare://open?repo=tinwritescode/c3-ts&pr=42"],
  });

  // Simulate MAIN-world SPA navigation (history.pushState + DOM swap WITHOUT turbo:* events)
  await page.evaluate(() => {
    const nativePushState = History.prototype.pushState;
    nativePushState.call(window.history, {}, "", "/tinwritescode/c3-ts");
    const main = document.querySelector("main");
    if (main) {
      main.innerHTML = `<div class="file-navigation"><button data-testid="code-button">Code</button></div>`;
    }
  });
  await expect(page.locator(`${SHADOW_HOST} [data-ws-page-kind="repo"]`)).toBeVisible();
  await expect(page.locator(PR_DIFF_BTN)).toHaveCount(0);

  // Navigate back to PR without turbo:* events
  await page.evaluate(() => {
    const nativePushState = History.prototype.pushState;
    nativePushState.call(window.history, {}, "", "/tinwritescode/c3-ts/pull/42");
    const main = document.querySelector("main");
    if (main) {
      main.innerHTML = `<div id="partial-discussion-header"><div class="gh-header-actions"></div><span class="commit-ref head-ref">feat/web-redesign</span></div>`;
    }
  });
  await expect(page.locator(`${SHADOW_HOST} [data-ws-page-kind="pr"]`)).toBeVisible();
  await expect(page.locator(PR_DIFF_BTN)).toBeVisible();
});
