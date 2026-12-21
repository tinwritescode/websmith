export interface NavigationApiLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface NavigationMutationObserverLike {
  observe(target: unknown, options?: { childList?: boolean; subtree?: boolean }): void;
  disconnect(): void;
}

export type NavigationMutationObserverConstructor = new (
  callback: () => void,
) => NavigationMutationObserverLike;

export interface NavigationWindowLike {
  readonly location: { readonly href: string };
  readonly history?: {
    pushState(data: unknown, unused: string, url?: string | URL | null): void;
    replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  };
  readonly navigation?: NavigationApiLike;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface NavigationDocumentLike {
  readonly documentElement?: unknown;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface OnNavigateOptions {
  readonly window?: NavigationWindowLike;
  readonly document?: NavigationDocumentLike;
  readonly MutationObserver?: NavigationMutationObserverConstructor;
  readonly emitInitial?: boolean;
}

interface NavigateSubscriber {
  lastHref: string;
  readonly callback: (url: URL) => void;
}

interface NavigationHub {
  readonly subscribers: Set<NavigateSubscriber>;
  readonly teardown: () => void;
}

const WINDOW_EVENTS = ["popstate", "hashchange", "turbo:load", "turbo:render", "pjax:end"] as const;
const DOCUMENT_EVENTS = ["turbo:load", "turbo:render", "pjax:end"] as const;

const hubsByWindow = new WeakMap<NavigationWindowLike, NavigationHub>();

function safeParseUrl(href: string): URL | null {
  try {
    return new URL(href);
  } catch {
    return null;
  }
}

function getOrCreateHub(
  win: NavigationWindowLike,
  doc: NavigationDocumentLike | undefined,
  MutationObserverCtor: NavigationMutationObserverConstructor | undefined,
): NavigationHub {
  const existing = hubsByWindow.get(win);
  if (existing) {
    return existing;
  }

  const subscribers = new Set<NavigateSubscriber>();

  const notifyAll = (): void => {
    const currentHref = win.location?.href;
    if (typeof currentHref !== "string" || currentHref.length === 0) {
      return;
    }
    const parsedUrl = safeParseUrl(currentHref);
    if (!parsedUrl) {
      return;
    }
    for (const sub of [...subscribers]) {
      if (sub.lastHref !== currentHref) {
        sub.lastHref = currentHref;
        sub.callback(new URL(parsedUrl.href));
      }
    }
  };

  const history = win.history;
  const origPushState = history?.pushState;
  const origReplaceState = history?.replaceState;

  if (history && typeof origPushState === "function") {
    history.pushState = function patchedPushState(
      this: unknown,
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ): void {
      origPushState.call(this, data, unused, url);
      notifyAll();
    };
  }

  if (history && typeof origReplaceState === "function") {
    history.replaceState = function patchedReplaceState(
      this: unknown,
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ): void {
      origReplaceState.call(this, data, unused, url);
      notifyAll();
    };
  }

  for (const eventName of WINDOW_EVENTS) {
    win.addEventListener(eventName, notifyAll);
  }
  if (doc) {
    for (const eventName of DOCUMENT_EVENTS) {
      doc.addEventListener(eventName, notifyAll);
    }
  }

  const navigationApi = win.navigation;
  if (navigationApi && typeof navigationApi.addEventListener === "function") {
    navigationApi.addEventListener("navigatesuccess", notifyAll);
  }

  let observer: NavigationMutationObserverLike | null = null;
  if (MutationObserverCtor && doc?.documentElement) {
    try {
      observer = new MutationObserverCtor(() => {
        notifyAll();
      });
      observer.observe(doc.documentElement, { childList: true, subtree: true });
    } catch {
      observer = null;
    }
  }

  const hub: NavigationHub = {
    subscribers,
    teardown() {
      for (const eventName of WINDOW_EVENTS) {
        win.removeEventListener(eventName, notifyAll);
      }
      if (doc) {
        for (const eventName of DOCUMENT_EVENTS) {
          doc.removeEventListener(eventName, notifyAll);
        }
      }
      if (navigationApi && typeof navigationApi.removeEventListener === "function") {
        navigationApi.removeEventListener("navigatesuccess", notifyAll);
      }
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (history && origPushState) {
        history.pushState = origPushState;
      }
      if (history && origReplaceState) {
        history.replaceState = origReplaceState;
      }
      hubsByWindow.delete(win);
    },
  };

  hubsByWindow.set(win, hub);
  return hub;
}

export function onNavigate(
  callback: (url: URL) => void,
  options: OnNavigateOptions = {},
): () => void {
  const win = options.window ?? (globalThis as unknown as NavigationWindowLike);
  const doc =
    options.document ??
    (globalThis as unknown as { document?: NavigationDocumentLike }).document ??
    undefined;
  const MutationObserverCtor =
    options.MutationObserver ??
    (globalThis as unknown as { MutationObserver?: NavigationMutationObserverConstructor })
      .MutationObserver;

  if (!win || typeof win.addEventListener !== "function") {
    return () => {};
  }

  const hub = getOrCreateHub(win, doc, MutationObserverCtor);
  const initialHref = win.location?.href ?? "";
  const subscriber: NavigateSubscriber = {
    lastHref: initialHref,
    callback,
  };
  hub.subscribers.add(subscriber);

  if (options.emitInitial && initialHref.length > 0) {
    const parsed = safeParseUrl(initialHref);
    if (parsed) {
      callback(parsed);
    }
  }

  let active = true;
  return () => {
    if (!active) {
      return;
    }
    active = false;
    hub.subscribers.delete(subscriber);
    if (hub.subscribers.size === 0) {
      hub.teardown();
    }
  };
}
