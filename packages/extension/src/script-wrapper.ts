/**
 * Wraps a bundled Script IIFE for registration via MV3 `userScripts.register()`.
 *
 * Security & correctness invariants:
 * - Zero `eval()` or `new Function()`.
 * - Scopes `globalThis.__WEBSMITH_SCRIPT_ID__` cleanly around the Script's synchronous
 *   evaluation so multiple Scripts sharing the `USER_SCRIPT` world each capture their
 *   own `scriptId` inside `@websmith/bridge`.
 * - Installs an idempotent uncaught error & unhandled rejection forwarder deduplicated
 *   via `globalThis.__WEBSMITH_REPORTED_ERRORS__` so Scripts get automatic Daemon log
 *   forwarding even if they don't manually call `installGlobalErrorHandlers(bridge)`.
 */
export function wrapScriptCode(scriptId: string, bundledCode: string): string {
  const serializedId = JSON.stringify(scriptId);

  return `(() => {
  const __wsGlobal = globalThis;
  const __wsScriptId = ${serializedId};
  const __wsPrevId = __wsGlobal.__WEBSMITH_SCRIPT_ID__;

  const __wsSendErrorLog = (message, stack, kind) => {
    const payload = {
      type: "websmith:bridge.log",
      scriptId: __wsScriptId,
      level: "error",
      message: String(message || "Uncaught error"),
      url: typeof __wsGlobal.location?.href === "string" ? __wsGlobal.location.href : undefined,
      stack: typeof stack === "string" ? stack : undefined,
      meta: { kind },
      timestamp: new Date().toISOString(),
    };
    try {
      const transport = __wsGlobal.__WEBSMITH_TRANSPORT__;
      if (transport && typeof transport.sendMessage === "function") {
        void Promise.resolve(transport.sendMessage(payload)).catch(() => {});
        return;
      }
      const rt = __wsGlobal.browser?.runtime ?? __wsGlobal.chrome?.runtime;
      if (rt && typeof rt.sendMessage === "function") {
        void Promise.resolve(rt.sendMessage(payload)).catch(() => {});
      }
    } catch {
      // Never recurse on logging failures
    }
  };

  if (typeof __wsGlobal.addEventListener === "function") {
    const __wsGuardKey = "__WEBSMITH_ERROR_HOOK_" + __wsScriptId;
    if (!__wsGlobal[__wsGuardKey]) {
      __wsGlobal[__wsGuardKey] = true;
      if (!__wsGlobal.__WEBSMITH_REPORTED_ERRORS__) {
        __wsGlobal.__WEBSMITH_REPORTED_ERRORS__ = new WeakSet();
      }
      const __wsReported = __wsGlobal.__WEBSMITH_REPORTED_ERRORS__;
      __wsGlobal.addEventListener("error", (ev) => {
        if (ev && typeof ev === "object") {
          if (__wsReported.has(ev)) return;
          __wsReported.add(ev);
        }
        const err = ev && ev.error instanceof Error ? ev.error : undefined;
        __wsSendErrorLog((ev && ev.message) || (err && err.message) || "Uncaught error", err && err.stack, "uncaught-error");
      });
      __wsGlobal.addEventListener("unhandledrejection", (ev) => {
        if (ev && typeof ev === "object") {
          if (__wsReported.has(ev)) return;
          __wsReported.add(ev);
        }
        const reason = ev ? ev.reason : undefined;
        const msg = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : String(reason);
        const stack = reason instanceof Error ? reason.stack : undefined;
        __wsSendErrorLog(msg, stack, "unhandledrejection");
      });
    }
  }

  __wsGlobal.__WEBSMITH_SCRIPT_ID__ = __wsScriptId;
  try {
${bundledCode}
  } finally {
    if (__wsPrevId === undefined) {
      delete __wsGlobal.__WEBSMITH_SCRIPT_ID__;
    } else {
      __wsGlobal.__WEBSMITH_SCRIPT_ID__ = __wsPrevId;
    }
  }
})();
`;
}
