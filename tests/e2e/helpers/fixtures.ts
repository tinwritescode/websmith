import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FixtureServer {
  readonly url: string;
  readonly port: number;
  renderMainFragment(pathname: string): string;
  stop(): Promise<void>;
}

const HOST_PAGE_STYLES = `
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    margin: 0;
    padding: 16px;
    background: #ffffff;
    color: #1f2328;
  }
  /* Intentionally aggressive host CSS to prove Shadow DOM style isolation */
  button {
    background-color: rgb(255, 0, 255) !important;
    font-size: 42px !important;
    border: 5px solid rgb(255, 0, 0) !important;
    color: rgb(255, 255, 0) !important;
  }
  .file-navigation, .gh-header-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 0;
  }
  .commit-ref {
    font-family: monospace;
    padding: 2px 6px;
    background: #ddf4ff;
    border-radius: 4px;
  }
`;

const PR_HEAD_BRANCHES: Record<string, string> = {
  "/tinwritescode/c3-ts/pull/42": "feat/web-redesign",
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderGitHubMainFragment(pathname: string): string {
  const cleanPath = pathname.split("?")[0] ?? "/";
  const segments = cleanPath.split("/").filter(Boolean);

  if (cleanPath === "/notifications" || segments.length < 2) {
    return `
      <div class="notifications-page" data-fixture-page="non-repo">
        <h1>Notifications</h1>
        <p>All caught up!</p>
      </div>
    `;
  }

  const owner = escapeHtml(segments[0] ?? "owner");
  const repo = escapeHtml(segments[1] ?? "repo");

  if (segments[2] === "pull" && segments[3] && /^\d+$/.test(segments[3])) {
    const prNumber = escapeHtml(segments[3]);
    const headBranch = escapeHtml(PR_HEAD_BRANCHES[cleanPath] ?? "feat/web-redesign");

    return `
      <div id="repository-container-header" data-fixture-page="pr">
        <div class="d-flex">
          <strong>${owner} / ${repo}</strong>
        </div>
      </div>
      <div id="partial-discussion-header" class="gh-header">
        <div class="gh-header-show">
          <h1 class="gh-header-title">
            Redesign web UI <span class="f1-light">#${prNumber}</span>
          </h1>
          <div class="gh-header-actions">
            <button type="button" class="gh-edit-btn">Edit</button>
          </div>
        </div>
        <div class="gh-header-meta">
          <span>${owner} wants to merge 3 commits into</span>
          <span class="commit-ref base-ref">main</span>
          <span>from</span>
          <span class="commit-ref head-ref" data-head-ref="${headBranch}">${owner}:${headBranch}</span>
        </div>
      </div>
    `;
  }

  return `
    <div id="repository-container-header" data-fixture-page="repo">
      <div class="d-flex">
        <h1>${owner} / ${repo}</h1>
        <ul class="pagehead-actions">
          <li><button type="button" class="gh-star-btn">Star</button></li>
        </ul>
      </div>
    </div>
    <div class="file-navigation">
      <button type="button" class="gh-branch-btn">main</button>
      <button type="button" data-testid="code-button" class="gh-code-btn">&lt;&gt; Code</button>
    </div>
    <section class="repo-files">
      <p>README.md</p>
    </section>
  `;
}

export function renderGitHubDocument(pathname: string): string {
  const fragment = renderGitHubMainFragment(pathname);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>GitHub Fixture - ${escapeHtml(pathname)}</title>
    <style>${HOST_PAGE_STYLES}</style>
  </head>
  <body>
    <header class="gh-global-header">GitHub</header>
    <main id="repo-content-turbo-frame">${fragment}</main>
  </body>
</html>`;
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.searchParams.get("fragment") === "1") {
      const fragment = renderGitHubMainFragment(reqUrl.pathname);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(fragment);
      return;
    }

    const html = renderGitHubDocument(reqUrl.pathname);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    renderMainFragment: renderGitHubMainFragment,
    async stop() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
