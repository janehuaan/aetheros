import Foundation

/// JavaScript injected into the webview before page scripts run.
/// Re-creates the `window.aether` surface the Electron preload exposes.
let bridgeJS = #"""
(function () {
  const pending = new Map();
  let idc = 0;

  function invoke(channel, args) {
    return new Promise((resolve, reject) => {
      const id = "m" + (++idc) + "-" + Date.now();
      pending.set(id, { resolve, reject });
      window.webkit.messageHandlers.aetherInvoke.postMessage({
        id: id,
        channel: String(channel),
        args: args === undefined || args === null ? {} : args,
      });
    });
  }

  window.__aetherResolve = function (id, ok, payload) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (ok) p.resolve(payload);
    else p.reject(new Error((payload && payload.message) || String(payload || "invoke failed")));
  };

  const listeners = new Map();
  window.__aetherEvent = function (channel, payload) {
    const list = listeners.get(channel) || [];
    for (const handler of [...list]) {
      try { handler(payload); } catch (e) { console.error(e); }
    }
  };

  function subscribe(channel, handler) {
    if (!listeners.has(channel)) listeners.set(channel, []);
    listeners.get(channel).push(handler);
    try { window.webkit.messageHandlers.aetherListen.postMessage({ channel: channel }); } catch (e) {}
    let disposed = false;
    return function () {
      if (disposed) return;
      disposed = true;
      const list = listeners.get(channel) || [];
      const i = list.indexOf(handler);
      if (i >= 0) list.splice(i, 1);
    };
  }

  // Electron titlebar drag regions (`-webkit-app-region: drag`) do nothing in WKWebView.
  // Track the same selectors and move the native window by the pointer delta instead.
  (function () {
    const dragSelectors = [
      ".reference-brand", ".reference-main-header", ".surface-header", ".operation-page-header",
      ".capability-page-header", ".settings-header", ".task-page-header", ".git-surface-header",
    ].join(",");
    const interactive = "button, a, input, textarea, select, [role=button], [contenteditable=true]";
    let active = null;
    document.addEventListener("mousedown", function (e) {
      if (e.button !== 0 || !e.target || !e.target.closest) return;
      if (!e.target.closest(dragSelectors)) return;
      if (e.target.closest(interactive)) return;
      active = { x: e.screenX, y: e.screenY };
      e.preventDefault();
    }, true);
    document.addEventListener("mousemove", function (e) {
      if (!active) return;
      const dx = e.screenX - active.x, dy = e.screenY - active.y;
      if (!dx && !dy) return;
      active = { x: e.screenX, y: e.screenY };
      try { window.webkit.messageHandlers.aetherWindowDrag.postMessage({ dx: dx, dy: dy }); } catch (err) {}
    }, true);
    document.addEventListener("mouseup", function () { active = null; }, true);
  })();

  window.aether = {
    isNative: true,
    platform: "macos",
    invoke: invoke,
    onConversationEvent: (handler) => subscribe("aether:conversation-event", handler),
    onRefreshData: (handler) => subscribe("aether:refresh-data", handler),
    onSpeechEvent: (handler) => subscribe("aether:speech-event", handler),
    onDaemonRestartDeferred: (handler) => subscribe("aether:daemon-restart-deferred", handler),
    onDaemonStatus: (handler) => subscribe("aether:daemon-status", handler),
    onNavigate: (handler) => subscribe("aether:navigate", (payload) => handler(payload && payload.view, payload && payload.extra)),
    onSelectConversation: (handler) =>
      subscribe("aether:select-conversation", (payload) => handler(typeof payload === "string" ? payload : payload && payload.instanceId)),
    emitSelectConversation: (instanceId) =>
      window.webkit.messageHandlers.aetherEmit.postMessage({
        channel: "aether:select-conversation",
        payload: { instanceId: instanceId },
      }),
    onNewConversation: (handler) => subscribe("aether:new-conversation", handler),
    onComposerPrefill: (handler) => subscribe("aether:composer-prefill", handler),
    onSendMessage: (handler) => subscribe("aether:send-message", handler),
    onAutoPilotEvent: (handler) => subscribe("aether:autopilot-event", handler),
    onRuntimeUpdateProgress: (handler) => subscribe("aether:runtime-update-progress", handler),
    onOAuthCallback: (handler) => subscribe("aether:oauth-callback", handler),
    onIslandState: (handler) => subscribe("aether:island-state", handler),
    onPetState: (handler) => subscribe("aether:pet-state", handler),
    onThemeSync: (handler) => subscribe("aether:theme-sync", handler),
  };
})();
"""#

enum BridgeEvents {
    static let channels = [
        "aether:conversation-event",
        "aether:refresh-data",
        "aether:speech-event",
        "aether:daemon-restart-deferred",
        "aether:daemon-status",
        "aether:navigate",
        "aether:select-conversation",
        "aether:new-conversation",
        "aether:composer-prefill",
        "aether:send-message",
        "aether:autopilot-event",
        "aether:runtime-update-progress",
        "aether:oauth-callback",
        "aether:island-state",
        "aether:pet-state",
        "aether:theme-sync",
    ]
}
