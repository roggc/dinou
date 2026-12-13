/**
 * esm-hmr/client.js
 * A client-side implementation of the ESM-HMR spec, for reference.
 */

function debug(...args) {
  console.log("[ESM-HMR]", ...args);
}

function reload() {
  location.reload(true);
}

let SOCKET_MESSAGE_QUEUE = [];

function _sendSocketMessage(msg) {
  socket.send(JSON.stringify(msg));
}

function sendSocketMessage(msg) {
  if (socket.readyState !== socket.OPEN) {
    SOCKET_MESSAGE_QUEUE.push(msg);
  } else {
    _sendSocketMessage(msg);
  }
}

const socketURL =
  window.HMR_WEBSOCKET_URL ||
  (location.protocol === "http:" ? "ws://" : "wss://") + location.host + "/";
const socket = new WebSocket(socketURL, "esm-hmr");

socket.addEventListener("open", () => {
  SOCKET_MESSAGE_QUEUE.forEach(_sendSocketMessage);
  SOCKET_MESSAGE_QUEUE = [];
});

const REGISTERED_MODULES = {};

class HotModuleState {
  constructor(id) {
    this.id = id;
    this.data = {};
    this.isLocked = false;
    this.isDeclined = false;
    this.isAccepted = false;
    this.acceptCallbacks = [];
    this.disposeCallbacks = [];
  }

  lock() {
    this.isLocked = true;
  }

  dispose(callback) {
    this.disposeCallbacks.push(callback);
  }

  invalidate() {
    reload();
  }

  decline() {
    this.isDeclined = true;
  }

  accept(_deps = [], callback = true) {
    if (this.isLocked) {
      return;
    }
    if (!this.isAccepted) {
      sendSocketMessage({ id: this.id, type: "hotAccept" });
      this.isAccepted = true;
    }
    if (!Array.isArray(_deps)) {
      callback = _deps || callback;
      _deps = [];
    }
    if (callback === true) {
      callback = () => {};
    }
    const deps = _deps.map((dep) => {
      const ext = dep.split(".").pop();
      if (!ext) {
        dep += ".js";
      } else if (ext !== "js") {
        dep += ".proxy.js";
      }
      return new URL(dep, `${window.location.origin}${this.id}`).pathname;
    });
    this.acceptCallbacks.push({
      deps,
      callback,
    });
  }
}

export function createHotContext(id) {
  const normId = id.startsWith("/") ? id : "/" + id;
  const existing = REGISTERED_MODULES[normId] || REGISTERED_MODULES[id];
  if (existing) {
    existing.isLocked = false;
    existing.acceptCallbacks = [];
    return existing;
  }
  const state = new HotModuleState(normId);
  REGISTERED_MODULES[normId] = state;
  REGISTERED_MODULES[id] = state;
  return state;
}

async function applyUpdate(id) {
  const clean = id ? id.split("?")[0] : "";
  const normId = clean.startsWith("/") ? clean : "/" + clean;
  const state = REGISTERED_MODULES[normId] || REGISTERED_MODULES[clean] || REGISTERED_MODULES[id];
  if (!state) {
    return true;
  }
  if (state.isDeclined) {
    return false;
  }

  const acceptCallbacks = [...state.acceptCallbacks];
  const disposeCallbacks = [...state.disposeCallbacks];
  state.disposeCallbacks = [];
  state.data = {};

  disposeCallbacks.forEach((callback) => {
    try {
      callback();
    } catch (e) {
      console.warn("[ESM-HMR] dispose callback error:", e);
    }
  });

  const updateID = Date.now();

  for (const { deps, callback: acceptCallback } of acceptCallbacks) {
    const [module, ...depModules] = await Promise.all([
      import(normId + `?mtime=${updateID}`),
      ...deps.map((d) => {
        const depId = d.startsWith("/") ? d : "/" + d;
        return import(depId + `?mtime=${updateID}`);
      }),
    ]);
    acceptCallback({ module, deps: depModules });
  }

  return true;
}

socket.addEventListener("message", ({ data: _data }) => {
  if (!_data) return;

  const data = JSON.parse(_data);

  if (data.type === "overlay-disabled") {
    if (typeof window !== "undefined") {
      window.__DINOU_DEV_OVERLAY_DISABLED__ = true;
      window.__DINOU_DEV_OVERLAY__?.disable?.();
    }
    return;
  }

  if (data.type === "build-error") {
    if (typeof window !== "undefined" && window.__DINOU_DEV_OVERLAY__?.show) {
      window.__DINOU_DEV_OVERLAY__.show(
        Array.isArray(data.errors) && data.errors.length > 0 ? data.errors : data.error,
      );
    }
    return;
  }

  if (data.type === "build-ok") {
    if (typeof window !== "undefined" && window.__DINOU_DEV_OVERLAY__?.clear) {
      window.__DINOU_DEV_OVERLAY__.clear();
    }
    return;
  }

  if (data.type === "reload") {
    if (typeof window !== "undefined" && window.__DINOU_DEV_OVERLAY__?.clear) {
      window.__DINOU_DEV_OVERLAY__.clear();
    }
    reload();
    return;
  }

  if (data.type === "rsc-update") {
    if (typeof window !== "undefined") {
      window.__DINOU_DEV_OVERLAY__?.clearRuntime?.();
    }
    if (typeof window !== "undefined" && typeof window.__DINOU_ROUTER_REFRESH__ === "function") {
      const refreshLayout = Boolean(
        data.layout ||
          (data.path &&
            (/(?:^|[\\/])layout(?:_functions)?\.[jt]sx?$/i.test(data.path) ||
              /[\\/]@[^\\/]+[\\/]/i.test(data.path) ||
              /\.module\.css$/i.test(data.path)))
      );
      if (typeof window.__DINOU_INVALIDATE_CLIENT_CACHE__ === "function") {
        window.__DINOU_INVALIDATE_CLIENT_CACHE__({
          allPages: true,
          allLayouts: refreshLayout,
        });
      }
      window.__DINOU_ROUTER_REFRESH__({ layout: refreshLayout });
      return;
    }
    reload();
    return;
  }

  if (
    data.type === "style-update" ||
    (data.type === "update" && data.url && (data.url.endsWith(".css") || data.url.includes("styles.css")))
  ) {
    const targetUrl = data.url ? data.url.split("?")[0] : "";
    const applyStyleUpdate = () => {
      const links = document.querySelectorAll('link[rel="stylesheet"]');
      for (const link of links) {
        const rawHref = link.getAttribute("href");
        if (!rawHref) continue;
        const cleanHref = rawHref.split("?")[0];
        if (!targetUrl || cleanHref.endsWith(targetUrl) || targetUrl.endsWith(cleanHref) || cleanHref.includes("styles.css")) {
          const nextUrl = new URL(link.href, window.location.origin);
          nextUrl.searchParams.set("t", String(Date.now()));
          link.href = nextUrl.href;
        }
      }
    };

    if (typeof document !== "undefined" && document.body?.getAttribute("data-hydrated") === "true") {
      applyStyleUpdate();
    } else if (typeof window !== "undefined") {
      let attempts = 0;
      const waitHydration = setInterval(() => {
        attempts++;
        if (document.body?.getAttribute("data-hydrated") === "true" || attempts >= 60) {
          clearInterval(waitHydration);
          applyStyleUpdate();
        }
      }, 50);
    }
    return;
  }

  if (data.type !== "update") {
    return;
  }

  const tRecv = Date.now();
  const isDebug = typeof window !== "undefined" && Boolean(window.__DINOU_DEBUG__);

  if (isDebug) {
    console.log(`⏱️ [BROWSER HMR] Received update for ${data.url} at ${new Date().toTimeString().slice(0, 8)}.${String(Date.now() % 1000).padStart(3, '0')}`);
  }

  applyUpdate(data.url)
    .then((ok) => {
      if (!ok) {
        if (isDebug) console.warn(`⏱️ [BROWSER HMR] applyUpdate returned false, falling back to full reload!`);
        reload();
      } else {
        if (typeof window !== "undefined") {
          window.__DINOU_DEV_OVERLAY__?.clearRuntime?.();
        }
        if (isDebug) {
          console.log(`⏱️ [BROWSER HMR] Fast Refresh finished applying in ${Date.now() - tRecv}ms!`);
        } else {
          console.log(`[ESM-HMR] hot updated: ${data.url}`);
        }
      }
    })
    .catch((err) => {
      console.error(`[ESM-HMR] applyUpdate error:`, err);
      reload();
    });
});

debug("listening for file changes...");
