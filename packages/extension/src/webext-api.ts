import type { ScriptRunAt } from "./schemas.js";

export interface WebExtEvent<TListener extends (...args: never[]) => unknown> {
  addListener(listener: TListener): void;
  removeListener(listener: TListener): void;
}

export interface WebExtTab {
  readonly id: number;
  readonly url?: string;
  readonly active?: boolean;
  readonly status?: string;
}

export interface WebExtTabChangeInfo {
  readonly status?: string;
  readonly url?: string;
}

export interface WebExtMessageSender {
  readonly id?: string;
  readonly tab?: WebExtTab;
  readonly url?: string;
  readonly frameId?: number;
}

export type WebExtMessageListener = (
  message: unknown,
  sender: WebExtMessageSender,
  sendResponse: (response?: unknown) => void,
) => boolean | Promise<unknown> | undefined;

export interface WebExtPort {
  readonly name: string;
  readonly sender?: WebExtMessageSender;
  postMessage(message: unknown): void;
  disconnect(): void;
  readonly onMessage: WebExtEvent<(message: unknown) => void>;
  readonly onDisconnect: WebExtEvent<() => void>;
}

export interface UserScriptWorldConfig {
  readonly csp?: string;
  readonly messaging?: boolean;
}

export interface RegisteredUserScript {
  readonly id: string;
  readonly matches: string[];
  readonly excludeMatches?: string[];
  readonly runAt?: ScriptRunAt;
  readonly world?: "USER_SCRIPT" | "MAIN";
  readonly js: Array<{ readonly code?: string; readonly file?: string }>;
}

export interface WebExtAlarm {
  readonly name: string;
}

export interface WebExtApi {
  readonly userScripts: {
    configureWorld?(properties: UserScriptWorldConfig): Promise<void>;
    getScripts(filter?: { readonly ids?: string[] }): Promise<RegisteredUserScript[]>;
    register(scripts: RegisteredUserScript[]): Promise<void>;
    update?(scripts: RegisteredUserScript[]): Promise<void>;
    unregister(filter?: { readonly ids?: string[] }): Promise<void>;
  };
  readonly runtime: {
    readonly onStartup: WebExtEvent<() => void>;
    readonly onInstalled: WebExtEvent<(details: { readonly reason: string }) => void>;
    readonly onMessage: WebExtEvent<WebExtMessageListener>;
    readonly onUserScriptMessage?: WebExtEvent<WebExtMessageListener>;
    readonly onUserScriptConnect?: WebExtEvent<(port: WebExtPort) => void>;
    sendMessage<TResponse = unknown>(message: unknown): Promise<TResponse>;
  };
  readonly storage: {
    readonly local: {
      get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  };
  readonly tabs: {
    query(queryInfo: {
      readonly active?: boolean;
      readonly currentWindow?: boolean;
      readonly url?: string | string[];
    }): Promise<WebExtTab[]>;
    reload(tabId: number): Promise<void>;
    sendMessage?<TResponse = unknown>(tabId: number, message: unknown): Promise<TResponse>;
    readonly onUpdated: WebExtEvent<
      (tabId: number, changeInfo: WebExtTabChangeInfo, tab: WebExtTab) => void
    >;
  };
  readonly alarms: {
    create(
      name: string,
      alarmInfo: { readonly delayInMinutes?: number; readonly periodInMinutes?: number },
    ): Promise<void> | void;
    clear?(name: string): Promise<boolean>;
    readonly onAlarm: WebExtEvent<(alarm: WebExtAlarm) => void>;
  };
}

interface RawBrowserNamespace {
  userScripts?: WebExtApi["userScripts"];
  runtime?: WebExtApi["runtime"];
  storage?: WebExtApi["storage"];
  tabs?: WebExtApi["tabs"];
  alarms?: WebExtApi["alarms"];
}

export function createBrowserWebExtApi(): WebExtApi {
  const g = globalThis as unknown as {
    browser?: RawBrowserNamespace;
    chrome?: RawBrowserNamespace;
  };

  const ns = g.browser ?? g.chrome;
  const runtime = ns?.runtime;
  const localStorage = ns?.storage?.local;
  const tabs = ns?.tabs;
  const alarms = ns?.alarms;

  if (!runtime || !localStorage || !tabs || !alarms) {
    throw new Error("WebExtension APIs (browser/chrome) are not available in this environment");
  }

  const userScripts = ns?.userScripts ?? {
    async getScripts() {
      return [];
    },
    async register() {
      throw new Error(
        "The userScripts API is unavailable. Enable Developer Mode / User Scripts permission in your browser.",
      );
    },
    async unregister() {},
  };

  const configureWorld = userScripts.configureWorld;
  const updateUserScripts = userScripts.update;
  const sendTabMessage = tabs.sendMessage;
  const clearAlarm = alarms.clear;

  return {
    userScripts: {
      ...(configureWorld ? { configureWorld: (properties) => configureWorld(properties) } : {}),
      getScripts: (filter) => userScripts.getScripts(filter),
      register: (scripts) => userScripts.register(scripts),
      ...(updateUserScripts ? { update: (scripts) => updateUserScripts(scripts) } : {}),
      unregister: (filter) => userScripts.unregister(filter),
    },
    runtime: {
      onStartup: runtime.onStartup,
      onInstalled: runtime.onInstalled,
      onMessage: runtime.onMessage,
      ...(runtime.onUserScriptMessage ? { onUserScriptMessage: runtime.onUserScriptMessage } : {}),
      ...(runtime.onUserScriptConnect ? { onUserScriptConnect: runtime.onUserScriptConnect } : {}),
      sendMessage: <TResponse = unknown>(message: unknown) =>
        Promise.resolve(runtime.sendMessage<TResponse>(message)),
    },
    storage: {
      local: {
        get: (keys) => Promise.resolve(localStorage.get(keys)),
        set: (items) => Promise.resolve(localStorage.set(items)),
        remove: (keys) => Promise.resolve(localStorage.remove(keys)),
      },
    },
    tabs: {
      query: (queryInfo) => Promise.resolve(tabs.query(queryInfo)),
      reload: (tabId) => Promise.resolve(tabs.reload(tabId)),
      ...(sendTabMessage
        ? {
            sendMessage: <TResponse = unknown>(tabId: number, message: unknown) =>
              Promise.resolve(sendTabMessage<TResponse>(tabId, message)),
          }
        : {}),
      onUpdated: tabs.onUpdated,
    },
    alarms: {
      create: (name, alarmInfo) => alarms.create(name, alarmInfo),
      ...(clearAlarm ? { clear: (name: string) => Promise.resolve(clearAlarm(name)) } : {}),
      onAlarm: alarms.onAlarm,
    },
  };
}
