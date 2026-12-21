export const STORAGE_CONFIG_KEY = "websmith.config";
export const SYNC_ALARM_NAME = "websmith-sync";

export interface PopupScriptSummary {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly enabled: boolean;
  readonly matches: readonly string[];
  readonly excludeMatches?: readonly string[];
  readonly capabilities: readonly string[];
  readonly description?: string;
  readonly matchesActiveTab: boolean;
}

export interface PopupState {
  readonly paired: boolean;
  readonly connected: boolean;
  readonly userScriptsPermissionGranted: boolean;
  readonly daemonUrl: string;
  readonly revision: number;
  readonly activeTabUrl: string | null;
  readonly matchingScripts: readonly PopupScriptSummary[];
  readonly allScripts: readonly PopupScriptSummary[];
  readonly lastError: string | null;
}

export interface PopupActionResult {
  readonly ok: boolean;
  readonly state: PopupState;
  readonly error?: string;
  readonly code?: string;
}

export type PopupRequestMessage =
  | { readonly type: "websmith:popup.getState" }
  | {
      readonly type: "websmith:popup.pair";
      readonly daemonUrl: string;
      readonly pairingToken: string;
    }
  | {
      readonly type: "websmith:popup.pairFromLink";
      readonly pairLink: string;
    }
  | { readonly type: "websmith:popup.unpair" }
  | {
      readonly type: "websmith:popup.toggleScript";
      readonly scriptId: string;
      readonly enabled?: boolean;
    }
  | { readonly type: "websmith:popup.syncNow" };

export function isPopupRequestMessage(value: unknown): value is PopupRequestMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const type = (value as Record<string, unknown>).type;
  return typeof type === "string" && type.startsWith("websmith:popup.");
}
