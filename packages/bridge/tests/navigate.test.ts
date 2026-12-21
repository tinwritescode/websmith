import { describe, expect, it } from "vitest";
import { onNavigate } from "../src/index.js";
import { FakeWindow } from "./dom-fixture.js";

describe("Bridge SDK — onNavigate", () => {
  it("tracks pushState, replaceState, popstate, hashchange, turbo:load, turbo:render, and pjax:end with URL deduplication and zero leaked listeners", () => {
    const win = new FakeWindow("https://github.com/tinwritescode/websmith");
    const originalPushState = win.history.pushState;
    const originalReplaceState = win.history.replaceState;

    const seenA: string[] = [];
    const seenB: string[] = [];

    const offA = onNavigate((url) => seenA.push(url.href), {
      window: win,
      document: win.document,
    });
    const offB = onNavigate((url) => seenB.push(url.href), {
      window: win,
      document: win.document,
    });

    // 1. pushState triggers once; duplicate turbo:load on same URL is deduplicated
    win.history.pushState({}, "", "/tinwritescode/websmith/pull/1");
    win.document.dispatchEvent(new Event("turbo:load", { bubbles: true }));
    win.document.dispatchEvent(new Event("turbo:render", { bubbles: true }));

    // 2. replaceState triggers once
    win.history.replaceState({}, "", "/tinwritescode/websmith/pull/1/files");

    // 3. hashchange triggers once
    win.location.href = "https://github.com/tinwritescode/websmith/pull/1/files#diff-1";
    win.dispatchEvent(new Event("hashchange"));

    // 4. popstate triggers once
    win.location.href = "https://github.com/tinwritescode/websmith/issues/4";
    win.dispatchEvent(new Event("popstate"));

    // 5. turbo:load without pushState triggers once (even when bubbling from document -> window)
    win.location.href = "https://github.com/tinwritescode/websmith/issues/5";
    win.document.dispatchEvent(new Event("turbo:load", { bubbles: true }));

    // 6. turbo:render without pushState triggers once
    win.location.href = "https://github.com/tinwritescode/websmith/issues/6";
    win.document.dispatchEvent(new Event("turbo:render", { bubbles: true }));

    // 7. pjax:end triggers once
    win.location.href = "https://github.com/tinwritescode/websmith/pulls";
    win.document.dispatchEvent(new Event("pjax:end", { bubbles: true }));

    const expected = [
      "https://github.com/tinwritescode/websmith/pull/1",
      "https://github.com/tinwritescode/websmith/pull/1/files",
      "https://github.com/tinwritescode/websmith/pull/1/files#diff-1",
      "https://github.com/tinwritescode/websmith/issues/4",
      "https://github.com/tinwritescode/websmith/issues/5",
      "https://github.com/tinwritescode/websmith/issues/6",
      "https://github.com/tinwritescode/websmith/pulls",
    ];
    expect(seenA).toEqual(expected);
    expect(seenB).toEqual(expected);

    // Unsubscribe first subscriber; second still receives updates
    offA();
    win.history.pushState({}, "", "/tinwritescode/websmith/settings");
    expect(seenA).toEqual(expected);
    expect(seenB).toEqual([...expected, "https://github.com/tinwritescode/websmith/settings"]);

    // Unsubscribe last subscriber: all listeners removed and history methods restored!
    offB();
    offB(); // idempotent teardown
    expect(win.totalListenerCount()).toBe(0);
    expect(win.document.totalListenerCount()).toBe(0);
    expect(win.history.pushState).toBe(originalPushState);
    expect(win.history.replaceState).toBe(originalReplaceState);
  });
});
