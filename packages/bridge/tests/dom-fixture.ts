export class FakeShadowRoot {
  readonly mode: "open" | "closed";
  readonly host: FakeElement;
  readonly children: FakeElement[] = [];

  constructor(host: FakeElement, mode: "open" | "closed") {
    this.host = host;
    this.mode = mode;
  }

  appendChild(node: FakeElement): FakeElement {
    node.remove();
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  prepend(node: FakeElement): void {
    node.remove();
    node.parentNode = this;
    this.children.unshift(node);
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matches: FakeElement[] = [];
    const visit = (nodes: FakeElement[]): void => {
      for (const node of nodes) {
        if (matchesSimpleSelector(node, selector)) {
          matches.push(node);
        }
        visit(node.children);
      }
    };
    visit(this.children);
    return matches;
  }
}

export class FakeElement {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentNode: FakeElement | FakeShadowRoot | null = null;
  textContent = "";
  private _shadowRoot: FakeShadowRoot | null = null;

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  get shadowRoot(): FakeShadowRoot | null {
    return this._shadowRoot?.mode === "open" ? this._shadowRoot : null;
  }

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }

  get isConnected(): boolean {
    let cur: FakeElement | FakeShadowRoot | null = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement) {
        return true;
      }
      if (cur instanceof FakeShadowRoot) {
        cur = cur.host;
      } else {
        cur = cur.parentNode;
      }
    }
    return false;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  attachShadow(init: { mode: "open" | "closed" }): FakeShadowRoot {
    if (this._shadowRoot) {
      throw new Error("Shadow root already attached");
    }
    this._shadowRoot = new FakeShadowRoot(this, init.mode);
    return this._shadowRoot;
  }

  appendChild(node: FakeElement): FakeElement {
    node.remove();
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      this.appendChild(node);
    }
  }

  prepend(...nodes: FakeElement[]): void {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const node = nodes[i];
      if (!node) continue;
      node.remove();
      node.parentNode = this;
      this.children.unshift(node);
    }
  }

  before(...nodes: FakeElement[]): void {
    if (!(this.parentNode instanceof FakeElement)) {
      return;
    }
    const parent = this.parentNode;
    for (const node of nodes) {
      node.remove();
      const idx = parent.children.indexOf(this);
      node.parentNode = parent;
      parent.children.splice(idx, 0, node);
    }
  }

  after(...nodes: FakeElement[]): void {
    if (!(this.parentNode instanceof FakeElement)) {
      return;
    }
    const parent = this.parentNode;
    let insertIdx = parent.children.indexOf(this) + 1;
    for (const node of nodes) {
      const wasBefore = node.parentNode === parent && parent.children.indexOf(node) < insertIdx;
      node.remove();
      if (wasBefore) {
        insertIdx -= 1;
      }
      node.parentNode = parent;
      parent.children.splice(insertIdx, 0, node);
      insertIdx += 1;
    }
  }

  remove(): void {
    if (!this.parentNode) {
      return;
    }
    const siblings = this.parentNode.children;
    const idx = siblings.indexOf(this);
    if (idx !== -1) {
      siblings.splice(idx, 1);
    }
    this.parentNode = null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matches: FakeElement[] = [];
    const visit = (nodes: FakeElement[]): void => {
      for (const node of nodes) {
        if (matchesSimpleSelector(node, selector)) {
          matches.push(node);
        }
        // Intentionally does NOT pierce shadowRoot (real DOM isolation!)
        visit(node.children);
      }
    };
    visit(this.children);
    return matches;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  const attrOnly = /^\[([^=\]]+)\]$/.exec(selector);
  if (attrOnly?.[1]) {
    return el.attributes.has(attrOnly[1]);
  }
  const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(selector);
  if (attrEq?.[1] && attrEq[2] !== undefined) {
    return el.attributes.get(attrEq[1]) === attrEq[2];
  }
  const tagAndAttr = /^([a-zA-Z0-9-]+)\[([^=\]]+)="([^"]*)"\]$/.exec(selector);
  if (tagAndAttr?.[1] && tagAndAttr[2] && tagAndAttr[3] !== undefined) {
    return (
      el.tagName === tagAndAttr[1].toUpperCase() &&
      el.attributes.get(tagAndAttr[2]) === tagAndAttr[3]
    );
  }
  return el.tagName === selector.toUpperCase();
}

export class TrackedEventTarget extends EventTarget {
  readonly listenerCounts = new Map<string, number>();

  override addEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void {
    if (callback) {
      this.listenerCounts.set(type, (this.listenerCounts.get(type) ?? 0) + 1);
    }
    super.addEventListener(type, callback, options);
  }

  override removeEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ): void {
    if (callback) {
      const next = (this.listenerCounts.get(type) ?? 0) - 1;
      if (next <= 0) {
        this.listenerCounts.delete(type);
      } else {
        this.listenerCounts.set(type, next);
      }
    }
    super.removeEventListener(type, callback, options);
  }

  totalListenerCount(): number {
    let total = 0;
    for (const count of this.listenerCounts.values()) {
      total += count;
    }
    return total;
  }
}

export class FakeDocument extends TrackedEventTarget {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  private readonly hostWindow?: FakeWindow;

  constructor(hostWindow?: FakeWindow) {
    super();
    this.hostWindow = hostWindow;
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.documentElement.querySelectorAll(selector);
  }

  querySelector(selector: string): FakeElement | null {
    return this.documentElement.querySelector(selector);
  }

  override dispatchEvent(event: Event): boolean {
    const res = super.dispatchEvent(event);
    if (event.bubbles && this.hostWindow) {
      this.hostWindow.dispatchEvent(new Event(event.type));
    }
    return res;
  }
}

export class FakeWindow extends TrackedEventTarget {
  readonly location: { href: string };
  readonly document: FakeDocument;
  readonly history: {
    pushState(data: unknown, unused: string, url?: string | URL | null): void;
    replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  };

  constructor(initialUrl: string) {
    super();
    this.location = { href: initialUrl };
    this.document = new FakeDocument(this);
    const updateUrl = (url?: string | URL | null): void => {
      if (url === undefined || url === null) {
        return;
      }
      this.location.href = new URL(String(url), this.location.href).href;
    };
    this.history = {
      pushState: (_data, _unused, url) => {
        updateUrl(url);
      },
      replaceState: (_data, _unused, url) => {
        updateUrl(url);
      },
    };
  }
}
