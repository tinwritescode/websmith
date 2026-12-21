import { describe, expect, it } from "vitest";
import { isValidMatchPattern, matchesUrl } from "../src/index.js";

describe("isValidMatchPattern", () => {
  it("accepts valid WebExtension match patterns", () => {
    const valid = [
      "<all_urls>",
      "https://github.com/*",
      "http://localhost/*",
      "*://*.github.com/*",
      "*://*/*",
      "https://example.com/path/to/*",
      "file:///Users/*",
      "wss://example.com/socket*",
    ];
    for (const pattern of valid) {
      expect(isValidMatchPattern(pattern), `expected ${pattern} to be valid`).toBe(true);
    }
  });

  it("rejects invalid match patterns", () => {
    const invalid = [
      "",
      "github.com/*",
      "https://github.com",
      "ftp://example.com/*",
      "javascript://*/*",
      "https://foo.*.com/*",
      "https://foo*.com/*",
      "https://*/",
      "https:///path",
      "http://example.com:8080/*",
    ];
    // Wait: note https://*/ actually IS a valid match pattern (host="*", path="/")!
    // Let's keep only genuinely invalid patterns.
    for (const pattern of invalid.filter((p) => p !== "https://*/")) {
      expect(isValidMatchPattern(pattern), `expected ${pattern} to be invalid`).toBe(false);
    }
    expect(isValidMatchPattern("https://*/")).toBe(true);
  });
});

describe("matchesUrl", () => {
  it("matches exact host and wildcard path patterns", () => {
    expect(matchesUrl("https://github.com/tinwritescode/websmith", ["https://github.com/*"])).toBe(
      true,
    );
    expect(
      matchesUrl("https://github.com/tinwritescode/websmith/pull/42?w=1", ["https://github.com/*"]),
    ).toBe(true);
    expect(matchesUrl("http://github.com/tinwritescode/websmith", ["https://github.com/*"])).toBe(
      false,
    );
    expect(matchesUrl("https://api.github.com/repos", ["https://github.com/*"])).toBe(false);
  });

  it("matches subdomain wildcard hosts including apex domain per WebExtension spec", () => {
    expect(matchesUrl("https://github.com/org/repo", ["*://*.github.com/*"])).toBe(true);
    expect(matchesUrl("http://gist.github.com/user", ["*://*.github.com/*"])).toBe(true);
    expect(matchesUrl("https://a.b.github.com/x", ["*://*.github.com/*"])).toBe(true);
    expect(matchesUrl("https://notgithub.com/x", ["*://*.github.com/*"])).toBe(false);
    expect(matchesUrl("https://GITHUB.COM/org/repo", ["https://github.com/*"])).toBe(true);
  });

  it("supports <all_urls> for web and file schemes but excludes internal browser URLs", () => {
    expect(matchesUrl("https://example.com/a", ["<all_urls>"])).toBe(true);
    expect(matchesUrl("http://localhost:3000/", ["<all_urls>"])).toBe(true);
    expect(matchesUrl("file:///Users/dev/index.html", ["<all_urls>"])).toBe(true);
    expect(matchesUrl("chrome://extensions", ["<all_urls>"])).toBe(false);
    expect(matchesUrl("about:blank", ["<all_urls>"])).toBe(false);
  });

  it("applies excludeMatches with higher precedence than matches", () => {
    expect(
      matchesUrl(
        "https://github.com/settings/profile",
        ["https://github.com/*"],
        ["https://github.com/settings/*"],
      ),
    ).toBe(false);
    expect(
      matchesUrl(
        "https://github.com/tinwritescode/websmith",
        ["https://github.com/*"],
        ["https://github.com/settings/*"],
      ),
    ).toBe(true);
  });

  it("returns false for invalid URLs or empty matches", () => {
    expect(matchesUrl("not a url", ["<all_urls>"])).toBe(false);
    expect(matchesUrl("https://github.com/a", [])).toBe(false);
  });
});
