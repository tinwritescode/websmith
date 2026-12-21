import type {
  PopupActionResult,
  PopupRequestMessage,
  PopupScriptSummary,
  PopupState,
} from "./protocol.js";
import type { WebExtApi } from "./webext-api.js";

export interface PopupController {
  loadState(): Promise<PopupState>;
  pair(daemonUrl: string, pairingToken: string): Promise<PopupActionResult>;
  pairFromLink(pairLink: string): Promise<PopupActionResult>;
  unpair(): Promise<PopupActionResult>;
  toggleScript(scriptId: string, enabled?: boolean): Promise<PopupActionResult>;
  syncNow(): Promise<PopupActionResult>;
  requestUserScriptsPermission(): Promise<PopupActionResult>;
}

export function createPopupController(api: WebExtApi): PopupController {
  function send<TResponse>(message: PopupRequestMessage): Promise<TResponse> {
    return api.runtime.sendMessage<TResponse>(message);
  }

  return {
    loadState() {
      return send<PopupState>({ type: "websmith:popup.getState" });
    },
    pair(daemonUrl: string, pairingToken: string) {
      return send<PopupActionResult>({
        type: "websmith:popup.pair",
        daemonUrl,
        pairingToken,
      });
    },
    pairFromLink(pairLink: string) {
      return send<PopupActionResult>({
        type: "websmith:popup.pairFromLink",
        pairLink,
      });
    },
    unpair() {
      return send<PopupActionResult>({ type: "websmith:popup.unpair" });
    },
    toggleScript(scriptId: string, enabled?: boolean) {
      return send<PopupActionResult>({
        type: "websmith:popup.toggleScript",
        scriptId,
        ...(enabled !== undefined ? { enabled } : {}),
      });
    },
    syncNow() {
      return send<PopupActionResult>({ type: "websmith:popup.syncNow" });
    },
    async requestUserScriptsPermission(): Promise<PopupActionResult> {
      if (api.permissions?.request) {
        const granted = await api.permissions.request({ permissions: ["userScripts"] });
        if (!granted) {
          return {
            ok: false,
            code: "PERMISSION_DENIED",
            error: 'Browser denied the optional "User Scripts" permission.',
            state: await send<PopupState>({ type: "websmith:popup.getState" }),
          };
        }
      }
      return send<PopupActionResult>({ type: "websmith:popup.syncNow" });
    },
  };
}

function renderScriptRow(
  doc: Document,
  script: PopupScriptSummary,
  onToggle: (scriptId: string, enabled: boolean) => void,
): HTMLLIElement {
  const item = doc.createElement("li");
  item.className = "ws-script-row";
  item.dataset.scriptId = script.id;

  const info = doc.createElement("div");
  info.className = "ws-script-info";

  const title = doc.createElement("div");
  title.className = "ws-script-name";
  title.textContent = script.name;

  const meta = doc.createElement("div");
  meta.className = "ws-script-meta";
  meta.textContent = `${script.id} v${script.version}`;

  info.append(title, meta);

  const label = doc.createElement("label");
  label.className = "ws-switch";

  const checkbox = doc.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = script.enabled;
  checkbox.setAttribute("aria-label", `Toggle ${script.name}`);
  checkbox.addEventListener("change", () => {
    onToggle(script.id, checkbox.checked);
  });

  const slider = doc.createElement("span");
  slider.className = "ws-slider";
  label.append(checkbox, slider);

  item.append(info, label);
  return item;
}

export async function mountPopupUi(doc: Document, controller: PopupController): Promise<void> {
  const statusBadge = doc.getElementById("ws-status-badge");
  const errorBox = doc.getElementById("ws-error");
  const permissionSection = doc.getElementById("ws-permission-section");
  const grantPermissionBtn = doc.getElementById(
    "ws-grant-permission-btn",
  ) as HTMLButtonElement | null;
  const activeUrlEl = doc.getElementById("ws-active-url");
  const pairSection = doc.getElementById("ws-pair-section");
  const pairedBar = doc.getElementById("ws-paired-bar");
  const daemonUrlInput = doc.getElementById("ws-daemon-url") as HTMLInputElement | null;
  const tokenInput = doc.getElementById("ws-pairing-token") as HTMLInputElement | null;
  const pairForm = doc.getElementById("ws-pair-form") as HTMLFormElement | null;
  const syncBtn = doc.getElementById("ws-sync-btn") as HTMLButtonElement | null;
  const unpairBtn = doc.getElementById("ws-unpair-btn") as HTMLButtonElement | null;
  const matchingList = doc.getElementById("ws-matching-list");
  const allList = doc.getElementById("ws-all-list");
  const matchingEmpty = doc.getElementById("ws-matching-empty");

  const showError = (message: string | null): void => {
    if (!errorBox) {
      return;
    }
    if (message) {
      errorBox.textContent = message;
      errorBox.hidden = false;
    } else {
      errorBox.textContent = "";
      errorBox.hidden = true;
    }
  };

  const render = (state: PopupState, explicitError?: string | null): void => {
    if (statusBadge) {
      statusBadge.textContent = !state.paired
        ? "Not paired"
        : state.connected
          ? "Connected"
          : "Disconnected";
      statusBadge.dataset.status = !state.paired
        ? "unpaired"
        : state.connected
          ? "connected"
          : "disconnected";
    }

    if (daemonUrlInput && !daemonUrlInput.value) {
      daemonUrlInput.value = state.daemonUrl;
    }

    if (pairSection) {
      pairSection.hidden = state.paired;
    }
    if (pairedBar) {
      pairedBar.hidden = !state.paired;
    }
    if (permissionSection) {
      permissionSection.hidden = state.userScriptsPermissionGranted;
    }

    if (activeUrlEl) {
      activeUrlEl.textContent = state.activeTabUrl ?? "No active web page";
    }

    showError(explicitError !== undefined ? explicitError : state.lastError);

    const handleToggle = (scriptId: string, enabled: boolean): void => {
      void controller.toggleScript(scriptId, enabled).then((res) => {
        render(res.state, res.ok ? null : (res.error ?? "Failed to toggle script"));
      });
    };

    if (matchingList) {
      matchingList.replaceChildren(
        ...state.matchingScripts.map((script) => renderScriptRow(doc, script, handleToggle)),
      );
    }
    if (matchingEmpty) {
      matchingEmpty.hidden = state.matchingScripts.length > 0;
    }
    if (allList) {
      allList.replaceChildren(
        ...state.allScripts.map((script) => renderScriptRow(doc, script, handleToggle)),
      );
    }
  };

  pairForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    const rawTokenOrLink = tokenInput?.value.trim() ?? "";
    const rawUrl = daemonUrlInput?.value.trim() ?? "";
    if (!rawTokenOrLink) {
      showError("Enter a Pairing Token or pair link");
      return;
    }

    const action = rawTokenOrLink.includes("://")
      ? controller.pairFromLink(rawTokenOrLink)
      : controller.pair(rawUrl, rawTokenOrLink);

    void action.then((res) => {
      if (res.ok && tokenInput) {
        tokenInput.value = "";
      }
      render(res.state, res.ok ? null : (res.error ?? "Pairing failed"));
    });
  });

  syncBtn?.addEventListener("click", () => {
    void controller.syncNow().then((res) => {
      render(res.state, res.ok ? null : (res.error ?? "Sync failed"));
    });
  });

  unpairBtn?.addEventListener("click", () => {
    void controller.unpair().then((res) => {
      render(res.state, null);
    });
  });

  grantPermissionBtn?.addEventListener("click", () => {
    void controller.requestUserScriptsPermission().then((res) => {
      render(res.state, res.ok ? null : (res.error ?? "Permission request failed"));
    });
  });

  const initialState = await controller.loadState();
  render(initialState);
}
