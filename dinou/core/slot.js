"use client";

import React from "react";

const createContext = React.createContext;
const useContext = React.useContext;
const useMemo = React.useMemo;
const useState = React.useState;
const useEffect = React.useEffect;
const useLayoutEffect = React.useLayoutEffect || React.useEffect;
const startTransition = React.startTransition;
const use = React.use;
const createElement = React.createElement;
const Suspense = React.Suspense;
const Component = typeof React.Component === "function" ? React.Component : class {};

export function flushPendingSsrStreams() {
  if (
    typeof window !== "undefined" &&
    typeof window.$RV === "function" &&
    Array.isArray(window.$RB) &&
    window.$RB.length > 0
  ) {
    try {
      window.$RV(window.$RB);
    } catch (e) {}
  }
}

export function pruneOrphanedSsrStreams() {
  if (typeof window === "undefined" || !Array.isArray(window.$RB)) return;
  const rb = window.$RB;
  for (let i = rb.length - 2; i >= 0; i -= 2) {
    const boundaryTpl = rb[i];
    const hiddenSlot = rb[i + 1];
    const isDetached =
      !boundaryTpl ||
      boundaryTpl.isConnected === false ||
      !boundaryTpl.parentNode;
    if (isDetached) {
      if (hiddenSlot && hiddenSlot.parentNode) {
        hiddenSlot.parentNode.removeChild(hiddenSlot);
      }
      rb.splice(i, 2);
    }
  }
}

export const DinouPageContext =
  typeof globalThis !== "undefined" && globalThis.__DINOU_PAGE_CONTEXT__
    ? globalThis.__DINOU_PAGE_CONTEXT__
    : (typeof createContext === "function"
        ? (typeof globalThis !== "undefined"
            ? (globalThis.__DINOU_PAGE_CONTEXT__ = createContext(null))
            : createContext(null))
        : null);

export function cleanErrorStack(stack) {
  if (!stack || typeof stack !== "string") return "";
  const lines = stack.split("\n");
  const filtered = [];

  for (const line of lines) {
    if (!line.trim().startsWith("at ")) {
      filtered.push(line);
      continue;
    }

    if (
      line.includes("resolveErrorDev") ||
      line.includes("resolveErrorModel") ||
      line.includes("processFullStringRow") ||
      line.includes("processFullBinaryRow") ||
      line.includes("processBinaryChunk") ||
      line.includes("buildFakeCallStack") ||
      line.includes("createFakeFunction") ||
      line.includes("initializeFakeTask") ||
      line.includes("getRootTask") ||
      line.includes("progress (http") ||
      line.includes("__hmr_client__") ||
      (line.includes("http://") && line.includes("/chunk-"))
    ) {
      continue;
    }

    if (
      line.includes("node_modules/@roggc/react-server-dom-esm") ||
      line.includes("node_modules/react-dom") ||
      line.includes("node_modules/react/") ||
      line.includes("node:internal") ||
      line.includes("asyncRenderJSXToClientJSX") ||
      line.includes("renderModelDestructive") ||
      line.includes("renderHtmlStream") ||
      line.includes("pipeRSC")
    ) {
      continue;
    }

    filtered.push(line);
  }

  return (filtered.length > 0 ? filtered : lines).join("\n").trim();
}

export function DefaultDevError({ error }) {
  const isDev = process.env.NODE_ENV !== "production";
  return createElement(
    "div",
    {
      "data-dinou-dev-error-screen": isDev ? "true" : undefined,
      style: {
        fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        padding: "32px",
        maxWidth: "960px",
        margin: "40px auto",
        backgroundColor: "#fff1f2",
        border: "1px solid #fecdd3",
        borderRadius: "12px",
        color: "#9f1239",
        boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.1)",
      },
    },
    createElement(
      "div",
      { style: { display: "flex", alignItems: "center", gap: "10px", marginBottom: "12px" } },
      createElement(
        "span",
        { style: { background: "#e11d48", color: "white", padding: "2px 8px", borderRadius: "9999px", fontSize: "12px", fontWeight: "bold" } },
        isDev ? "Dinou Dev Error" : "Application Error"
      ),
      createElement(
        "h2",
        { style: { margin: 0, fontSize: "1.25rem", fontWeight: 700, color: "#881337" } },
        error?.message || "Unhandled Application Error"
      )
    ),
    isDev && createElement(
      "p",
      { style: { margin: "0 0 16px 0", fontSize: "0.875rem", color: "#9f1239", lineHeight: 1.5 } },
      "An unhandled error occurred during rendering. You can provide a custom error UI by creating an ",
      createElement("code", { style: { background: "#ffe4e6", padding: "2px 6px", borderRadius: "4px", fontWeight: 600 } }, "error.tsx"),
      " file in your route folder."
    ),
    isDev && error?.stack && createElement(
      "pre",
      {
        style: {
          background: "#0f172a",
          color: "#f8fafc",
          padding: "16px",
          borderRadius: "8px",
          overflowX: "auto",
          fontSize: "0.8125rem",
          lineHeight: 1.6,
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
        },
      },
      cleanErrorStack(error.stack)
    )
  );
}

function isSlotNavigationAbortError(err) {
  if (!err) return false;
  if (typeof err === "object" && err.isDinouNavError) return false;
  const name = typeof err === "object" ? String(err.name || "") : "";
  const msg = typeof err === "object" ? String(err.message || "") : String(err);
  return (
    name === "AbortError" ||
    name === "ChunkLoadError" ||
    /^(?:Load failed|Failed to fetch|NetworkError|The operation was aborted|Error in input stream|Connection closed)/i.test(
      msg.trim()
    ) ||
    /(?:Loading (?:CSS )?chunk\s+\S+\s+failed|Importing a module script failed|error loading dynamically imported module|Failed to fetch dynamically imported module)/i.test(
      msg
    ) ||
    /____(?:rsc_[a-z_]+|server_function)____.*due to access control checks/i.test(msg)
  );
}

function SlotErrorRenderer({ error, reset }) {
  const getErrorRSC = typeof globalThis !== "undefined" ? globalThis.__DINOU_GET_ERROR_RSC_PAYLOAD__ : null;
  const isStaticExport =
    typeof window !== "undefined" &&
    Boolean(window.__DINOU_STATIC_EXPORT__ || window.__DINOU_STATIC_EXPORT_UNLOADING__);
  const isAbort = isSlotNavigationAbortError(error);
  const errorPromise = useMemo(() => {
    if (!isStaticExport && !isAbort && typeof getErrorRSC === "function") {
      const route = typeof window !== "undefined" ? window.location.pathname + window.location.search : "";
      return getErrorRSC(route, error);
    }
    return null;
  }, [error, isStaticExport, isAbort]);

  if (isAbort) {
    return null;
  }
  if (!errorPromise) {
    return createElement(DefaultDevError, { error });
  }

  const element = use ? use(errorPromise) : errorPromise;
  if (!element) {
    return createElement(DefaultDevError, { error });
  }

  if (React.isValidElement(element)) {
    if (typeof element.type === "string") {
      return React.cloneElement(element);
    }
    return React.cloneElement(element, { error, reset });
  }

  return element;
}

function SlotErrorCommitNotifier({ children }) {
  useLayoutEffect(() => {
    if (process.env.NODE_ENV !== "production" && typeof window !== "undefined") {
      window.__DINOU_SLOT_ERROR_PENDING__ = false;
      if (typeof window.__DINOU_ON_SLOT_ERROR_COMMITTED__ === "function") {
        window.__DINOU_ON_SLOT_ERROR_COMMITTED__();
      }
    }
  });
  return children;
}

class InnerErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error("[Dinou] Inner Error Boundary caught error:", error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return createElement(
        SlotErrorCommitNotifier,
        null,
        createElement(DefaultDevError, { error: this.state.error }),
      );
    }
    return this.props.children;
  }
}

class SlotErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    if (
      process.env.NODE_ENV !== "production" &&
      typeof window !== "undefined" &&
      !(error && error.isDinouNavError) &&
      !isSlotNavigationAbortError(error)
    ) {
      window.__DINOU_SLOT_ERROR_PENDING__ = true;
    }
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    if (
      (typeof window !== "undefined" && window.__DINOU_STATIC_EXPORT_UNLOADING__) ||
      isSlotNavigationAbortError(error)
    ) {
      return;
    }
    if (error && error.isDinouNavError) {
      console.warn("[Dinou Router] Navigation failed:", error.message);
      return;
    }
    console.error("[Dinou] Page Error caught in Slot:", error, errorInfo);
  }

  componentDidUpdate(prevProps) {
    if (
      this.state.hasError &&
      (prevProps.resetKey !== this.props.resetKey || prevProps.pagePromise !== this.props.pagePromise)
    ) {
      this.setState({ hasError: false, error: null });
    }
  }

  render() {
    if (this.state.hasError) {
      if (
        (typeof window !== "undefined" && window.__DINOU_STATIC_EXPORT_UNLOADING__) ||
        isSlotNavigationAbortError(this.state.error)
      ) {
        return null;
      }
      if (this.state.error && this.state.error.isDinouNavError) {
        const retryNav = () => {
          if (typeof window !== "undefined" && typeof window.__DINOU_CLEAR_ERROR_CACHES__ === "function") {
            window.__DINOU_CLEAR_ERROR_CACHES__();
          }
          this.setState({ hasError: false, error: null }, () => {
            if (typeof window !== "undefined" && typeof window.__DINOU_ROUTER_REFRESH__ === "function") {
              window.__DINOU_ROUTER_REFRESH__({ layout: false });
            }
          });
        };
        return createElement(
          "div",
          {
            "data-dinou-nav-error": "true",
            role: "alert",
            style: {
              fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
              padding: "24px",
              maxWidth: "720px",
              margin: "24px auto",
              backgroundColor: "#fff7ed",
              border: "1px solid #fdba74",
              borderRadius: "10px",
              color: "#9a3412",
            },
          },
          createElement("h2", { style: { margin: "0 0 8px 0", fontSize: "1.125rem" } }, "Navigation Failed"),
          createElement(
            "p",
            { style: { margin: "0 0 16px 0", fontSize: "0.9375rem" } },
            this.state.error?.message || "Network error while loading route."
          ),
          createElement(
            "button",
            {
              type: "button",
              "data-dinou-nav-retry": "true",
              onClick: retryNav,
              style: {
                padding: "8px 16px",
                borderRadius: "6px",
                border: "1px solid #ea580c",
                background: "#ea580c",
                color: "#ffffff",
                cursor: "pointer",
                fontWeight: 600,
              },
            },
            "Retry"
          )
        );
      }
      const reset = () => {
        if (typeof window !== "undefined" && typeof window.__DINOU_CLEAR_ERROR_CACHES__ === "function") {
          window.__DINOU_CLEAR_ERROR_CACHES__();
        }
        this.setState({ hasError: false, error: null }, () => {
          if (typeof window !== "undefined" && typeof window.__DINOU_ROUTER_REFRESH__ === "function") {
            window.__DINOU_ROUTER_REFRESH__({ layout: true });
          }
        });
      };
      return createElement(
        InnerErrorBoundary,
        null,
        createElement(
          Suspense,
          { fallback: null },
          createElement(
            SlotErrorCommitNotifier,
            null,
            createElement(SlotErrorRenderer, { error: this.state.error, reset }),
          ),
        ),
      );
    }
    return this.props.children;
  }
}

export function DinouErrorResetWrapper({ children, reset: parentReset, error: parentError }) {
  const defaultReset = () => {
    if (typeof window !== "undefined") {
      if (typeof window.__DINOU_CLEAR_ERROR_CACHES__ === "function") {
        window.__DINOU_CLEAR_ERROR_CACHES__();
      }
      if (typeof window.__DINOU_ROUTER_REFRESH__ === "function") {
        window.__DINOU_ROUTER_REFRESH__({ layout: true });
        return;
      }
      window.location.reload();
    }
  };
  const effectiveReset = typeof parentReset === "function" ? parentReset : defaultReset;
  if (React.isValidElement(children) && typeof children.type !== "string") {
    const patch = {};
    if (children.props?.reset === undefined) {
      patch.reset = effectiveReset;
    }
    if (parentError !== undefined) {
      patch.error = parentError;
    }
    if (Object.keys(patch).length > 0) {
      return React.cloneElement(children, patch);
    }
  }
  return children;
}

function PageConsumer({ pagePromise, pageElement }) {
  if (typeof useLayoutEffect === "function" && typeof window !== "undefined") {
    useLayoutEffect(() => {
      pruneOrphanedSsrStreams();
      if (
        typeof document !== "undefined" &&
        document.body &&
        document.body.getAttribute("data-hydrated") !== "true"
      ) {
        document.body.setAttribute("data-hydrated", "true");
      }
    });
  }
  if (pageElement !== undefined) {
    return pageElement;
  }
  if (pagePromise && pagePromise.status === "rejected") {
    throw pagePromise.reason;
  }
  return use ? use(pagePromise) : pagePromise;
}

export function DinouPageSlot() {
  const fallbackContext =
    typeof globalThis !== "undefined" ? globalThis.__DINOU_SSR_SLOT_CONTEXT__ : null;
  const slotContext =
    typeof useContext === "function" && DinouPageContext
      ? useContext(DinouPageContext) || fallbackContext
      : fallbackContext;
  if (!slotContext) {
    return null;
  }
  const pageElement =
    slotContext && slotContext.pageElement !== undefined
      ? slotContext.pageElement
      : undefined;
  const pagePromise =
    slotContext && slotContext.pagePromise !== undefined
      ? slotContext.pagePromise
      : slotContext;
  const resetKey =
    slotContext && slotContext.resetKey !== undefined
      ? slotContext.resetKey
      : pagePromise;

  return createElement(
    SlotErrorBoundary,
    { resetKey, pagePromise },
    createElement(PageConsumer, { pagePromise, pageElement })
  );
}

const slotOverrideCache =
  typeof globalThis !== "undefined"
    ? (globalThis.__DINOU_SLOT_OVERRIDE_CACHE__ =
        globalThis.__DINOU_SLOT_OVERRIDE_CACHE__ || new Map())
    : new Map();

const knownClientSlots =
  typeof globalThis !== "undefined"
    ? (globalThis.__DINOU_KNOWN_CLIENT_SLOTS__ =
        globalThis.__DINOU_KNOWN_CLIENT_SLOTS__ || new Map())
    : new Map();

const mountedClientSlots =
  typeof globalThis !== "undefined"
    ? (globalThis.__DINOU_MOUNTED_CLIENT_SLOTS__ =
        globalThis.__DINOU_MOUNTED_CLIENT_SLOTS__ || new Set())
    : new Set();

const SlotRenderBatchContext =
  typeof globalThis !== "undefined"
    ? (globalThis.__DINOU_SLOT_BATCH_CONTEXT__ =
        globalThis.__DINOU_SLOT_BATCH_CONTEXT__ ||
        (typeof createContext === "function" ? createContext(0) : null))
    : typeof createContext === "function"
    ? createContext(0)
    : null;

const DEFAULT_MAX_CLIENT_SLOT_CACHE_ENTRIES = 50;

function getMaxClientSlotCacheEntries() {
  if (typeof window !== "undefined") {
    const customSlotCap = Number(window.__DINOU_MAX_CLIENT_SLOT_CACHE_ENTRIES__);
    if (Number.isFinite(customSlotCap) && customSlotCap > 0) {
      return Math.floor(customSlotCap);
    }
    const customGlobalCap = Number(window.__DINOU_MAX_CLIENT_CACHE_ENTRIES__);
    if (Number.isFinite(customGlobalCap) && customGlobalCap > 0) {
      return Math.floor(customGlobalCap);
    }
  }
  return DEFAULT_MAX_CLIENT_SLOT_CACHE_ENTRIES;
}

function clearOverrideEntryRefs(overrideEntry) {
  if (!overrideEntry || typeof overrideEntry !== "object") return;
  overrideEntry.baseChildren = null;
  if (overrideEntry.baseChildrenSet instanceof Set) {
    overrideEntry.baseChildrenSet.clear();
  }
  overrideEntry.content = null;
}

function evictUnmountedClientSlots(protectedId = null) {
  const maxEntries = getMaxClientSlotCacheEntries();
  if (knownClientSlots.size > maxEntries) {
    for (const [slotId, entry] of knownClientSlots.entries()) {
      if (knownClientSlots.size <= maxEntries) break;
      if (slotId === protectedId) continue;
      const hasMountedSubs =
        entry && entry.subscribers instanceof Set && entry.subscribers.size > 0;
      if (hasMountedSubs || mountedClientSlots.has(slotId) || entry?.pendingPromise) {
        continue;
      }
      if (entry) {
        entry.baseChildren = null;
      }
      knownClientSlots.delete(slotId);
      const ov = slotOverrideCache.get(slotId);
      if (ov) {
        clearOverrideEntryRefs(ov);
        slotOverrideCache.delete(slotId);
      }
    }
  }
  if (slotOverrideCache.size > maxEntries) {
    for (const [slotId, ov] of slotOverrideCache.entries()) {
      if (slotOverrideCache.size <= maxEntries) break;
      if (slotId === protectedId || mountedClientSlots.has(slotId)) continue;
      const known = knownClientSlots.get(slotId);
      if (known && known.subscribers instanceof Set && known.subscribers.size > 0) {
        continue;
      }
      clearOverrideEntryRefs(ov);
      slotOverrideCache.delete(slotId);
    }
  }
}

function setBoundedSlotOverride(slotId, value) {
  if (slotOverrideCache.has(slotId)) {
    slotOverrideCache.delete(slotId);
  }
  slotOverrideCache.set(slotId, value);
  evictUnmountedClientSlots(slotId);
}

function ensureKnownSlotEntry(id, tags, children) {
  let entry = knownClientSlots.get(id);
  if (!entry) {
    entry = {
      id,
      tags: Array.isArray(tags) ? tags : [],
      baseChildren: children,
      routePath: typeof window !== "undefined" ? window.location.pathname : "/",
      unmounted: false,
      pendingPromise: null,
      pendingReqId: 0,
      pendingBatchId: 0,
      latestReqId: 0,
      subscribers: new Set(),
    };
    knownClientSlots.set(id, entry);
  } else {
    // Refresh LRU order on access
    knownClientSlots.delete(id);
    knownClientSlots.set(id, entry);
    if (!(entry.subscribers instanceof Set)) {
      entry.subscribers = new Set();
    }
    if (Array.isArray(tags) && tags.length > 0) {
      entry.tags = Array.from(new Set([...(entry.tags || []), ...tags]));
    }
    entry.baseChildren = children;
  }
  evictUnmountedClientSlots(id);
  return entry;
}

function getSlotOverrideForChildren(id, children, ancestorBatchId = 0) {
  const cachedOverride = slotOverrideCache.get(id);
  if (!cachedOverride || cachedOverride.content === null) return null;
  if (cachedOverride.baseChildrenSet instanceof Set) {
    if (cachedOverride.baseChildrenSet.has(children)) {
      return cachedOverride;
    }
    if (ancestorBatchId > 0 && cachedOverride.batchId === ancestorBatchId) {
      cachedOverride.baseChildrenSet.add(children);
      return cachedOverride;
    }
    return null;
  }
  if (cachedOverride.baseChildren === children) {
    return cachedOverride;
  }
  if (ancestorBatchId > 0 && cachedOverride.batchId === ancestorBatchId) {
    cachedOverride.baseChildrenSet = new Set([cachedOverride.baseChildren, children]);
    return cachedOverride;
  }
  return null;
}

if (
  typeof window !== "undefined" &&
  !window.__DINOU_SLOT_REFRESH_DISPATCHER_INSTALLED__
) {
  window.__DINOU_SLOT_REFRESH_DISPATCHER_INSTALLED__ = true;
  window.addEventListener("dinou:refresh-slot", (e) => {
    if (window.__DINOU_STATIC_EXPORT__ || window.__DINOU_STATIC_EXPORT_UNLOADING__) {
      return;
    }
    const targetId = e?.detail?.id;
    const options = e?.detail?.options;
    if (typeof window.__DINOU_FETCH_SLOT__ !== "function") return;

    const batchId =
      typeof globalThis !== "undefined"
        ? (globalThis.__DINOU_SLOT_BATCH_SEQ__ =
            (globalThis.__DINOU_SLOT_BATCH_SEQ__ || 0) + 1)
        : 1;

    for (const [slotId, entry] of knownClientSlots.entries()) {
      const matchesTag =
        Array.isArray(entry.tags) && targetId && entry.tags.includes(targetId);
      if (!e || !e.detail || targetId === slotId || targetId === "*" || matchesTag) {
        const hasMountedSubscribers =
          entry.subscribers instanceof Set && entry.subscribers.size > 0;
        if (
          targetId === "*" &&
          !hasMountedSubscribers &&
          (entry.unmounted ||
            (entry.routePath && entry.routePath !== window.location.pathname))
        ) {
          continue;
        }
        const fetchOpts = hasMountedSubscribers
          ? options
          : {
              ...(options || {}),
              currentPath: entry.routePath || window.location.pathname,
            };
        const promise = window.__DINOU_FETCH_SLOT__(slotId, fetchOpts);
        const reqId = (entry.latestReqId || 0) + 1;
        entry.latestReqId = reqId;

        const commitResolved = (resolved) => {
          flushPendingSsrStreams();
          const baseChildrenSet = new Set();
          if (entry.subscribers instanceof Set && entry.subscribers.size > 0) {
            for (const sub of entry.subscribers) {
              try {
                baseChildrenSet.add(sub.getBase());
              } catch (err) {}
            }
          } else {
            baseChildrenSet.add(entry.baseChildren);
          }
          setBoundedSlotOverride(slotId, {
            baseChildren: entry.baseChildren,
            baseChildrenSet,
            content: resolved,
            batchId,
          });
          if (entry.subscribers instanceof Set && entry.subscribers.size > 0) {
            for (const sub of Array.from(entry.subscribers)) {
              try {
                sub.apply(resolved, batchId);
              } catch (err) {}
            }
          }
        };

        if (promise && typeof promise.then === "function") {
          entry.pendingPromise = promise;
          entry.pendingReqId = reqId;
          entry.pendingBatchId = batchId;
          const settledPromise = promise.then(
            (resolved) => {
              if (entry.latestReqId !== reqId) {
                return;
              }
              if (entry.pendingPromise === promise) {
                entry.pendingPromise = null;
              }
              commitResolved(resolved);
            },
            (err) => {
              if (entry.pendingPromise === promise) {
                entry.pendingPromise = null;
              }
              if (hasMountedSubscribers) {
                console.error(`[Dinou] Failed to refresh slot "${slotId}":`, err);
              }
            }
          );
          if (Array.isArray(e?.detail?.promises)) {
            e.detail.promises.push(settledPromise);
          }
        } else if (promise) {
          entry.pendingPromise = null;
          commitResolved(promise);
        }
      }
    }
  });
}

export function DinouCacheSlotBoundary({ id, tags, children }) {
  if (typeof useState !== "function") {
    return children;
  }
  const isBrowser = typeof window !== "undefined";
  const ancestorBatchId =
    SlotRenderBatchContext && typeof useContext === "function"
      ? useContext(SlotRenderBatchContext)
      : 0;
  const initialOverride = isBrowser
    ? getSlotOverrideForChildren(id, children, ancestorBatchId)
    : null;

  const [override, setOverride] = useState({
    baseChildren: children,
    content: initialOverride ? initialOverride.content : null,
    batchId: initialOverride ? initialOverride.batchId || 0 : 0,
  });
  const childrenRef =
    typeof React.useRef === "function" ? React.useRef(children) : { current: children };
  childrenRef.current = children;

  if (isBrowser) {
    ensureKnownSlotEntry(id, tags, children);
  }

  if (typeof useLayoutEffect === "function" && isBrowser) {
    useLayoutEffect(() => {
      if (override.content !== null) {
        pruneOrphanedSsrStreams();
      }
    }, [override.content]);
  }

  const tagsKey = Array.isArray(tags) ? tags.join("\0") : "";

  useEffect(() => {
    const applyResolved = (resolved, resolvedBatchId = 0) => {
      const baseRef = childrenRef.current;
      const applyFn = () => {
        setOverride({
          baseChildren: baseRef,
          content: resolved,
          batchId: resolvedBatchId,
        });
      };
      if (typeof startTransition === "function") {
        startTransition(applyFn);
      } else {
        applyFn();
      }
    };

    const entry = ensureKnownSlotEntry(id, tags, childrenRef.current);
    const subscriber = {
      apply: applyResolved,
      getBase: () => childrenRef.current,
    };
    entry.subscribers.add(subscriber);
    entry.unmounted = false;
    if (typeof window !== "undefined") {
      entry.routePath = window.location.pathname;
    }
    mountedClientSlots.add(id);

    if (entry.pendingPromise) {
      const pending = entry.pendingPromise;
      const pendingReqId = entry.pendingReqId;
      const pendingBatchId = entry.pendingBatchId || 0;
      pending.then(
        (resolved) => {
          if (entry.latestReqId !== pendingReqId) {
            return;
          }
          if (entry.pendingPromise === pending) {
            entry.pendingPromise = null;
          }
          const curCache = slotOverrideCache.get(id);
          if (curCache && curCache.baseChildrenSet instanceof Set) {
            curCache.baseChildrenSet.add(childrenRef.current);
          }
          applyResolved(resolved, pendingBatchId);
        },
        () => {}
      );
    }

    const latestCached = getSlotOverrideForChildren(id, childrenRef.current, ancestorBatchId);
    if (latestCached && latestCached.content !== null) {
      setOverride((prev) =>
        prev.content === latestCached.content && prev.baseChildren === childrenRef.current
          ? prev
          : {
              baseChildren: childrenRef.current,
              content: latestCached.content,
              batchId: latestCached.batchId || 0,
            }
      );
    }

    return () => {
      entry.subscribers.delete(subscriber);
      if (entry.subscribers.size === 0) {
        mountedClientSlots.delete(id);
        entry.unmounted = true;
        evictUnmountedClientSlots();
      }
    };
  }, [id, tagsKey]);

  const wrapWithBatch = (content, batchId) => {
    if (SlotRenderBatchContext) {
      return createElement(
        SlotRenderBatchContext.Provider,
        { value: batchId || ancestorBatchId || 0 },
        content
      );
    }
    return content;
  };

  if (isBrowser) {
    const latestCached = getSlotOverrideForChildren(id, children, ancestorBatchId);
    if (latestCached && latestCached.content !== null) {
      return wrapWithBatch(latestCached.content, latestCached.batchId || 0);
    }
  }
  if (override.content !== null && override.baseChildren === children) {
    return wrapWithBatch(override.content, override.batchId || 0);
  }
  return wrapWithBatch(children, 0);
}

export default DinouPageSlot;
