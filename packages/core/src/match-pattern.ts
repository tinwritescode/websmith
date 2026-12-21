const ALLOWED_SCHEMES = new Set(["*", "http", "https", "ws", "wss", "file"]);
const ALL_URLS_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:"]);

interface ParsedMatchPattern {
  readonly allUrls: boolean;
  readonly scheme?: string;
  readonly host?: string;
  readonly pathRegex?: RegExp;
}

function isValidHostLiteral(host: string): boolean {
  if (host.length === 0) {
    return false;
  }
  return !/[*:/\s]/.test(host);
}

function escapeRegexExceptStar(input: string): string {
  return input.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
}

function parseMatchPattern(pattern: string): ParsedMatchPattern | null {
  if (pattern === "<all_urls>") {
    return { allUrls: true };
  }

  const schemeSep = pattern.indexOf("://");
  if (schemeSep <= 0) {
    return null;
  }

  const scheme = pattern.slice(0, schemeSep);
  if (!ALLOWED_SCHEMES.has(scheme)) {
    return null;
  }

  const rest = pattern.slice(schemeSep + 3);
  const pathStart = rest.indexOf("/");
  if (pathStart === -1) {
    return null;
  }

  const host = rest.slice(0, pathStart);
  const pathPattern = rest.slice(pathStart);

  if (scheme === "file") {
    if (host !== "" && host !== "*" && !isValidHostLiteral(host)) {
      return null;
    }
  } else if (host === "*") {
    // Any host is allowed
  } else if (host.startsWith("*.")) {
    const suffix = host.slice(2);
    if (!isValidHostLiteral(suffix)) {
      return null;
    }
  } else if (!isValidHostLiteral(host)) {
    return null;
  }

  const pathRegex = new RegExp(`^${escapeRegexExceptStar(pathPattern)}$`);
  return {
    allUrls: false,
    scheme,
    host: host.toLowerCase(),
    pathRegex,
  };
}

export function isValidMatchPattern(pattern: string): boolean {
  return parseMatchPattern(pattern) !== null;
}

export function matchPattern(url: string, pattern: string): boolean {
  const parsedPattern = parseMatchPattern(pattern);
  if (!parsedPattern) {
    return false;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return false;
  }

  if (parsedPattern.allUrls) {
    return ALL_URLS_SCHEMES.has(parsedUrl.protocol);
  }

  const { scheme, host, pathRegex } = parsedPattern;
  if (scheme === "*") {
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return false;
    }
  } else if (parsedUrl.protocol !== `${scheme}:`) {
    return false;
  }

  const hostname = parsedUrl.hostname.toLowerCase();
  if (scheme === "file" && host === "") {
    if (hostname !== "") {
      return false;
    }
  } else if (host === "*") {
    // Matches any host
  } else if (host?.startsWith("*.")) {
    const suffix = host.slice(2);
    if (hostname !== suffix && !hostname.endsWith(`.${suffix}`)) {
      return false;
    }
  } else if (hostname !== host) {
    return false;
  }

  const targetPath = `${parsedUrl.pathname}${parsedUrl.search}`;
  return pathRegex?.test(targetPath) ?? false;
}

export function matchesUrl(
  url: string,
  matches: readonly string[],
  excludeMatches?: readonly string[],
): boolean {
  if (matches.length === 0) {
    return false;
  }

  if (excludeMatches?.some((pattern) => matchPattern(url, pattern))) {
    return false;
  }

  return matches.some((pattern) => matchPattern(url, pattern));
}
