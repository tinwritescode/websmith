export type MountShadowPosition = "append" | "prepend" | "before" | "after";

export interface MountShadowOptions {
  readonly id: string;
  readonly target?: Element | null;
  readonly position?: MountShadowPosition;
  readonly styles?: string;
  readonly mode?: "open" | "closed";
}

export interface MountedShadow {
  readonly host: HTMLElement;
  readonly shadow: ShadowRoot;
  readonly root: HTMLDivElement;
  unmount(): void;
}

const SHADOW_ID_ATTR = "data-websmith-shadow-id";
const SHADOW_STYLE_ATTR = "data-websmith-shadow-style";
const SHADOW_ROOT_ATTR = "data-websmith-shadow-root";

interface InternalShadowState {
  readonly shadow: ShadowRoot;
  readonly root: HTMLDivElement;
  styleEl: HTMLStyleElement | null;
}

const shadowStateMap = new WeakMap<Element, InternalShadowState>();

function findExistingHost(doc: Document, id: string): HTMLElement | null {
  const candidates = doc.querySelectorAll(`[${SHADOW_ID_ATTR}]`);
  for (const el of Array.from(candidates)) {
    if (el.getAttribute(SHADOW_ID_ATTR) === id) {
      return el as HTMLElement;
    }
  }
  return null;
}

function attachHostToTarget(
  host: HTMLElement,
  target: Element,
  position: MountShadowPosition,
): void {
  switch (position) {
    case "prepend":
      target.prepend(host);
      break;
    case "before":
      target.before(host);
      break;
    case "after":
      target.after(host);
      break;
    case "append":
      target.append(host);
      break;
  }
}

function syncShadowStyles(
  doc: Document,
  shadow: ShadowRoot,
  state: InternalShadowState,
  styles?: string,
): void {
  if (styles === undefined) {
    return;
  }
  if (!state.styleEl) {
    const existingStyle = shadow.querySelector(
      `style[${SHADOW_STYLE_ATTR}="true"]`,
    ) as HTMLStyleElement | null;
    if (existingStyle) {
      state.styleEl = existingStyle;
    } else {
      const styleEl = doc.createElement("style");
      styleEl.setAttribute(SHADOW_STYLE_ATTR, "true");
      shadow.prepend(styleEl);
      state.styleEl = styleEl;
    }
  }
  state.styleEl.textContent = styles;
}

export function mountShadow(options: MountShadowOptions): MountedShadow {
  const target =
    options.target ?? globalThis.document?.body ?? globalThis.document?.documentElement;
  if (!target) {
    throw new Error(`mountShadow("${options.id}") requires a target Element or global document`);
  }

  const doc = target.ownerDocument ?? globalThis.document;
  if (!doc) {
    throw new Error(`mountShadow("${options.id}") could not resolve an ownerDocument`);
  }

  const position: MountShadowPosition = options.position ?? "append";
  const existingHost = findExistingHost(doc, options.id);

  if (existingHost) {
    attachHostToTarget(existingHost, target, position);
    let state = shadowStateMap.get(existingHost);
    if (!state) {
      const shadow = existingHost.shadowRoot;
      if (!shadow) {
        throw new Error(
          `Existing shadow host "${options.id}" has a closed shadowRoot created outside mountShadow`,
        );
      }
      let root = shadow.querySelector(`[${SHADOW_ROOT_ATTR}="true"]`) as HTMLDivElement | null;
      if (!root) {
        root = doc.createElement("div");
        root.setAttribute(SHADOW_ROOT_ATTR, "true");
        shadow.appendChild(root);
      }
      const styleEl = shadow.querySelector(
        `style[${SHADOW_STYLE_ATTR}="true"]`,
      ) as HTMLStyleElement | null;
      state = { shadow, root, styleEl };
      shadowStateMap.set(existingHost, state);
    }

    syncShadowStyles(doc, state.shadow, state, options.styles);
    return {
      host: existingHost,
      shadow: state.shadow,
      root: state.root,
      unmount() {
        existingHost.remove();
      },
    };
  }

  const host = doc.createElement("div");
  host.setAttribute(SHADOW_ID_ATTR, options.id);
  attachHostToTarget(host, target, position);

  const shadow = host.attachShadow({ mode: options.mode ?? "open" });
  const root = doc.createElement("div");
  root.setAttribute(SHADOW_ROOT_ATTR, "true");
  shadow.appendChild(root);

  const state: InternalShadowState = {
    shadow,
    root,
    styleEl: null,
  };
  shadowStateMap.set(host, state);
  syncShadowStyles(doc, shadow, state, options.styles);

  return {
    host,
    shadow,
    root,
    unmount() {
      host.remove();
    },
  };
}
