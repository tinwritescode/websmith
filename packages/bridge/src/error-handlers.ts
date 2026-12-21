import type { WebsmithBridge } from "./bridge.js";

export interface ErrorEventTargetLike {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  location?: { href?: string };
}

interface GlobalWithErrorDedupe {
  __WEBSMITH_REPORTED_ERRORS__?: WeakSet<object>;
  location?: { href?: string };
}

function getReportedEventsSet(): WeakSet<object> {
  const g = globalThis as unknown as GlobalWithErrorDedupe;
  if (!g.__WEBSMITH_REPORTED_ERRORS__) {
    g.__WEBSMITH_REPORTED_ERRORS__ = new WeakSet<object>();
  }
  return g.__WEBSMITH_REPORTED_ERRORS__;
}

function markEventReported(event: unknown): boolean {
  if (typeof event !== "object" || event === null) {
    return true;
  }
  const reported = getReportedEventsSet();
  if (reported.has(event)) {
    return false;
  }
  reported.add(event);
  return true;
}

function safeFormatReason(reason: unknown): { message: string; stack?: string } {
  if (reason instanceof Error) {
    return {
      message: reason.message || reason.name || "Unhandled promise rejection",
      ...(reason.stack ? { stack: reason.stack } : {}),
    };
  }
  if (typeof reason === "string") {
    return { message: reason };
  }
  try {
    return { message: JSON.stringify(reason) ?? String(reason) };
  } catch {
    return { message: String(reason) };
  }
}

function resolvePageUrl(target: ErrorEventTargetLike): string | undefined {
  const fromTarget = target.location?.href;
  if (typeof fromTarget === "string" && fromTarget.length > 0) {
    return fromTarget;
  }
  const fromGlobal = (globalThis as unknown as GlobalWithErrorDedupe).location?.href;
  return typeof fromGlobal === "string" && fromGlobal.length > 0 ? fromGlobal : undefined;
}

export function installGlobalErrorHandlers(
  bridge: WebsmithBridge,
  target: ErrorEventTargetLike = globalThis as unknown as ErrorEventTargetLike,
): () => void {
  if (
    typeof target?.addEventListener !== "function" ||
    typeof target?.removeEventListener !== "function"
  ) {
    return () => {};
  }

  const onError = (event: unknown): void => {
    if (!markEventReported(event)) {
      return;
    }
    const errEvent = event as {
      message?: unknown;
      error?: unknown;
      filename?: unknown;
      lineno?: unknown;
      colno?: unknown;
    };

    const errObj = errEvent.error instanceof Error ? errEvent.error : undefined;
    const message =
      typeof errEvent.message === "string" && errEvent.message.length > 0
        ? errEvent.message
        : errObj?.message || "Uncaught error";
    const stack = errObj?.stack;
    const url = resolvePageUrl(target);

    const meta: Record<string, unknown> = {
      kind: "uncaught-error",
      ...(url ? { url } : {}),
      ...(stack ? { stack } : {}),
      ...(typeof errEvent.filename === "string" && errEvent.filename.length > 0
        ? { filename: errEvent.filename }
        : {}),
      ...(typeof errEvent.lineno === "number" ? { lineno: errEvent.lineno } : {}),
      ...(typeof errEvent.colno === "number" ? { colno: errEvent.colno } : {}),
    };

    bridge.log("error", message, meta);
  };

  const onUnhandledRejection = (event: unknown): void => {
    if (!markEventReported(event)) {
      return;
    }
    const rejEvent = event as { reason?: unknown };
    const formatted = safeFormatReason(rejEvent.reason);
    const url = resolvePageUrl(target);

    const meta: Record<string, unknown> = {
      kind: "unhandledrejection",
      ...(url ? { url } : {}),
      ...(formatted.stack ? { stack: formatted.stack } : {}),
    };

    bridge.log("error", formatted.message, meta);
  };

  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onUnhandledRejection);

  let active = true;
  return () => {
    if (!active) {
      return;
    }
    active = false;
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onUnhandledRejection);
  };
}
