import { z } from "zod";

export const REPO_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

const GITHUB_HOST = "github.com";
const SCP_GITHUB_PATTERN = /^(?:[^@\s/]+@)?github\.com:([^\s]+)$/i;

export function isValidRepoSlug(value: string): boolean {
  if (!REPO_SLUG_PATTERN.test(value)) {
    return false;
  }
  const [owner, repo] = value.split("/");
  if (!owner || !repo) {
    return false;
  }
  if (owner.includes("..") || repo.includes("..")) {
    return false;
  }
  return true;
}

export const RepoSlugSchema = z.string().refine(isValidRepoSlug, {
  message: 'Repository slug must be in "owner/repo" format without path traversal segments',
});

export function normalizeRepoSlug(value: string): string {
  const trimmed = value.trim();
  if (!isValidRepoSlug(trimmed)) {
    throw new Error(`Invalid repository slug: "${value}"`);
  }
  return trimmed.toLowerCase();
}

function parseGitHubRepoPath(rawPath: string): string | null {
  const cleaned = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = cleaned.split("/");
  if (segments.length !== 2) {
    return null;
  }
  const [owner, rawRepo] = segments;
  if (!owner || !rawRepo) {
    return null;
  }
  const repo = rawRepo.replace(/\.git$/i, "");
  const slug = `${owner}/${repo}`;
  return isValidRepoSlug(slug) ? slug.toLowerCase() : null;
}

/**
 * Normalize GitHub remote URLs (SSH, ssh://, HTTPS, HTTP, git://) to canonical
 * lowercase `owner/repo`. Returns `null` for non-GitHub or malformed URLs.
 */
export function normalizeGitHubRemoteUrl(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // SCP-style SSH: git@github.com:Owner/Repo.git
  const scpMatch = SCP_GITHUB_PATTERN.exec(trimmed);
  if (scpMatch?.[1]) {
    return parseGitHubRepoPath(scpMatch[1]);
  }

  // Standard URLs: https://, http://, ssh://, git://
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "https:" && protocol !== "http:" && protocol !== "ssh:" && protocol !== "git:") {
    return null;
  }

  if (parsed.hostname.toLowerCase() !== GITHUB_HOST) {
    return null;
  }

  return parseGitHubRepoPath(parsed.pathname);
}
