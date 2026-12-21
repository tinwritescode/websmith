import type { BridgeTransport } from "@websmith/bridge";
import type {
  RegisteredUserScript,
  UserScriptWorldConfig,
  WebExtAlarm,
  WebExtApi,
  WebExtEvent,
  WebExtMessageListener,
  WebExtMessageSender,
  WebExtPort,
  WebExtTab,
  WebExtTabChangeInfo,
} from "../src/webext-api.js";

function createEventHub<TArgs extends unknown[]>(): {
  event: WebExtEvent<(...args: TArgs) => void>;
  emit: (...args: TArgs) => void;
  clear: () => void;
} {
  const listeners = new Set<(...args: TArgs) => void>();
  return {
    event: {
      addListener(listener) {
        listeners.add(listener);
      },
      removeListener(listener) {
        listeners.delete(listener);
      },
    },
    emit(...args: TArgs) {
      for (const listener of [...listeners]) {
        listener(...args);
      }
    },
    clear() {
      listeners.clear();
    },
  };
}

function createMessageHub() {
  const listeners = new Set<WebExtMessageListener>();
  return {
    event: {
      addListener(listener: WebExtMessageListener) {
        listeners.add(listener);
      },
      removeListener(listener: WebExtMessageListener) {
        listeners.delete(listener);
      },
    },
    async dispatch(message: unknown, sender: WebExtMessageSender): Promise<unknown> {
      for (const listener of [...listeners]) {
        let responded = false;
        let responseValue: unknown;
        let resolveCallback: ((value: unknown) => void) | null = null;
        const callbackPromise = new Promise<unknown>((resolve) => {
          resolveCallback = resolve;
        });

        const sendResponse = (value: unknown): void => {
          responded = true;
          responseValue = value;
          resolveCallback?.(value);
        };

        const returned = listener(message, sender, sendResponse);
        if (returned === true) {
          return callbackPromise;
        }
        if (returned && typeof (returned as Promise<unknown>).then === "function") {
          return returned;
        }
        if (responded) {
          return responseValue;
        }
      }
      return undefined;
    },
    clear() {
      listeners.clear();
    },
  };
}

export interface WebExtHarnessOptions {
  readonly userScriptsPermissionGranted?: boolean;
  readonly allowPermissionGrant?: boolean;
}

export interface WebExtHarness {
  readonly api: WebExtApi;
  readonly storageData: Map<string, unknown>;
  readonly registeredScripts: Map<string, RegisteredUserScript>;
  readonly createdAlarms: Map<string, { delayInMinutes?: number; periodInMinutes?: number }>;
  readonly reloadedTabIds: number[];
  readonly tabMessages: Array<{ tabId: number; message: unknown }>;
  readonly permissionRequests: Array<{ permissions?: string[]; origins?: string[] }>;
  getWorldConfig(): UserScriptWorldConfig | null;
  setUserScriptsPermission(granted: boolean): void;
  openTab(url: string, options?: { active?: boolean }): WebExtTab;
  navigateTab(tabId: number, url: string): void;
  setActiveTab(tabId: number): void;
  closeTab(tabId: number): void;
  fireAlarm(name: string): void;
  fireStartup(): void;
  fireInstalled(reason?: string): void;
  createUserScriptTransport(
    tabId: number,
    options?: { usePortForEvents?: boolean },
  ): BridgeTransport;
  sendRawUserScriptMessage<TResponse = unknown>(
    tabId: number,
    message: unknown,
  ): Promise<TResponse>;
  sendRawMessageWithSender<TResponse = unknown>(
    sender: WebExtMessageSender,
    message: unknown,
  ): Promise<TResponse>;
  /**
   * Simulates MV3 service-worker suspension & restart: clears runtime listeners
   * while preserving storage.local, open tabs, alarms, and registered userScripts!
   */
  simulateWorkerRestart(): void;
}

export function createWebExtHarness(options: WebExtHarnessOptions = {}): WebExtHarness {
  const storageData = new Map<string, unknown>();
  const registeredScripts = new Map<string, RegisteredUserScript>();
  const createdAlarms = new Map<string, { delayInMinutes?: number; periodInMinutes?: number }>();
  const tabs = new Map<number, WebExtTab>();
  const reloadedTabIds: number[] = [];
  const tabMessages: Array<{ tabId: number; message: unknown }> = [];
  const tabMessageListeners = new Map<number, Set<(message: unknown) => void>>();
  const permissionRequests: Array<{ permissions?: string[]; origins?: string[] }> = [];

  let userScriptsPermissionGranted = options.userScriptsPermissionGranted ?? true;
  const allowPermissionGrant = options.allowPermissionGrant ?? true;
  let worldConfig: UserScriptWorldConfig | null = null;
  let nextTabId = 1;

  const startupHub = createEventHub<[]>();
  const installedHub = createEventHub<[{ reason: string }]>();
  const alarmHub = createEventHub<[WebExtAlarm]>();
  const tabUpdatedHub = createEventHub<[number, WebExtTabChangeInfo, WebExtTab]>();
  const userScriptConnectHub = createEventHub<[WebExtPort]>();
  const messageHub = createMessageHub();
  const userScriptMessageHub = createMessageHub();

  const api: WebExtApi = {
    userScripts: {
      async configureWorld(properties) {
        if (!userScriptsPermissionGranted) {
          throw new Error("userScripts permission is not granted");
        }
        worldConfig = { ...properties };
      },
      async getScripts(filter) {
        if (!userScriptsPermissionGranted) {
          throw new Error("userScripts permission is not granted");
        }
        const all = [...registeredScripts.values()];
        if (!filter?.ids) {
          return all;
        }
        const wanted = new Set(filter.ids);
        return all.filter((s) => wanted.has(s.id));
      },
      async register(scripts) {
        if (!userScriptsPermissionGranted) {
          throw new Error("userScripts permission is not granted");
        }
        for (const script of scripts) {
          if (registeredScripts.has(script.id)) {
            throw new Error(`Duplicate userScript id "${script.id}"`);
          }
          registeredScripts.set(script.id, script);
        }
      },
      async update(scripts) {
        if (!userScriptsPermissionGranted) {
          throw new Error("userScripts permission is not granted");
        }
        for (const script of scripts) {
          if (!registeredScripts.has(script.id)) {
            throw new Error(`Cannot update unregistered userScript "${script.id}"`);
          }
          registeredScripts.set(script.id, script);
        }
      },
      async unregister(filter) {
        if (!userScriptsPermissionGranted) {
          throw new Error("userScripts permission is not granted");
        }
        if (!filter?.ids) {
          registeredScripts.clear();
          return;
        }
        for (const id of filter.ids) {
          registeredScripts.delete(id);
        }
      },
    },

    permissions: {
      async contains(query) {
        if (query.permissions?.includes("userScripts")) {
          return userScriptsPermissionGranted;
        }
        return true;
      },
      async request(query) {
        permissionRequests.push({
          ...(query.permissions ? { permissions: [...query.permissions] } : {}),
          ...(query.origins ? { origins: [...query.origins] } : {}),
        });
        if (query.permissions?.includes("userScripts")) {
          if (allowPermissionGrant) {
            userScriptsPermissionGranted = true;
            return true;
          }
          return false;
        }
        return true;
      },
    },

    runtime: {
      onStartup: startupHub.event,
      onInstalled: installedHub.event,
      onMessage: messageHub.event,
      onUserScriptMessage: userScriptMessageHub.event,
      onUserScriptConnect: userScriptConnectHub.event,
      async sendMessage<TResponse = unknown>(message: unknown): Promise<TResponse> {
        const sender: WebExtMessageSender = {
          id: "websmith-extension-test",
          url: "chrome-extension://websmith-extension-test/popup.html",
        };
        return (await messageHub.dispatch(message, sender)) as TResponse;
      },
    },

    storage: {
      local: {
        async get(keys) {
          if (keys === undefined || keys === null) {
            return Object.fromEntries(storageData.entries());
          }
          const keyList = typeof keys === "string" ? [keys] : keys;
          const out: Record<string, unknown> = {};
          for (const key of keyList) {
            if (storageData.has(key)) {
              out[key] = storageData.get(key);
            }
          }
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) {
            storageData.set(k, v);
          }
        },
        async remove(keys) {
          const keyList = typeof keys === "string" ? [keys] : keys;
          for (const key of keyList) {
            storageData.delete(key);
          }
        },
      },
    },

    tabs: {
      async query(queryInfo) {
        return [...tabs.values()].filter((tab) => {
          if (queryInfo.active !== undefined && tab.active !== queryInfo.active) {
            return false;
          }
          return true;
        });
      },
      async reload(tabId) {
        if (!tabs.has(tabId)) {
          throw new Error(`Tab ${tabId} does not exist`);
        }
        reloadedTabIds.push(tabId);
      },
      async sendMessage<TResponse = unknown>(tabId: number, message: unknown): Promise<TResponse> {
        tabMessages.push({ tabId, message });
        const listeners = tabMessageListeners.get(tabId);
        if (listeners) {
          for (const listener of [...listeners]) {
            listener(message);
          }
        }
        return undefined as TResponse;
      },
      onUpdated: tabUpdatedHub.event,
    },

    alarms: {
      async create(name, alarmInfo) {
        createdAlarms.set(name, { ...alarmInfo });
      },
      async clear(name) {
        return createdAlarms.delete(name);
      },
      onAlarm: alarmHub.event,
    },
  };

  function getTabOrThrow(tabId: number): WebExtTab {
    const tab = tabs.get(tabId);
    if (!tab) {
      throw new Error(`Unknown tab ${tabId}`);
    }
    return tab;
  }

  return {
    api,
    storageData,
    registeredScripts,
    createdAlarms,
    reloadedTabIds,
    tabMessages,
    permissionRequests,
    getWorldConfig() {
      return worldConfig;
    },
    setUserScriptsPermission(granted: boolean) {
      userScriptsPermissionGranted = granted;
    },
    openTab(url, options) {
      const active = options?.active ?? tabs.size === 0;
      if (active) {
        for (const [id, existing] of tabs.entries()) {
          if (existing.active) {
            tabs.set(id, { ...existing, active: false });
          }
        }
      }
      const tab: WebExtTab = {
        id: nextTabId++,
        url,
        active,
        status: "complete",
      };
      tabs.set(tab.id, tab);
      return tab;
    },
    navigateTab(tabId, url) {
      const existing = getTabOrThrow(tabId);
      const updated: WebExtTab = { ...existing, url, status: "loading" };
      tabs.set(tabId, updated);
      tabUpdatedHub.emit(tabId, { status: "loading", url }, updated);
    },
    setActiveTab(tabId) {
      getTabOrThrow(tabId);
      for (const [id, existing] of tabs.entries()) {
        tabs.set(id, { ...existing, active: id === tabId });
      }
    },
    closeTab(tabId) {
      tabs.delete(tabId);
      tabMessageListeners.delete(tabId);
    },
    fireAlarm(name) {
      alarmHub.emit({ name });
    },
    fireStartup() {
      startupHub.emit();
    },
    fireInstalled(reason = "install") {
      installedHub.emit({ reason });
    },
    async sendRawUserScriptMessage<TResponse = unknown>(
      tabId: number,
      message: unknown,
    ): Promise<TResponse> {
      const tab = getTabOrThrow(tabId);
      const sender: WebExtMessageSender = {
        tab,
        url: tab.url,
        frameId: 0,
      };
      return (await userScriptMessageHub.dispatch(message, sender)) as TResponse;
    },
    async sendRawMessageWithSender<TResponse = unknown>(
      sender: WebExtMessageSender,
      message: unknown,
    ): Promise<TResponse> {
      return (await userScriptMessageHub.dispatch(message, sender)) as TResponse;
    },
    createUserScriptTransport(tabId, options) {
      return {
        sendMessage: async <TResponse = unknown>(message: unknown): Promise<TResponse> => {
          const tab = getTabOrThrow(tabId);
          const sender: WebExtMessageSender = {
            tab,
            url: tab.url,
            frameId: 0,
          };
          return (await userScriptMessageHub.dispatch(message, sender)) as TResponse;
        },
        onMessage: (listener) => {
          if (options?.usePortForEvents) {
            const tab = getTabOrThrow(tabId);
            const disconnectHub = createEventHub<[]>();
            const portMessageHub = createEventHub<[unknown]>();
            const port: WebExtPort = {
              name: "websmith:events",
              sender: { tab, url: tab.url, frameId: 0 },
              postMessage(msg) {
                listener(msg);
              },
              disconnect() {
                disconnectHub.emit();
              },
              onMessage: portMessageHub.event,
              onDisconnect: disconnectHub.event,
            };
            userScriptConnectHub.emit(port);
            return () => {
              port.disconnect();
            };
          }

          let set = tabMessageListeners.get(tabId);
          if (!set) {
            set = new Set();
            tabMessageListeners.set(tabId, set);
          }
          set.add(listener);
          return () => {
            set?.delete(listener);
          };
        },
      };
    },
    simulateWorkerRestart() {
      startupHub.clear();
      installedHub.clear();
      alarmHub.clear();
      tabUpdatedHub.clear();
      userScriptConnectHub.clear();
      messageHub.clear();
      userScriptMessageHub.clear();
    },
  };
}
