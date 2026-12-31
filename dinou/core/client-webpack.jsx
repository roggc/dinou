// dinou/core/client-webpack.jsx
if (typeof window !== "undefined") {
  if (!window.$RefreshReg$) window.$RefreshReg$ = () => { };
  if (!window.$RefreshSig$) window.$RefreshSig$ = () => (type) => type;
}
import {
  use,
  useRef,
  useState,
  useEffect,
  useTransition,
  useLayoutEffect,
  useMemo,
  useCallback,
  Component,
  createElement,
  StrictMode,
} from "react";
import { createFromFetch } from "react-server-dom-webpack/client";
import { hydrateRoot } from "react-dom/client";
import { RouterContext } from "./navigation.js";
import { resolveUrl, isExternalUrl } from "./navigation-utils.js";
import {
  markTentativeUnload,
  registerConfirmedUnloadHook,
} from "./unload-guard.js";
import { createServerFunctionProxy } from "./server-function-proxy-webpack.js";
import {
  DinouPageContext,
  DinouPageSlot,
  cleanErrorStack,
  flushPendingSsrStreams,
  pruneOrphanedSsrStreams,
} from "./slot.js";
import { DINOU_LAYOUTS } from "dinou/generated-layouts";

// ====================================================================
// 1. GLOBAL STATE (Outside the component)
// ====================================================================
const MAX_CLIENT_PAGE_CACHE_ENTRIES = 50;
const MAX_CLIENT_LAYOUT_CACHE_ENTRIES = 50;
const MAX_CLIENT_SCROLL_CACHE_ENTRIES = 100;

const pageCache = new Map();
const layoutCache = new Map();
const scrollCache = new Map();
if (typeof window !== "undefined") {
  window.__DINOU_PAGE_CACHE__ = pageCache;
  window.__DINOU_LAYOUT_CACHE__ = layoutCache;
  if (!Array.isArray(window.__DINOU_LAYOUTS__)) {
    window.__DINOU_LAYOUTS__ = DINOU_LAYOUTS;
  }
  window.__DINOU_SCROLL_CACHE__ = scrollCache;
}

const getMaxClientCacheEntries = (defaultMax) => {
  if (typeof window !== "undefined") {
    const custom = Number(window.__DINOU_MAX_CLIENT_CACHE_ENTRIES__);
    if (Number.isFinite(custom) && custom > 0) {
      return Math.floor(custom);
    }
  }
  return defaultMax;
};

const getCurrentRoute = () => window.location.pathname + window.location.search;

const getBoundedCacheEntry = (cache, key) => {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key);
  cache.delete(key);
  cache.set(key, value);
  return value;
};

const setBoundedPageCache = (key, value) => {
  if (pageCache.has(key)) {
    pageCache.delete(key);
  }
  pageCache.set(key, value);
  const maxEntries = getMaxClientCacheEntries(MAX_CLIENT_PAGE_CACHE_ENTRIES);
  if (pageCache.size <= maxEntries) return;
  const activeRoute = typeof window !== "undefined" ? getCurrentRoute() : "";
  for (const existingKey of pageCache.keys()) {
    if (pageCache.size <= maxEntries) break;
    if (existingKey === key || existingKey === activeRoute) continue;
    pageCache.delete(existingKey);
    erroredPageCacheKeys.delete(existingKey);
    volatilePageCacheKeys.delete(existingKey);
    pageCacheExpiresAt.delete(existingKey);
  }
};

const setBoundedLayoutCache = (key, value) => {
  if (layoutCache.has(key)) {
    layoutCache.delete(key);
  }
  layoutCache.set(key, value);
  const maxEntries = getMaxClientCacheEntries(MAX_CLIENT_LAYOUT_CACHE_ENTRIES);
  if (layoutCache.size <= maxEntries) return;
  let activeLayoutCacheKey = null;
  if (typeof window !== "undefined") {
    const activeLKey = resolveEffectiveLayoutKey(window.location.pathname);
    activeLayoutCacheKey = activeLKey
      ? isStaticExportMode()
        ? activeLKey
        : `${activeLKey}${window.location.search || ""}`
      : null;
  }
  for (const existingKey of layoutCache.keys()) {
    if (layoutCache.size <= maxEntries) break;
    if (existingKey === key || existingKey === activeLayoutCacheKey) continue;
    layoutCache.delete(existingKey);
    erroredLayoutCacheKeys.delete(existingKey);
    volatileLayoutCacheKeys.delete(existingKey);
    layoutCacheExpiresAt.delete(existingKey);
  }
};

const setBoundedScrollCache = (key, value) => {
  if (scrollCache.has(key)) {
    scrollCache.delete(key);
  }
  scrollCache.set(key, value);
  const maxEntries = MAX_CLIENT_SCROLL_CACHE_ENTRIES;
  while (scrollCache.size > maxEntries) {
    const oldestKey = scrollCache.keys().next().value;
    if (oldestKey === undefined || oldestKey === key) break;
    scrollCache.delete(oldestKey);
  }
};

const scrollToCurrentHash = (rawHash = typeof window !== "undefined" ? window.location.hash : "") => {
  if (!rawHash) return false;
  try {
    const id = decodeURIComponent(rawHash.replace("#", ""));
    const element = document.getElementById(id) || document.getElementsByName(id)[0];
    if (element) {
      element.scrollIntoView({ behavior: "auto" });
      return true;
    }
  } catch (e) {
    const id = rawHash.replace("#", "");
    const element = document.getElementById(id) || document.getElementsByName(id)[0];
    if (element) {
      element.scrollIntoView({ behavior: "auto" });
      return true;
    }
  }
  return false;
};

let activeNavSeq = 0;
let activeNavController = null;
const activeNavCacheEntries = new Set();
let scrollHistorySeq = 0;
let cancelActiveHashScroll = null;

const getOrInitHistoryScrollKey = () => {
  if (typeof window === "undefined") return "h0";
  const st = window.history && window.history.state;
  if (st && typeof st === "object" && typeof st.__dinouScrollKey === "string") {
    return st.__dinouScrollKey;
  }
  return "h0";
};

const beginClientNavigation = () => {
  activeNavSeq += 1;
  if (cancelActiveHashScroll) {
    cancelActiveHashScroll();
    cancelActiveHashScroll = null;
  }
  if (activeNavCacheEntries.size > 0) {
    for (const entry of activeNavCacheEntries) {
      if (entry.cache.get(entry.key) === entry.promise) {
        entry.cache.delete(entry.key);
      }
    }
    activeNavCacheEntries.clear();
  }
  if (activeNavController) {
    const prev = activeNavController;
    activeNavController = null;
    try {
      prev.abort();
    } catch {}
  }
  activeNavController =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  return { navSeq: activeNavSeq, controller: activeNavController };
};

const scheduleHashScroll = (rawHash, timeoutMs = 10000) => {
  if (cancelActiveHashScroll) {
    cancelActiveHashScroll();
    cancelActiveHashScroll = null;
  }
  const hash = rawHash || (typeof window !== "undefined" ? window.location.hash : "");
  if (!hash || typeof document === "undefined") return () => {};
  if (scrollToCurrentHash(hash)) return () => {};

  let done = false;
  let observer = null;
  let timer = null;
  let poll = null;

  const cleanup = () => {
    if (done) return;
    done = true;
    if (observer) {
      try {
        observer.disconnect();
      } catch {}
      observer = null;
    }
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (poll) {
      clearInterval(poll);
      poll = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("wheel", cleanup);
      window.removeEventListener("touchstart", cleanup);
    }
    if (cancelActiveHashScroll === cleanup) {
      cancelActiveHashScroll = null;
    }
  };

  const tryScroll = () => {
    if (done) return true;
    if (scrollToCurrentHash(hash)) {
      cleanup();
      return true;
    }
    return false;
  };

  if (typeof window !== "undefined") {
    window.addEventListener("wheel", cleanup, { passive: true, once: true });
    window.addEventListener("touchstart", cleanup, { passive: true, once: true });
  }
  if (typeof MutationObserver !== "undefined" && document.body) {
    observer = new MutationObserver(() => {
      tryScroll();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["id", "name"],
    });
  }
  poll = setInterval(tryScroll, 100);
  timer = setTimeout(cleanup, timeoutMs);
  cancelActiveHashScroll = cleanup;
  return cleanup;
};

// ====================================================================
// 2. PURE HELPERS
// ====================================================================

const safeDecodeSeg = (val) => {
  try {
    return val ? decodeURIComponent(val) : val;
  } catch (e) {
    return val;
  }
};

const isRouterSyntaxSeg = (rawSeg) => {
  const seg = safeDecodeSeg(rawSeg);
  return Boolean(
    seg &&
      ((seg.startsWith("(") && seg.endsWith(")")) ||
        (seg.startsWith("[") && seg.endsWith("]")) ||
        seg.startsWith("@") ||
        seg.startsWith("_"))
  );
};

const matchRoutePattern = (pSegs, uSegs, pIdx = 0, uIdx = 0, captures = null) => {
  if (pIdx === pSegs.length) return uIdx === uSegs.length;
  const p = pSegs[pIdx];
  if (p.startsWith("[[...") && p.endsWith("]]")) {
    if (pIdx === pSegs.length - 1) {
      if (uIdx <= uSegs.length) {
        if (captures) captures[pIdx] = uSegs.slice(uIdx);
        return true;
      }
      return false;
    }
    for (let k = uIdx; k <= uSegs.length; k++) {
      if (captures) captures[pIdx] = uSegs.slice(uIdx, k);
      if (matchRoutePattern(pSegs, uSegs, pIdx + 1, k, captures)) return true;
    }
    return false;
  }
  if (p.startsWith("[...") && p.endsWith("]")) {
    if (uIdx >= uSegs.length) return false;
    if (pIdx === pSegs.length - 1) {
      if (captures) captures[pIdx] = uSegs.slice(uIdx);
      return true;
    }
    for (let k = uIdx + 1; k <= uSegs.length; k++) {
      if (captures) captures[pIdx] = uSegs.slice(uIdx, k);
      if (matchRoutePattern(pSegs, uSegs, pIdx + 1, k, captures)) return true;
    }
    return false;
  }
  if (p.startsWith("[[") && p.endsWith("]]")) {
    if (uIdx < uSegs.length) {
      if (captures) captures[pIdx] = [uSegs[uIdx]];
      if (matchRoutePattern(pSegs, uSegs, pIdx + 1, uIdx + 1, captures)) {
        return true;
      }
    }
    if (captures) captures[pIdx] = [];
    return matchRoutePattern(pSegs, uSegs, pIdx + 1, uIdx, captures);
  }
  if (p.startsWith("[") && p.endsWith("]")) {
    if (uIdx >= uSegs.length) return false;
    if (captures) captures[pIdx] = [uSegs[uIdx]];
    return matchRoutePattern(pSegs, uSegs, pIdx + 1, uIdx + 1, captures);
  }
  if (uIdx >= uSegs.length || isRouterSyntaxSeg(uSegs[uIdx])) {
    return false;
  }
  if (uSegs[uIdx] !== p && safeDecodeSeg(uSegs[uIdx]) !== p) {
    return false;
  }
  if (captures) captures[pIdx] = [uSegs[uIdx]];
  return matchRoutePattern(pSegs, uSegs, pIdx + 1, uIdx + 1, captures);
};

// Helper to determine active layout folder for a pathname
const getLayoutKey = (pathname) => {
  const rawLayouts =
    (typeof window !== "undefined" &&
      Array.isArray(window.__DINOU_LAYOUTS__) &&
      window.__DINOU_LAYOUTS__) ||
    DINOU_LAYOUTS ||
    ["", "docs"];
  const pageRules = rawLayouts.filter((l) => typeof l === "string" && l.startsWith("="));
  const layouts = rawLayouts.filter(
    (l) => typeof l === "string" && !l.startsWith("!") && !l.startsWith("=")
  );
  const noLayouts = rawLayouts
    .filter((l) => typeof l === "string" && l.startsWith("!"))
    .map((l) => l.slice(1));
  const cleanPath0 = pathname.split("?")[0].split("#")[0];
  const segments0 = cleanPath0.split("/").filter(Boolean);

  for (const rule of pageRules) {
    const colonIdx = rule.lastIndexOf(":");
    if (colonIdx === -1) continue;
    const pattern = rule.slice(1, colonIdx);
    const spec = rule.slice(colonIdx + 1);
    const pSegs = pattern ? pattern.split("/").filter(Boolean) : [];
    const captures = [];
    if (matchRoutePattern(pSegs, segments0, 0, 0, captures)) {
      if (spec === "-1") return null;
      if (spec.startsWith("~")) {
        const tplSegs = spec.slice(1).split("/").filter(Boolean);
        const outSegs = [];
        let pCursor = 0;
        for (const seg of tplSegs) {
          if (seg.startsWith("(") && seg.endsWith(")")) {
            outSegs.push(seg);
          } else {
            const matched = captures[pCursor++] || [];
            if (matched.length > 0) {
              for (const m of matched) outSegs.push(m);
            } else {
              outSegs.push(seg);
            }
          }
        }
        return outSegs.length === 0 ? "/" : "/" + outSegs.join("/");
      }
      if (spec.startsWith("*-")) {
        const trailing = Number(spec.slice(2)) || 0;
        const take = Math.max(0, segments0.length - trailing);
        return take === 0 ? "/" : "/" + segments0.slice(0, take).join("/");
      }
      const depth = Number(spec);
      if (depth <= 0) return "/";
      return "/" + segments0.slice(0, depth).join("/");
    }
  }

  const fullCandidate = segments0.join("/");
  if (
    noLayouts.includes(fullCandidate) ||
    noLayouts.some((nl) => {
      const lSegs = nl
        .split("/")
        .filter(Boolean)
        .filter((seg) => !(seg.startsWith("(") && seg.endsWith(")")));
      if (lSegs.length !== segments0.length) return false;
      return lSegs.every((seg, idx) => {
        if (seg.startsWith("[") && seg.endsWith("]")) return true;
        return seg === segments0[idx];
      });
    })
  ) {
    return null;
  }
  const cleanPath = pathname.split("?")[0].split("#")[0];
  const segments = cleanPath.split("/").filter(Boolean);

  for (let i = segments.length; i >= 1; i--) {
    const candidateSegments = segments.slice(0, i);
    const candidate = candidateSegments.join("/");
    if (layouts.includes(candidate)) {
      return "/" + candidate;
    }
    const dynamicMatch = layouts.find((l) => {
      const lSegs = l
        .split("/")
        .filter(Boolean)
        .filter((seg) => !(seg.startsWith("(") && seg.endsWith(")")));
      if (lSegs.length !== candidateSegments.length) return false;
      return lSegs.every((seg, idx) => {
        if (seg.startsWith("[") && seg.endsWith("]")) return true;
        return seg === candidateSegments[idx];
      });
    });
    if (dynamicMatch) {
      return "/" + candidate;
    }
  }
  if (
    layouts.includes("") ||
    layouts.includes("/") ||
    layouts.some(
      (l) =>
        l
          .split("/")
          .filter(Boolean)
          .filter((s) => !(s.startsWith("(") && s.endsWith(")"))).length === 0
    )
  ) {
    return "/";
  }
  return null;
};

// Helper to detect if we only change the hash on the same page
const isHashChangeOnly = (finalPath) => {
  const targetUrl = new URL(finalPath, window.location.origin);
  const normalize = (p) =>
    p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;

  const targetPath = normalize(targetUrl.pathname);
  const currentPath = normalize(window.location.pathname);

  return (
    targetPath + targetUrl.search === currentPath + window.location.search &&
    targetUrl.hash !== ""
  );
};

const consumeInlineRscResponse = (kind) => {
  if (typeof window === "undefined" || !window.__DINOU_INLINE_RSC__) {
    return null;
  }
  const consumedFlag = `__DINOU_RSC_${kind}_CONSUMED__`;
  if (window[consumedFlag]) {
    return null;
  }
  window[consumedFlag] = true;

  const arrName = `__DINOU_RSC_${kind}__`;
  const doneName = `__DINOU_RSC_${kind}_DONE__`;
  const pushFnName = `__DINOU_RSC_${kind}_PUSH__`;
  const closeFnName = `__DINOU_RSC_${kind}_CLOSE__`;

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      const existing = window[arrName];
      if (Array.isArray(existing)) {
        for (const chunk of existing) {
          if (chunk) controller.enqueue(encoder.encode(chunk));
        }
        existing.length = 0;
      }
      if (window[doneName]) {
        closed = true;
        controller.close();
        return;
      }
      window[pushFnName] = (chunk) => {
        if (closed || !chunk) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch (e) {}
      };
      window[closeFnName] = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch (e) {}
      };
      if (document.readyState === "complete" && !window[doneName]) {
        setTimeout(() => {
          if (!closed && !isStaticExportUnloading()) {
            closed = true;
            try {
              controller.close();
            } catch (e) {}
          }
        }, 0);
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/x-component" },
  });
};

const isStaticExportMode = () =>
  typeof window !== "undefined" && Boolean(window.__DINOU_STATIC_EXPORT__);

const isNavigationAbortError = (err) => {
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
};

const activeClientFetchControllers = new Set();

const abortAwareFetch = (url, init = {}, navSignal = null) => {
  if (isStaticExportUnloading()) {
    return new Promise(() => {});
  }
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  let onNavAbort = null;
  if (controller) {
    activeClientFetchControllers.add(controller);
    if (navSignal) {
      if (navSignal.aborted) {
        try {
          controller.abort();
        } catch {}
      } else {
        onNavAbort = () => {
          try {
            controller.abort();
          } catch {}
        };
        navSignal.addEventListener("abort", onNavAbort, { once: true });
      }
    }
  }
  return fetch(url, {
    ...init,
    signal: controller ? controller.signal : init.signal,
  }).finally(() => {
    if (navSignal && onNavAbort) {
      try {
        navSignal.removeEventListener("abort", onNavAbort);
      } catch {}
    }
    if (controller) {
      activeClientFetchControllers.delete(controller);
    }
  });
};

if (typeof window !== "undefined") {
  const abortActiveClientFetches = () => {
    for (const controller of activeClientFetchControllers) {
      try {
        controller.abort();
      } catch {}
    }
    activeClientFetchControllers.clear();
  };
  // Abort active client RSC fetches ONLY on confirmed `pagehide` (never on
  // cancellable `beforeunload`, so cancelling a reload does not kill in-flight
  // requests or permanently deadlock the document).
  registerConfirmedUnloadHook(abortActiveClientFetches);
  window.addEventListener("unhandledrejection", (event) => {
    if (isStaticExportUnloading() || isNavigationAbortError(event?.reason)) {
      event.preventDefault();
    }
  });
  window.addEventListener("error", (event) => {
    if (
      isStaticExportUnloading() ||
      isNavigationAbortError(event?.error || event?.message)
    ) {
      event.preventDefault();
    }
  });
  // Detect pre-hydration native <a href> hard navigations (before Router's useEffect
  // attaches soft-navigation click handling) so WebKit does not abort in-flight PPR
  // streams into spurious /____rsc_payload_error____ fetches before beforeunload fires.
  window.addEventListener("click", (e) => {
    if (e.defaultPrevented || window.__DINOU_ROUTER_NAVIGATE__) return;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const target = e.target;
    const anchor = target && typeof target.closest === "function" ? target.closest("a") : null;
    if (!anchor || (anchor.target && anchor.target !== "_self") || anchor.hasAttribute("download")) {
      return;
    }
    const href = anchor.getAttribute("href");
    if (!href || /^(?:mailto:|tel:|javascript:|#)/i.test(href.trim())) return;
    const finalPath = resolveUrl(href, window.location.pathname);
    if (!isExternalUrl(finalPath) && isHashChangeOnly(finalPath)) return;
    markTentativeUnload("click");
    abortActiveClientFetches();
  });
}

const isStaticExportUnloading = () =>
  typeof window !== "undefined" && Boolean(window.__DINOU_STATIC_EXPORT_UNLOADING__);

// Static-export .rsc payloads are pre-rendered static files (not streaming SSR).
// Buffer the body into an in-memory ArrayBuffer before handing a Response to
// createFromFetch so that triggering window.location.replace() on a non-RSC
// fallback cannot abort an in-flight network ReadableStream (e.g. Firefox's
// "Error in input stream") inside React Flight's stream reader.
const bufferStaticExportResponse = (res) => {
  if (isStaticExportUnloading()) {
    return new Promise(() => {});
  }
  if (res && res.__dinouBuffered) {
    return res;
  }
  return res.arrayBuffer().then(
    (buf) => {
      if (isStaticExportUnloading()) {
        return new Promise(() => {});
      }
      return new Response(buf, {
        status: res.status,
        statusText: res.statusText,
        headers: {
          "Content-Type": res.headers.get("content-type") || "text/x-component",
        },
      });
    },
    (err) => {
      if (isStaticExportUnloading()) {
        return new Promise(() => {});
      }
      throw err;
    }
  );
};

const buildStaticExportRscUrl = (rawRouteOrKey, fileName) => {
  const withoutHash = String(rawRouteOrKey || "/").split("#")[0];
  const qIdx = withoutHash.indexOf("?");
  const rawPathname = qIdx === -1 ? withoutHash : withoutHash.slice(0, qIdx);
  const existingQuery = qIdx === -1 ? "" : withoutHash.slice(qIdx + 1);
  const encodedSegments = rawPathname
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(safeDecodeSeg(seg)));
  const baseRscPath =
    encodedSegments.length > 0
      ? `/${encodedSegments.join("/")}/${fileName}`
      : `/${fileName}`;
  return existingQuery ? `${baseRscPath}?${existingQuery}` : baseRscPath;
};

const wrapAbortSafeResponse = (res, onComplete = null) => {
  if (
    !res ||
    !res.body ||
    typeof res.body.getReader !== "function" ||
    typeof ReadableStream === "undefined"
  ) {
    if (onComplete) onComplete();
    return res;
  }
  let completed = false;
  const markComplete = () => {
    if (!completed) {
      completed = true;
      if (onComplete) onComplete();
    }
  };
  const reader = res.body.getReader();
  const safeBody = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          markComplete();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        if (isStaticExportUnloading() || isNavigationAbortError(err)) {
          return new Promise(() => {});
        }
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => {});
    },
  });
  return new Response(safeBody, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
};

const sanitizeRedirectUrl = (candidate) => {
  if (typeof candidate !== "string" || candidate.length === 0) return null;
  if (/[\u0000-\u001F\u007F]/.test(candidate)) return null;
  if (candidate !== candidate.trim()) return null;
  if (candidate.startsWith("/")) {
    if (/^\/[\/\\]/.test(candidate)) return null;
    const pathOnly = candidate.split("?")[0].split("#")[0];
    if (pathOnly.includes("\\")) return null;
    try {
      const parsed = new URL(candidate, "http://dinou.invalid");
      return parsed.origin === "http://dinou.invalid" ? candidate : null;
    } catch {
      return null;
    }
  }
  if (/^https?:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname) {
        return candidate;
      }
    } catch {}
  }
  return null;
};

const executeRscRedirect = (redirectUrl) => {
  if (!redirectUrl || typeof window === "undefined") return;
  const safeTarget = sanitizeRedirectUrl(redirectUrl) || "/";
  if (/^https?:\/\//i.test(safeTarget) || !window.__DINOU_ROUTER_NAVIGATE__) {
    markTentativeUnload("navigation");
    window.location.href = safeTarget;
    return;
  }
  if (getCurrentRoute() !== safeTarget) {
    window.__DINOU_ROUTER_NAVIGATE__(safeTarget, { replace: true });
  }
};

const erroredPageCacheKeys = new Set();
const erroredLayoutCacheKeys = new Set();
const volatilePageCacheKeys = new Set();
const volatileLayoutCacheKeys = new Set();
const pageCacheExpiresAt = new Map();
const layoutCacheExpiresAt = new Map();

const applyPageCachePolicy = (url, rawMode, rawRevalidate) => {
  if (isStaticExportMode()) return;
  const mode = String(rawMode || "").toLowerCase();
  if (mode === "ppr" || mode === "dynamic") {
    volatilePageCacheKeys.add(url);
    pageCacheExpiresAt.delete(url);
  } else if (mode === "static") {
    volatilePageCacheKeys.delete(url);
    const secs = Number(rawRevalidate);
    if (Number.isFinite(secs) && secs >= 1) {
      pageCacheExpiresAt.set(url, Date.now() + secs * 1000);
    } else {
      pageCacheExpiresAt.delete(url);
    }
  }
};

const applyLayoutCachePolicy = (cacheKey, rawMode, rawRevalidate) => {
  if (isStaticExportMode()) return;
  const mode = String(rawMode || "").toLowerCase();
  if (mode === "ppr" || mode === "dynamic") {
    volatileLayoutCacheKeys.add(cacheKey);
    layoutCacheExpiresAt.delete(cacheKey);
  } else if (mode === "static") {
    volatileLayoutCacheKeys.delete(cacheKey);
    const secs = Number(rawRevalidate);
    if (Number.isFinite(secs) && secs >= 1) {
      layoutCacheExpiresAt.set(cacheKey, Date.now() + secs * 1000);
    } else {
      layoutCacheExpiresAt.delete(cacheKey);
    }
  }
};

const normalizeCachePathname = (p) => {
  const clean = String(p || "/").split("?")[0].split("#")[0] || "/";
  const segs = clean.split("/").filter(Boolean).map(safeDecodeSeg);
  return segs.length > 0 ? "/" + segs.join("/") : "/";
};

const toAsciiHeaderPath = (p) =>
  String(p || "/").replace(/[^\x21-\x7E]/gu, (ch) => {
    try {
      return encodeURIComponent(ch);
    } catch {
      return "";
    }
  });

const MAX_REWRITTEN_ROUTE_ENTRIES = 50;
// Maps normalized public browser pathname -> authoritative server layoutKey (string | null)
const rewrittenLayoutKeys = new Map();
// Maps normalized public browser pathname -> rewritten internal pathname (for client cache invalidation)
const rewrittenTargetPaths = new Map();
let notifyRewriteLayoutChange = null;

const setBoundedMapEntry = (map, key, value, maxEntries = MAX_REWRITTEN_ROUTE_ENTRIES) => {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  for (const existingKey of map.keys()) {
    if (map.size <= maxEntries) break;
    map.delete(existingKey);
  }
};

const resolveEffectiveLayoutKey = (pathname) => {
  const clean = normalizeCachePathname(pathname);
  if (rewrittenLayoutKeys.has(clean)) {
    return rewrittenLayoutKeys.get(clean);
  }
  return getLayoutKey(clean);
};

if (typeof window !== "undefined" && window.__DINOU_REWRITTEN__ === true) {
  const initPublicPath = normalizeCachePathname(window.location.pathname);
  if (window.__DINOU_REWRITTEN_LAYOUT_KEY__ !== undefined) {
    setBoundedMapEntry(
      rewrittenLayoutKeys,
      initPublicPath,
      window.__DINOU_REWRITTEN_LAYOUT_KEY__
    );
  }
  if (typeof window.__DINOU_REWRITTEN_TARGET_PATH__ === "string") {
    setBoundedMapEntry(
      rewrittenTargetPaths,
      initPublicPath,
      normalizeCachePathname(window.__DINOU_REWRITTEN_TARGET_PATH__)
    );
  }
}

const invalidateClientRouterCache = (hint) => {
  if (!hint || typeof hint !== "object") return;
  if (hint.allPages) {
    pageCache.clear();
    volatilePageCacheKeys.clear();
    pageCacheExpiresAt.clear();
  } else if (Array.isArray(hint.pages) && hint.pages.length > 0) {
    const pageTargets = new Set(hint.pages.map(normalizeCachePathname));
    for (const k of Array.from(pageCache.keys())) {
      const kPath = normalizeCachePathname(k);
      const mappedTarget = rewrittenTargetPaths.get(kPath);
      const isOpaqueRewritten = !mappedTarget && rewrittenLayoutKeys.has(kPath);
      if (
        pageTargets.has(kPath) ||
        (mappedTarget && pageTargets.has(mappedTarget)) ||
        isOpaqueRewritten
      ) {
        pageCache.delete(k);
        volatilePageCacheKeys.delete(k);
        pageCacheExpiresAt.delete(k);
      }
    }
  }
  if (hint.allLayouts) {
    layoutCache.clear();
    volatileLayoutCacheKeys.clear();
    layoutCacheExpiresAt.clear();
  } else if (Array.isArray(hint.layouts) && hint.layouts.length > 0) {
    const layoutTargets = hint.layouts.map(normalizeCachePathname);
    for (const k of Array.from(layoutCache.keys())) {
      const kPath = normalizeCachePathname(k);
      const matchesLayout = layoutTargets.some(
        (t) => t === "/" || kPath === t || kPath.startsWith(t + "/")
      );
      if (matchesLayout) {
        layoutCache.delete(k);
        volatileLayoutCacheKeys.delete(k);
        layoutCacheExpiresAt.delete(k);
      }
    }
  }
};

if (typeof window !== "undefined") {
  window.__DINOU_INVALIDATE_CLIENT_CACHE__ = invalidateClientRouterCache;
}

const clearErroredCaches = () => {
  if (
    typeof document !== "undefined" &&
    document.querySelector('[data-dinou-ppr-error="true"]')
  ) {
    const curRoute = getCurrentRoute();
    pageCache.delete(curRoute);
    const curLayoutKey = resolveEffectiveLayoutKey(window.location.pathname);
    if (curLayoutKey) {
      const curSearch = window.location.search || "";
      layoutCache.delete(curLayoutKey);
      layoutCache.delete(`${curLayoutKey}${curSearch}`);
    }
  }
  for (const k of erroredPageCacheKeys) {
    pageCache.delete(k);
  }
  erroredPageCacheKeys.clear();
  for (const k of Array.from(pageCache.keys())) {
    if (String(k).startsWith("error::")) {
      pageCache.delete(k);
    }
  }
  for (const k of erroredLayoutCacheKeys) {
    layoutCache.delete(k);
  }
  erroredLayoutCacheKeys.clear();
};

const INITIAL_HYDRATION_RETRY_DELAYS = [60, 180, 450, 1000, 2000];

const fetchWithInitialHydrationRetry = (
  fetchOnce,
  isInitialHydration,
  shouldBufferStaticBody = false
) => {
  const attempt = (retryIdx) =>
    fetchOnce()
      .then((res) => {
        if (!shouldBufferStaticBody || !isInitialHydration || !res) {
          return res;
        }
        if (isStaticExportUnloading()) {
          try {
            res.body?.cancel?.();
          } catch {}
          return new Promise(() => {});
        }
        if (
          res.headers.has("x-rsc-redirect") ||
          res.status === 204 ||
          res.status === 205 ||
          res.status === 304
        ) {
          return res;
        }
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        if (isStaticExportMode() && (!res.ok || ct.includes("text/html"))) {
          return res;
        }
        if (
          !res.ok &&
          res.status >= 500 &&
          !ct.includes("text/x-component") &&
          res.headers.get("x-dinou-has-error") !== "true"
        ) {
          return res;
        }
        return res.arrayBuffer().then((buf) => {
          if (isStaticExportUnloading()) {
            return new Promise(() => {});
          }
          const bufferedHeaders = new Headers(res.headers);
          bufferedHeaders.delete("content-encoding");
          bufferedHeaders.delete("content-length");
          const bufferedRes = new Response(buf, {
            status: res.status,
            statusText: res.statusText,
            headers: bufferedHeaders,
          });
          bufferedRes.__dinouBuffered = true;
          return bufferedRes;
        });
      })
      .catch((err) => {
        if (
          isInitialHydration &&
          !isStaticExportUnloading() &&
          isNavigationAbortError(err) &&
          retryIdx < INITIAL_HYDRATION_RETRY_DELAYS.length
        ) {
          const delayMs = INITIAL_HYDRATION_RETRY_DELAYS[retryIdx];
          return new Promise((resolve) => setTimeout(resolve, delayMs)).then(() =>
            isStaticExportUnloading() ? new Promise(() => {}) : attempt(retryIdx + 1)
          );
        }
        throw err;
      });
  return attempt(0);
};

const getPagePayload = (route, isPrefetch = false, version = 0) => {
  const url = route.split("::")[0].split("#")[0] || "/";
  if (pageCache.has(url)) {
    return getBoundedCacheEntry(pageCache, url);
  }

  const staticExport = isStaticExportMode();
  if (isStaticExportUnloading()) {
    const pendingPromise = createFromFetch(new Promise(() => {}), {
      callServer: async (id, args) => {
        const proxy = createServerFunctionProxy(id);
        return proxy(...args);
      },
    });
    pendingPromise.catch(() => {});
    setBoundedPageCache(url, pendingPromise);
    return pendingPromise;
  }
  let payloadUrl;
  if (staticExport) {
    payloadUrl = buildStaticExportRscUrl(url, "page.rsc");
  } else if (window.__DINOU_USE_OLD_RSC__ || window.__DINOU_USE_STATIC__) {
    payloadUrl = window.__DINOU_USE_OLD_RSC__
      ? window.__DINOU_USE_STATIC__
        ? "/____rsc_page_old_static____" + url
        : "/____rsc_page_old____" + url
      : window.__DINOU_USE_STATIC__
        ? "/____rsc_page_static____" + url
        : "/____rsc_page____" + url;
  } else {
    payloadUrl = "/____rsc_page____" + url;
  }

  const isInitialHydration =
    !isPrefetch &&
    typeof document !== "undefined" &&
    (!document.body || document.body.getAttribute("data-hydrated") !== "true");
  const buildId =
    staticExport || isInitialHydration ? window.__DINOU_BUILD_ID__ : undefined;
  if (buildId && !version) {
    payloadUrl += (payloadUrl.includes("?") ? "&" : "?") + "____build_id____=" + buildId;
  }
  if (version) {
    payloadUrl += (payloadUrl.includes("?") ? "&" : "?") + "____v____=" + version;
  }

  const inlineRes = isInitialHydration && !version ? consumeInlineRscResponse("P") : null;
  if (inlineRes && typeof window !== "undefined") {
    const forceDynamicRewrite =
      window.__DINOU_REWRITTEN__ === true &&
      window.__DINOU_REWRITE_CLIENT_CACHE__ !== "preserve";
    const initPageMode = forceDynamicRewrite
      ? "dynamic"
      : window.__DINOU_PAGE_CACHE_MODE__;
    const initPageReval = forceDynamicRewrite
      ? null
      : window.__DINOU_PAGE_REVALIDATE__;
    window.__DINOU_PAGE_CACHE_MODE__ = null;
    window.__DINOU_PAGE_REVALIDATE__ = null;
    applyPageCachePolicy(url, initPageMode, initPageReval);
  }
  const myNavSeq = isPrefetch || isInitialHydration ? null : activeNavSeq;
  const myNavSignal =
    !isPrefetch && !isInitialHydration && activeNavController
      ? activeNavController.signal
      : null;
  const isSuperseded = () =>
    Boolean(
      (myNavSignal && myNavSignal.aborted) ||
        (myNavSeq !== null && myNavSeq !== activeNavSeq)
    );
  let cachePromise = null;
  let activeNavEntry = null;
  const untrackActiveNavEntry = () => {
    if (activeNavEntry) {
      activeNavCacheEntries.delete(activeNavEntry);
      activeNavEntry = null;
    }
  };
  const deleteOwnPageCacheEntry = () => {
    untrackActiveNavEntry();
    if (cachePromise && pageCache.get(url) === cachePromise) {
      pageCache.delete(url);
    }
  };
  const fetchPageOnce = () =>
    abortAwareFetch(
      payloadUrl,
      {
        cache: staticExport && !version ? "default" : "no-store",
      },
      myNavSignal
    );
  const shouldBufferStaticInitialPage = Boolean(
    isInitialHydration &&
      !version &&
      (staticExport || (typeof window !== "undefined" && window.__DINOU_USE_STATIC__))
  );
  const fetchPromise = inlineRes
    ? Promise.resolve(inlineRes)
    : fetchWithInitialHydrationRetry(
        fetchPageOnce,
        isInitialHydration,
        shouldBufferStaticInitialPage
      )
        .then((res) => {
        if (isStaticExportUnloading() || isSuperseded()) {
          deleteOwnPageCacheEntry();
          try {
            res.body?.cancel?.();
          } catch {}
          return new Promise(() => {});
        }
        if (res.headers.has("x-rsc-redirect")) {
          const redirectUrl = res.headers.get("x-rsc-redirect");
          const isCurrentTarget =
            typeof window !== "undefined" &&
            !isSuperseded() &&
            getCurrentRoute() === url.split("#")[0];
          untrackActiveNavEntry();
          pageCache.delete(url);
          try {
            res.body?.cancel?.();
          } catch {}
          if (isCurrentTarget && redirectUrl) {
            executeRscRedirect(redirectUrl);
          }
          return new Promise(() => {});
        }
        if (
          staticExport &&
          (!res.ok ||
            (res.headers.get("content-type") || "").toLowerCase().includes("text/html"))
        ) {
          untrackActiveNavEntry();
          if (!isPrefetch && !isInitialHydration) {
            markTentativeUnload("navigation");
            window.location.replace(url);
          } else {
            pageCache.delete(url);
          }
          return new Promise(() => {});
        }
        if (staticExport) {
          untrackActiveNavEntry();
          return bufferStaticExportResponse(res);
        }
        const contentType = (res.headers.get("content-type") || "").toLowerCase();
        if (
          !res.ok &&
          !contentType.includes("text/x-component") &&
          res.headers.get("x-dinou-has-error") !== "true"
        ) {
          try {
            res.body?.cancel?.();
          } catch {}
          if (isPrefetch) {
            deleteOwnPageCacheEntry();
            return new Promise(() => {});
          }
          untrackActiveNavEntry();
          erroredPageCacheKeys.add(url);
          const navErr = new Error(`Navigation failed with HTTP ${res.status}`);
          navErr.isDinouNavError = true;
          navErr.status = res.status;
          throw navErr;
        }
        if (res.status >= 500 || res.headers.get("x-dinou-has-error") === "true") {
          erroredPageCacheKeys.add(url);
          if (
            process.env.NODE_ENV !== "production" &&
            typeof window !== "undefined" &&
            (!isPrefetch || getCurrentRoute() === url)
          ) {
            const rawDevErr = res.headers.get("x-dinou-dev-error");
            if (rawDevErr) {
              try {
                const parsedErr = JSON.parse(decodeURIComponent(rawDevErr));
                const errName = parsedErr?.name || "";
                const errMsg = String(
                  parsedErr?.message || "An error occurred in the Server Components render",
                );
                const displayMsg =
                  errName && errName !== "Error" && !errMsg.startsWith(errName)
                    ? `${errName}: ${errMsg}`
                    : errMsg;
                window.__DINOU_DEV_OVERLAY__?.reportRuntime?.(displayMsg, {
                  kind: "server",
                  source: "Server Error (caught by error.tsx)",
                  stack: parsedErr?.stack || "",
                });
              } catch (e) {}
            }
          }
        }
        const rawServerLayoutKey = res.headers.get("x-dinou-layout-key");
        const isServerRewritten = res.headers.get("x-dinou-rewritten") === "1";
        const rawRewrittenTarget = res.headers.get("x-dinou-rewritten-path");
        const cleanUrlPath = normalizeCachePathname(url);
        const isCurrentPublicRoute =
          typeof window !== "undefined" &&
          normalizeCachePathname(window.location.pathname) === cleanUrlPath;
        if (isServerRewritten) {
          if (typeof window !== "undefined") {
            window.__DINOU_REWRITTEN__ = true;
          }
          if (rawRewrittenTarget) {
            setBoundedMapEntry(
              rewrittenTargetPaths,
              cleanUrlPath,
              normalizeCachePathname(rawRewrittenTarget)
            );
          }
          if (rawServerLayoutKey !== null) {
            const resolvedServerLayoutKey =
              rawServerLayoutKey === "__NONE__"
                ? null
                : normalizeCachePathname(rawServerLayoutKey);
            const prevKnownLayoutKey = resolveEffectiveLayoutKey(cleanUrlPath);
            setBoundedMapEntry(rewrittenLayoutKeys, cleanUrlPath, resolvedServerLayoutKey);
            if (
              (!isPrefetch || isCurrentPublicRoute) &&
              resolvedServerLayoutKey !== prevKnownLayoutKey &&
              typeof notifyRewriteLayoutChange === "function"
            ) {
              notifyRewriteLayoutChange(cleanUrlPath, resolvedServerLayoutKey);
            }
          }
        } else if (rewrittenLayoutKeys.has(cleanUrlPath)) {
          const prevKnownLayoutKey = rewrittenLayoutKeys.get(cleanUrlPath);
          rewrittenLayoutKeys.delete(cleanUrlPath);
          rewrittenTargetPaths.delete(cleanUrlPath);
          const fallbackLayoutKey = getLayoutKey(cleanUrlPath);
          if (
            (!isPrefetch || isCurrentPublicRoute) &&
            fallbackLayoutKey !== prevKnownLayoutKey &&
            typeof notifyRewriteLayoutChange === "function"
          ) {
            notifyRewriteLayoutChange(cleanUrlPath, fallbackLayoutKey);
          }
        }
        applyPageCachePolicy(
          url,
          res.headers.get("x-dinou-cache-mode"),
          res.headers.get("x-dinou-revalidate")
        );
        if (res.__dinouBuffered) {
          untrackActiveNavEntry();
          return res;
        }
        return wrapAbortSafeResponse(res, untrackActiveNavEntry);
      }, (err) => {
        if (isStaticExportUnloading() || isSuperseded()) {
          deleteOwnPageCacheEntry();
          return new Promise(() => {});
        }
        if (isPrefetch) {
          deleteOwnPageCacheEntry();
          return new Promise(() => {});
        }
        if (!isInitialHydration && isNavigationAbortError(err)) {
          untrackActiveNavEntry();
          erroredPageCacheKeys.add(url);
          const navErr = new Error(
            (err && typeof err === "object" && err.message) ||
              "Network error while navigating"
          );
          navErr.isDinouNavError = true;
          throw navErr;
        }
        if (isNavigationAbortError(err)) {
          deleteOwnPageCacheEntry();
          return new Promise(() => {});
        }
        untrackActiveNavEntry();
        erroredPageCacheKeys.add(url);
        throw err;
      });

  const promise = createFromFetch(
    fetchPromise,
    {
      callServer: async (id, args) => {
        const proxy = createServerFunctionProxy(id);
        return proxy(...args);
      },
    }
  );
  cachePromise = promise;

  promise.catch(() => {});
  setBoundedPageCache(url, promise);
  if (myNavSignal) {
    activeNavEntry = { cache: pageCache, key: url, promise };
    activeNavCacheEntries.add(activeNavEntry);
  }
  return promise;
};

const getLayoutPayload = (
  layoutKey,
  searchPart = "",
  version = 0,
  isPrefetch = false,
  targetPublicPath = null
) => {
  if (!layoutKey) return null;
  const staticExport = isStaticExportMode();
  const cacheKey = staticExport ? layoutKey : `${layoutKey}${searchPart}`;
  if (layoutCache.has(cacheKey)) {
    return getBoundedCacheEntry(layoutCache, cacheKey);
  }
  if (isStaticExportUnloading()) {
    const pendingPromise = createFromFetch(new Promise(() => {}), {
      callServer: async (id, args) => {
        const proxy = createServerFunctionProxy(id);
        return proxy(...args);
      },
    });
    pendingPromise.catch(() => {});
    setBoundedLayoutCache(cacheKey, pendingPromise);
    return pendingPromise;
  }

  const isInitialHydration =
    !isPrefetch &&
    typeof document !== "undefined" &&
    (!document.body || document.body.getAttribute("data-hydrated") !== "true");
  const buildId =
    staticExport || isInitialHydration ? window.__DINOU_BUILD_ID__ : undefined;
  const cleanKey = layoutKey === "/" ? "" : layoutKey;
  let layoutUrl = staticExport
    ? buildStaticExportRscUrl((cleanKey || "/") + searchPart, "layout.rsc")
    : (window.__DINOU_USE_STATIC__
        ? "/____rsc_layout_static____"
        : "/____rsc_layout____") + cleanKey + searchPart;

  if (buildId && !version) {
    layoutUrl += (layoutUrl.includes("?") ? "&" : "?") + "____build_id____=" + buildId;
  }

  if (version) {
    layoutUrl += (layoutUrl.includes("?") ? "&" : "?") + "____v____=" + version;
  }

  const inlineRes = isInitialHydration && !version ? consumeInlineRscResponse("L") : null;
  if (inlineRes && typeof window !== "undefined") {
    const forceDynamicRewrite =
      window.__DINOU_REWRITTEN__ === true &&
      window.__DINOU_REWRITE_CLIENT_CACHE__ !== "preserve";
    const initLayoutMode = forceDynamicRewrite
      ? "dynamic"
      : window.__DINOU_LAYOUT_CACHE_MODE__;
    const initLayoutReval = forceDynamicRewrite
      ? null
      : window.__DINOU_LAYOUT_REVALIDATE__;
    window.__DINOU_LAYOUT_CACHE_MODE__ = null;
    window.__DINOU_LAYOUT_REVALIDATE__ = null;
    applyLayoutCachePolicy(cacheKey, initLayoutMode, initLayoutReval);
  }
  const myLayoutNavSeq = isPrefetch || isInitialHydration ? null : activeNavSeq;
  const myLayoutNavSignal =
    !isPrefetch && !isInitialHydration && activeNavController
      ? activeNavController.signal
      : null;
  const isLayoutSuperseded = () =>
    Boolean(
      (myLayoutNavSignal && myLayoutNavSignal.aborted) ||
        (myLayoutNavSeq !== null && myLayoutNavSeq !== activeNavSeq)
    );
  let layoutCachePromise = null;
  let activeLayoutNavEntry = null;
  const untrackActiveLayoutNavEntry = () => {
    if (activeLayoutNavEntry) {
      activeNavCacheEntries.delete(activeLayoutNavEntry);
      activeLayoutNavEntry = null;
    }
  };
  const deleteOwnLayoutCacheEntry = () => {
    untrackActiveLayoutNavEntry();
    if (layoutCachePromise && layoutCache.get(cacheKey) === layoutCachePromise) {
      layoutCache.delete(cacheKey);
    }
  };
  const resolvedTargetPath =
    typeof targetPublicPath === "string" && targetPublicPath.startsWith("/")
      ? targetPublicPath.split("?")[0].split("#")[0] || "/"
      : typeof window !== "undefined" && window.location
        ? window.location.pathname || "/"
        : null;
  const fetchLayoutOnce = () =>
    abortAwareFetch(
      layoutUrl,
      {
        cache: staticExport && !version ? "default" : "no-store",
        ...(!staticExport && resolvedTargetPath
          ? { headers: { "x-dinou-target-path": toAsciiHeaderPath(resolvedTargetPath) } }
          : {}),
      },
      myLayoutNavSignal
    );
  const shouldBufferStaticInitialLayout = Boolean(
    isInitialHydration &&
      !version &&
      (staticExport || (typeof window !== "undefined" && window.__DINOU_USE_STATIC__))
  );
  const fetchPromise = inlineRes
    ? Promise.resolve(inlineRes)
    : fetchWithInitialHydrationRetry(
        fetchLayoutOnce,
        isInitialHydration,
        shouldBufferStaticInitialLayout
      )
        .then(
        (res) => {
          if (isStaticExportUnloading() || isLayoutSuperseded()) {
            deleteOwnLayoutCacheEntry();
            try {
              res.body?.cancel?.();
            } catch {}
            return new Promise(() => {});
          }
          if (res.headers.has("x-rsc-redirect")) {
            const redirectUrl = res.headers.get("x-rsc-redirect");
            const currentPathname =
              typeof window !== "undefined"
                ? normalizeCachePathname(window.location.pathname)
                : "";
            const currentSearch =
              typeof window !== "undefined" ? window.location.search || "" : "";
            const matchesTargetPath = resolvedTargetPath
              ? currentPathname === normalizeCachePathname(resolvedTargetPath)
              : !isPrefetch;
            const matchesSearch = staticExport || currentSearch === searchPart;
            const isCurrentLayout =
              typeof window !== "undefined" &&
              !isLayoutSuperseded() &&
              resolveEffectiveLayoutKey(window.location.pathname) === layoutKey &&
              matchesTargetPath &&
              matchesSearch;
            untrackActiveLayoutNavEntry();
            layoutCache.delete(cacheKey);
            try {
              res.body?.cancel?.();
            } catch {}
            if (isCurrentLayout && redirectUrl) {
              executeRscRedirect(redirectUrl);
            }
            return new Promise(() => {});
          }
          if (
            res.status === 204 &&
            res.headers.get("x-dinou-layout-key") === "__NONE__"
          ) {
            deleteOwnLayoutCacheEntry();
            if (resolvedTargetPath) {
              const cleanTarget = normalizeCachePathname(resolvedTargetPath);
              const prevKnown = resolveEffectiveLayoutKey(cleanTarget);
              setBoundedMapEntry(rewrittenLayoutKeys, cleanTarget, null);
              const isCurrentTarget =
                typeof window !== "undefined" &&
                normalizeCachePathname(window.location.pathname) === cleanTarget;
              if (
                (!isPrefetch || isCurrentTarget) &&
                prevKnown !== null &&
                typeof notifyRewriteLayoutChange === "function"
              ) {
                notifyRewriteLayoutChange(cleanTarget, null);
              }
            }
            return new Promise(() => {});
          }
          if (
            staticExport &&
            (!res.ok ||
              (res.headers.get("content-type") || "").toLowerCase().includes("text/html"))
          ) {
            untrackActiveLayoutNavEntry();
            layoutCache.delete(cacheKey);
            return new Promise(() => {});
          }
          if (staticExport) {
            untrackActiveLayoutNavEntry();
            return bufferStaticExportResponse(res);
          }
          const layoutContentType = (res.headers.get("content-type") || "").toLowerCase();
          if (
            !res.ok &&
            !layoutContentType.includes("text/x-component") &&
            res.headers.get("x-dinou-has-error") !== "true"
          ) {
            try {
              res.body?.cancel?.();
            } catch {}
            if (isPrefetch) {
              deleteOwnLayoutCacheEntry();
              return new Promise(() => {});
            }
            untrackActiveLayoutNavEntry();
            erroredLayoutCacheKeys.add(cacheKey);
            const navErr = new Error(`Layout navigation failed with HTTP ${res.status}`);
            navErr.isDinouNavError = true;
            navErr.status = res.status;
            throw navErr;
          }
          if (!res.ok) {
            console.warn(
              `[Dinou Router] Layout ${layoutKey} fetch returned status ${res.status}`
            );
          }
          if (res.status >= 500 || res.headers.get("x-dinou-has-error") === "true") {
            erroredLayoutCacheKeys.add(cacheKey);
            if (
              process.env.NODE_ENV !== "production" &&
              typeof window !== "undefined" &&
              (!isPrefetch || resolveEffectiveLayoutKey(window.location.pathname) === layoutKey)
            ) {
              const rawDevErr = res.headers.get("x-dinou-dev-error");
              if (rawDevErr) {
                try {
                  const parsedErr = JSON.parse(decodeURIComponent(rawDevErr));
                  const errName = parsedErr?.name || "";
                  const errMsg = String(
                    parsedErr?.message || "An error occurred in the Server Components render",
                  );
                  const displayMsg =
                    errName && errName !== "Error" && !errMsg.startsWith(errName)
                      ? `${errName}: ${errMsg}`
                      : errMsg;
                  window.__DINOU_DEV_OVERLAY__?.reportRuntime?.(displayMsg, {
                    kind: "server",
                    source: "Server Error (caught by error.tsx)",
                    stack: parsedErr?.stack || "",
                  });
                } catch (e) {}
              }
            }
          }
          applyLayoutCachePolicy(
            cacheKey,
            res.headers.get("x-dinou-cache-mode"),
            res.headers.get("x-dinou-revalidate")
          );
          if (res.__dinouBuffered) {
            untrackActiveLayoutNavEntry();
            return res;
          }
          return wrapAbortSafeResponse(res, untrackActiveLayoutNavEntry);
        },
        (err) => {
          if (isStaticExportUnloading() || isLayoutSuperseded()) {
            deleteOwnLayoutCacheEntry();
            return new Promise(() => {});
          }
          if (isPrefetch) {
            deleteOwnLayoutCacheEntry();
            return new Promise(() => {});
          }
          if (!isInitialHydration && isNavigationAbortError(err)) {
            untrackActiveLayoutNavEntry();
            erroredLayoutCacheKeys.add(cacheKey);
            const navErr = new Error(
              (err && typeof err === "object" && err.message) ||
                "Network error while loading layout"
            );
            navErr.isDinouNavError = true;
            throw navErr;
          }
          if (isNavigationAbortError(err)) {
            deleteOwnLayoutCacheEntry();
            return new Promise(() => {});
          }
          untrackActiveLayoutNavEntry();
          erroredLayoutCacheKeys.add(cacheKey);
          throw err;
        }
      );

  const promise = createFromFetch(
    fetchPromise,
    {
      callServer: async (id, args) => {
        const proxy = createServerFunctionProxy(id);
        return proxy(...args);
      },
    }
  );
  layoutCachePromise = promise;

  promise.catch(() => {});
  setBoundedLayoutCache(cacheKey, promise);
  if (myLayoutNavSignal) {
    activeLayoutNavEntry = { cache: layoutCache, key: cacheKey, promise };
    activeNavCacheEntries.add(activeLayoutNavEntry);
  }
  return promise;
};

const getErrorRSCPayload = (route, error) => {
  if (isStaticExportMode() || isStaticExportUnloading()) {
    return null;
  }
  if (isNavigationAbortError(error)) {
    return new Promise(() => {});
  }
  const url = route.split("::")[0];
  const cacheKey = `error::${url}::${error.message || String(error)}`;
  if (pageCache.has(cacheKey)) {
    return getBoundedCacheEntry(pageCache, cacheKey);
  }

  const payloadUrl = "/____rsc_payload_error____" + url;
  const promise = createFromFetch(
    abortAwareFetch(payloadUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        error: {
          message: error.message || "Unknown Error",
          name: error.name,
          ...(typeof error.digest === "string" ? { digest: error.digest } : {}),
          stack: error.stack,
        },
      }),
    }).then(
      (res) => {
        if (isStaticExportUnloading()) {
          return new Promise(() => {});
        }
        if (res.headers.has("x-rsc-redirect")) {
          const redirectUrl = res.headers.get("x-rsc-redirect");
          pageCache.delete(cacheKey);
          executeRscRedirect(redirectUrl);
          return new Promise(() => {});
        }
        return wrapAbortSafeResponse(res);
      },
      (err) => {
        if (isStaticExportUnloading() || isNavigationAbortError(err)) {
          return new Promise(() => {});
        }
        throw err;
      }
    ),
    {
      callServer: async (id, args) => {
        const proxy = createServerFunctionProxy(id);
        return proxy(...args);
      },
    }
  );
  promise.catch(() => {});
  setBoundedPageCache(cacheKey, promise);
  return promise;
};

const fetchSlotRSC = (slotId, options = {}) => {
  if (isStaticExportMode() || isStaticExportUnloading()) {
    return new Promise(() => {});
  }
  const currentPath =
    (options && options.currentPath) ||
    (typeof window !== "undefined" ? window.location.pathname : "/");
  const freshQuery = options && options.fresh ? "&fresh=1" : "";
  const slotSeq = (window.__DINOU_SLOT_SEQ__ = (window.__DINOU_SLOT_SEQ__ || 0) + 1);
  const slotUrl = `/____rsc_slot____/${encodeURIComponent(slotId)}?t=${Date.now()}-${slotSeq}${freshQuery}`;
  return createFromFetch(
    abortAwareFetch(slotUrl, {
      headers: {
        "x-dinou-current-path": toAsciiHeaderPath(currentPath),
      },
    }).then(
      (res) =>
        isStaticExportUnloading()
          ? new Promise(() => {})
          : wrapAbortSafeResponse(res),
      (err) => {
        if (isStaticExportUnloading() || isNavigationAbortError(err)) {
          return new Promise(() => {});
        }
        throw err;
      }
    ),
    {
      callServer: async (id, args) => {
        const proxy = createServerFunctionProxy(id);
        return proxy(...args);
      },
    }
  );
};

export const refreshSlot = (slotId, options) => {
  if (typeof window !== "undefined") {
    if (isStaticExportMode() || isStaticExportUnloading()) {
      return Promise.resolve();
    }
    flushPendingSsrStreams();
    const promises = [];
    window.dispatchEvent(
      new CustomEvent("dinou:refresh-slot", {
        detail: { id: slotId, options, promises },
      })
    );
    return Promise.all(promises).then(() => undefined);
  }
  return Promise.resolve();
};

if (typeof globalThis !== "undefined") {
  globalThis.__DINOU_GET_ERROR_RSC_PAYLOAD__ = getErrorRSCPayload;
  globalThis.__DINOU_FETCH_SLOT__ = fetchSlotRSC;
  globalThis.__DINOU_REFRESH_SLOT__ = refreshSlot;
  globalThis.__DINOU_CLEAR_ERROR_CACHES__ = clearErroredCaches;
}

class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    if (isStaticExportUnloading() || isNavigationAbortError(error)) return;
    if (error && error.isDinouNavError) {
      console.warn("[Dinou Router] Navigation failed:", error.message);
      return;
    }
    console.error("[Dinou] ErrorBoundary caught error:", error, errorInfo);
    if (this.props.onError) {
      this.props.onError(error);
    }
  }

  componentDidUpdate(prevProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null });
    }
  }

  render() {
    if (this.state.hasError) {
      if (isStaticExportUnloading() || isNavigationAbortError(this.state.error)) {
        return null;
      }
      if (this.state.error && this.state.error.isDinouNavError) {
        const retryNav = () => {
          clearErroredCaches();
          this.setState({ hasError: false, error: null }, () => {
            if (typeof window !== "undefined" && typeof window.__DINOU_ROUTER_REFRESH__ === "function") {
              window.__DINOU_ROUTER_REFRESH__({ layout: true });
            }
          });
        };
        return (
          <html lang="en">
            <head>
              <meta charSet="UTF-8" />
              <meta name="viewport" content="width=device-width, initial-scale=1" />
              <title>Navigation Failed</title>
            </head>
            <body style={{ margin: 0, padding: "24px", fontFamily: "system-ui, sans-serif" }}>
              <div
                data-dinou-nav-error="true"
                role="alert"
                style={{
                  maxWidth: "720px",
                  margin: "24px auto",
                  padding: "24px",
                  backgroundColor: "#fff7ed",
                  border: "1px solid #fdba74",
                  borderRadius: "10px",
                  color: "#9a3412",
                }}
              >
                <h2 style={{ margin: "0 0 8px 0" }}>Navigation Failed</h2>
                <p style={{ margin: "0 0 16px 0" }}>
                  {this.state.error?.message || "Network error while loading route."}
                </p>
                <button
                  type="button"
                  data-dinou-nav-retry="true"
                  onClick={retryNav}
                  style={{
                    padding: "8px 16px",
                    borderRadius: "6px",
                    border: "1px solid #ea580c",
                    background: "#ea580c",
                    color: "#ffffff",
                    cursor: "pointer",
                    fontWeight: 600,
                  }}
                >
                  Retry
                </button>
              </div>
            </body>
          </html>
        );
      }
      if (this.props.fallback) {
        return this.props.fallback(this.state.error);
      }
      const isDev = process.env.NODE_ENV !== "production";
      return (
        <html lang="en">
          <head>
            <meta charSet="UTF-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1" />
            <title>{isDev ? "Dinou Dev Error" : "Application Error"}</title>
          </head>
          <body
            style={{
              margin: 0,
              backgroundColor: "#fff1f2",
              padding: "20px",
              boxSizing: "border-box",
            }}
          >
            <div
              data-dinou-dev-error-screen={isDev ? "true" : undefined}
              style={{
                fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
                padding: "32px",
                maxWidth: "960px",
                margin: "40px auto",
                backgroundColor: "#fff1f2",
                border: "1px solid #fecdd3",
                borderRadius: "12px",
                color: "#9f1239",
                boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.1)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "12px" }}>
                <span
                  style={{
                    background: "#e11d48",
                    color: "white",
                    padding: "2px 8px",
                    borderRadius: "9999px",
                    fontSize: "12px",
                    fontWeight: "bold",
                  }}
                >
                  {isDev ? "Dinou Dev Error" : "Application Error"}
                </span>
                <h2 style={{ margin: 0, fontSize: "1.25rem", fontWeight: 700, color: "#881337" }}>
                  {this.state.error?.message || "Unhandled Application Error"}
                </h2>
              </div>
              {isDev && (
                <p style={{ margin: "0 0 16px 0", fontSize: "0.875rem", color: "#9f1239", lineHeight: 1.5 }}>
                  An unhandled error occurred during rendering. You can provide a custom error UI by creating an{" "}
                  <code style={{ background: "#ffe4e6", padding: "2px 6px", borderRadius: "4px", fontWeight: 600 }}>
                    error.tsx
                  </code>{" "}
                  file in your route folder.
                </p>
              )}
              {isDev && this.state.error?.stack && (
                <pre
                  style={{
                    background: "#0f172a",
                    color: "#f8fafc",
                    padding: "16px",
                    borderRadius: "8px",
                    overflowX: "auto",
                    fontSize: "0.8125rem",
                    lineHeight: 1.6,
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                  }}
                >
                  {cleanErrorStack(this.state.error.stack)}
                </pre>
              )}
            </div>
          </body>
        </html>
      );
    }
    return this.props.children;
  }
}

// ====================================================================
// 3. ROUTER COMPONENT
// ====================================================================

// Kept as a child component inside <ErrorBoundary> so rejected layoutPromise /
// no_layout pagePromise errors (e.g. HTTP 403/500/offline `isDinouNavError`)
// are caught by ErrorBoundary instead of unmounting the document root.
function RouterContent({ navError, layoutPromise, pagePromise }) {
  if (navError) {
    return pagePromise ? use(pagePromise) : null;
  }
  return layoutPromise ? use(layoutPromise) : use(pagePromise);
}

function Router() {
  const [route, setRoute] = useState(getCurrentRoute());
  const [isPopState, setIsPopState] = useState(false);
  const [navScrollMode, setNavScrollMode] = useState("initial");
  const [isPending, startTransition] = useTransition();
  const [version, setVersion] = useState(0);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [rewriteLayoutEpoch, setRewriteLayoutEpoch] = useState(0);
  const [navError, setNavError] = useState(null);
  const [navCount, setNavCount] = useState(0);

  notifyRewriteLayoutChange = (changedPublicPath, nextLayoutKey) => {
    if (typeof window === "undefined") return;
    const currentPublicPath = normalizeCachePathname(window.location.pathname);
    if (changedPublicPath !== currentPublicPath) return;
    if (nextLayoutKey) {
      const curSearch = window.location.search || "";
      const nextLKeyCache = isStaticExportMode()
        ? nextLayoutKey
        : `${nextLayoutKey}${curSearch}`;
      if (volatileLayoutCacheKeys.has(nextLKeyCache)) {
        layoutCache.delete(nextLKeyCache);
        volatileLayoutCacheKeys.delete(nextLKeyCache);
        layoutCacheExpiresAt.delete(nextLKeyCache);
      }
    }
    startTransition(() => {
      setRewriteLayoutEpoch((e) => e + 1);
    });
  };
  const activeHistoryKeyRef = useRef(getOrInitHistoryScrollKey());
  const isRestoringScrollRef = useRef(false);

  // If the initial SSR render had a page-level error wrapped inside a working layout,
  // we hydrate the layout normally so the navbar/sidebar are fully interactive,
  // while supplying the server error directly to DinouPageSlot to avoid refetching.
  const initialPageErrorRef = useRef(
    typeof window !== "undefined" &&
    window.__DINOU_ERROR_MESSAGE__ &&
    window.__DINOU_ERROR_SEGMENT__ === "page"
      ? (() => {
          const err = new Error(window.__DINOU_ERROR_MESSAGE__);
          err.name = window.__DINOU_ERROR_NAME__ || "Error";
          if (window.__DINOU_ERROR_DIGEST__) err.digest = window.__DINOU_ERROR_DIGEST__;
          if (window.__DINOU_ERROR_STACK__) err.stack = window.__DINOU_ERROR_STACK__;
          return getErrorRSCPayload(getCurrentRoute(), err);
        })()
      : null
  );

  // 🧭 NAVIGATE FUNCTION (Core Logic)
  const navigate = (href, options = {}) => {
    initialPageErrorRef.current = null;
    if (process.env.NODE_ENV !== "production" && typeof window !== "undefined") {
      window.__DINOU_DEV_OVERLAY__?.clearRuntime?.();
    }
    if (typeof window !== "undefined" && window.__DINOU_ACTIVE_LAYOUT__) {
      window.__DINOU_ACTIVE_LAYOUT__ = null;
    }
    const finalPath = resolveUrl(href, window.location.pathname);

    if (isExternalUrl(finalPath)) {
      if (!sanitizeRedirectUrl(finalPath)) {
        return;
      }
      markTentativeUnload("navigation");
      if (options.replace) {
        window.location.replace(finalPath);
      } else {
        window.location.assign(finalPath);
      }
      return;
    }
    if (
      typeof finalPath === "string" &&
      (/[\u0000-\u001F\u007F]/.test(finalPath) ||
        /^\/[\/\\]/.test(finalPath) ||
        finalPath.split("?")[0].split("#")[0].includes("\\"))
    ) {
      return;
    }

    // 🛡️ NAVIGATE PROTECTION: Hash Detection
    if (isHashChangeOnly(finalPath)) {
      if (!isRestoringScrollRef.current) {
        setBoundedScrollCache(activeHistoryKeyRef.current, window.scrollY);
      }
      const nextHashHistKey = options.replace
        ? activeHistoryKeyRef.current
        : `h${++scrollHistorySeq}`;
      const nextHashState = {
        ...(window.history.state && typeof window.history.state === "object"
          ? window.history.state
          : {}),
        __dinouScrollKey: nextHashHistKey,
      };
      if (options.replace) {
        window.history.replaceState(nextHashState, "", finalPath);
      } else {
        window.history.pushState(nextHashState, "", finalPath);
      }
      activeHistoryKeyRef.current = nextHashHistKey;

      if (options.scroll !== false) {
        const hash = new URL(finalPath, window.location.origin).hash;
        scheduleHashScroll(hash);
      }
      return; // CRITICAL STOP
    }

    const routeWithoutHash = finalPath.split("#")[0] || "/";
    const wasErroredPage =
      erroredPageCacheKeys.has(routeWithoutHash) || !pageCache.has(routeWithoutHash);

    beginClientNavigation();
    clearErroredCaches();
    const pageExp = pageCacheExpiresAt.get(routeWithoutHash);
    const isExpiredPage = typeof pageExp === "number" && Date.now() >= pageExp;
    const isVolatilePage = volatilePageCacheKeys.has(routeWithoutHash);
    if (options.fresh || isVolatilePage || isExpiredPage) {
      pageCache.delete(routeWithoutHash);
      volatilePageCacheKeys.delete(routeWithoutHash);
      pageCacheExpiresAt.delete(routeWithoutHash);
    }
    const prevLayoutKey = resolveEffectiveLayoutKey(window.location.pathname);
    const nextPathOnly = routeWithoutHash.split("?")[0] || "/";
    const nextSearchOnly = routeWithoutHash.includes("?")
      ? "?" + routeWithoutHash.split("?")[1]
      : "";
    const nextLayoutKey = resolveEffectiveLayoutKey(nextPathOnly);
    const nextLayoutCacheKey = nextLayoutKey
      ? isStaticExportMode()
        ? nextLayoutKey
        : `${nextLayoutKey}${nextSearchOnly}`
      : null;
    let shouldBumpLayoutVersion = false;
    if (nextLayoutCacheKey) {
      const layoutExp = layoutCacheExpiresAt.get(nextLayoutCacheKey);
      const isExpiredLayout = typeof layoutExp === "number" && Date.now() >= layoutExp;
      if (
        nextLayoutKey !== prevLayoutKey &&
        (volatileLayoutCacheKeys.has(nextLayoutCacheKey) || isExpiredLayout)
      ) {
        layoutCache.delete(nextLayoutCacheKey);
        volatileLayoutCacheKeys.delete(nextLayoutCacheKey);
        layoutCacheExpiresAt.delete(nextLayoutCacheKey);
      } else if (
        options.fresh &&
        nextLayoutKey === prevLayoutKey &&
        !layoutCache.has(nextLayoutCacheKey)
      ) {
        shouldBumpLayoutVersion = true;
      }
    }

    // Normal RSC Navigation
    if (!isRestoringScrollRef.current) {
      setBoundedScrollCache(activeHistoryKeyRef.current, window.scrollY);
    }
    const nextHistKey = options.replace
      ? activeHistoryKeyRef.current
      : `h${++scrollHistorySeq}`;
    const nextHistoryState = {
      ...(window.history.state && typeof window.history.state === "object"
        ? window.history.state
        : {}),
      __dinouScrollKey: nextHistKey,
    };
    if (options.replace) {
      window.history.replaceState(nextHistoryState, "", finalPath);
    } else {
      window.history.pushState(nextHistoryState, "", finalPath);
    }
    activeHistoryKeyRef.current = nextHistKey;
    const shouldScroll = options.scroll !== false;

    flushPendingSsrStreams();
    startTransition(() => {
      setIsPopState(false);
      setNavScrollMode(shouldScroll ? "top" : "none");
      setRoute(routeWithoutHash);
      if (
        options.fresh ||
        ((isVolatilePage || wasErroredPage) && routeWithoutHash === route)
      ) {
        setVersion((v) => v + 1);
      }
      if (shouldBumpLayoutVersion) {
        setLayoutVersion((v) => v + 1);
      }
      setNavError(null);
      setNavCount((c) => c + 1);
    });
  };

  const back = () => window.history.back();
  const forward = () => window.history.forward();
  const refresh = useCallback((options = {}) => {
    initialPageErrorRef.current = null;
    beginClientNavigation();
    clearErroredCaches();
    if (typeof window !== "undefined" && window.__DINOU_ACTIVE_LAYOUT__) {
      window.__DINOU_ACTIVE_LAYOUT__ = null;
    }
    const currentPathname = window.location.pathname;
    const currentPath = currentPathname + window.location.search;
    pageCache.delete(currentPath);
    for (const k of pageCache.keys()) {
      if (k === currentPathname || k.startsWith(currentPathname + "?")) {
        pageCache.delete(k);
      }
    }

    const shouldRefreshLayout = Boolean(options && options.layout);
    if (shouldRefreshLayout) {
      const currentLayoutKey = resolveEffectiveLayoutKey(currentPathname);
      if (currentLayoutKey) {
        for (const k of layoutCache.keys()) {
          if (k === currentLayoutKey || k.startsWith(currentLayoutKey + "?")) {
            layoutCache.delete(k);
          }
        }
      }
    }

    flushPendingSsrStreams();
    startTransition(() => {
      setNavScrollMode("none");
      setVersion((v) => v + 1);
      if (shouldRefreshLayout) {
        setLayoutVersion((v) => v + 1);
      }
      setNavError(null);
      setNavCount((c) => c + 1);
    });
  }, [startTransition]);

  // 🔌 EFFECT 1: Expose Global Prefetch & Navigation
  useEffect(() => {
    window.__DINOU_PREFETCH__ = (url) => {
      // 🛡️ PREFETCH PROTECTION: If it's a local hash, do nothing
      if (isHashChangeOnly(url)) return;
      const cleanUrl = String(url || "/").split("#")[0] || "/";
      if (typeof window !== "undefined" && cleanUrl === getCurrentRoute()) return;
      const prefetchSearchPart = cleanUrl.includes("?")
        ? "?" + cleanUrl.split("?")[1]
        : "";
      const cleanUrlPath = cleanUrl.split("?")[0] || "/";
      const cleanNormPath = normalizeCachePathname(cleanUrlPath);
      const isRewriteUnknown =
        typeof window !== "undefined" &&
        window.__DINOU_REWRITTEN__ === true &&
        !rewrittenLayoutKeys.has(cleanNormPath);
      if (!isRewriteUnknown) {
        const lKey = resolveEffectiveLayoutKey(cleanUrlPath);
        const prefetchLayoutCacheKey = isStaticExportMode()
          ? lKey
          : `${lKey}${prefetchSearchPart}`;
        if (lKey && !layoutCache.has(prefetchLayoutCacheKey)) {
          getLayoutPayload(lKey, prefetchSearchPart, 0, true, cleanUrlPath);
        }
      }
      getPagePayload(cleanUrl, true);
    };

    window.__DINOU_ROUTER_NAVIGATE__ = navigate;
    window.__DINOU_ROUTER_REFRESH__ = refresh;

    // Hydration
    flushPendingSsrStreams();
    document.body.setAttribute("data-hydrated", "true");

    return () => {
      if (window.__DINOU_ROUTER_NAVIGATE__ === navigate) {
        window.__DINOU_ROUTER_NAVIGATE__ = undefined;
      }
      if (window.__DINOU_ROUTER_REFRESH__ === refresh) {
        window.__DINOU_ROUTER_REFRESH__ = undefined;
      }
    };
  }, [navigate, refresh]);

  // 🔌 EFFECT 2: Global Listeners (Click and PopState)
  useEffect(() => {
    if ("scrollRestoration" in window.history) {
      window.history.scrollRestoration = "manual";
    }

    const onNavigate = (e) => {
      // 🛡️ FIX: If the event was already processed (preventDefault called by Link), we ignore it.
      if (e.defaultPrevented) return;
      const anchor = e.target.closest("a");
      const relTokens = (anchor?.getAttribute("rel") || "").toLowerCase().split(/\s+/);
      if (
        !anchor ||
        (anchor.target && anchor.target !== "_self") ||
        anchor.hasAttribute("download") ||
        anchor.hasAttribute("data-dinou-reload") ||
        anchor.hasAttribute("data-no-spa") ||
        relTokens.includes("external") ||
        e.button !== 0 ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey
      ) {
        return;
      }

      const href = anchor.getAttribute("href");
      if (!href || href.startsWith("mailto:") || href.startsWith("tel:") || isExternalUrl(href))
        return;

      // We use the unified helper
      const finalPath = resolveUrl(href, window.location.pathname);

      // We use the same hash detection helper for consistency
      if (isHashChangeOnly(finalPath)) {
        return; // The browser handles it natively or navigate would handle it
      }

      e.preventDefault();
      navigate(href);
    };

    const onScroll = () => {
      if (isRestoringScrollRef.current) return;
      setBoundedScrollCache(activeHistoryKeyRef.current, window.scrollY);
    };

    const onPopState = (event) => {
      if (!isRestoringScrollRef.current) {
        setBoundedScrollCache(activeHistoryKeyRef.current, window.scrollY);
      }
      const nextHistKey =
        event && event.state && typeof event.state.__dinouScrollKey === "string"
          ? event.state.__dinouScrollKey
          : getOrInitHistoryScrollKey();
      activeHistoryKeyRef.current = nextHistKey;

      initialPageErrorRef.current = null;
      clearErroredCaches();
      if (typeof window !== "undefined" && window.__DINOU_ACTIVE_LAYOUT__) {
        window.__DINOU_ACTIVE_LAYOUT__ = null;
      }
      const target = getCurrentRoute();
      if (target !== route) {
        beginClientNavigation();
        isRestoringScrollRef.current = true;
      }
      flushPendingSsrStreams();
      startTransition(() => {
        setIsPopState(true);
        setNavScrollMode("restore");
        setRoute(target);
        setNavError(null);
        setNavCount((c) => c + 1);
      });

      if (window.location.hash) {
        requestAnimationFrame(() => {
          scheduleHashScroll(window.location.hash);
        });
      } else if (target === route) {
        isRestoringScrollRef.current = true;
        requestAnimationFrame(() => {
          const savedY = scrollCache.get(nextHistKey);
          if (savedY !== undefined) {
            window.scrollTo(0, savedY);
          } else {
            window.scrollTo(0, 0);
          }
          requestAnimationFrame(() => {
            isRestoringScrollRef.current = false;
          });
        });
      }
    };

    const onHashChange = () => {
      if (window.location.hash) {
        requestAnimationFrame(() => {
          scheduleHashScroll(window.location.hash);
        });
      }
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("click", onNavigate);
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);

    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("click", onNavigate);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
    };
  }, [route]);

  // 🔌 EFFECT 3: Scroll Management (Restoration & Opt-Out)
  useLayoutEffect(() => {
    if (navScrollMode === "initial" || navScrollMode === "none") {
      isRestoringScrollRef.current = false;
      return;
    }
    if (window.location.hash) {
      isRestoringScrollRef.current = false;
      return;
    }

    if (navScrollMode === "restore" || isPopState) {
      const histKey = activeHistoryKeyRef.current;
      const savedY = scrollCache.get(histKey);
      isRestoringScrollRef.current = true;
      requestAnimationFrame(() => {
        if (!window.location.hash && savedY !== undefined) {
          window.scrollTo(0, savedY);
        }
        requestAnimationFrame(() => {
          isRestoringScrollRef.current = false;
        });
      });
    } else {
      requestAnimationFrame(() => {
        if (!window.location.hash) {
          window.scrollTo(0, 0);
        }
      });
    }
  }, [route, isPopState, navScrollMode, navCount]);

  // 🔌 EFFECT 4: Scroll Management (Hash on new page / async Suspense)
  useEffect(() => {
    if (!window.location.hash) return;
    return scheduleHashScroll(window.location.hash);
  }, [route, navCount]);

  // RSC Segmented Navigation Logic
  const cleanRoutePath = route.split("?")[0].split("#")[0];
  const searchPart = route.includes("?") ? "?" + route.split("?")[1].split("#")[0] : "";
  const layoutKey = useMemo(() => {
    const cleanNorm = normalizeCachePathname(cleanRoutePath);
    if (rewrittenLayoutKeys.has(cleanNorm)) {
      return rewrittenLayoutKeys.get(cleanNorm);
    }
    if (
      typeof window !== "undefined" &&
      window.__DINOU_ACTIVE_LAYOUT__ &&
      route === getCurrentRoute()
    ) {
      return window.__DINOU_ACTIVE_LAYOUT__;
    }
    return resolveEffectiveLayoutKey(cleanRoutePath);
  }, [cleanRoutePath, route, layoutVersion, rewriteLayoutEpoch]);

  const pagePromise = useMemo(() => {
    if (initialPageErrorRef.current && route === getCurrentRoute()) {
      return initialPageErrorRef.current;
    }
    if (navError) return getErrorRSCPayload(route, navError);
    return getPagePayload(route, false, version);
  }, [route, version, navError]);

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

  const layoutPromise = useMemo(() => {
    return layoutKey !== null
      ? getLayoutPayload(layoutKey, searchPart, layoutVersion, false, cleanRoutePath)
      : null;
  }, [layoutKey, searchPart, layoutVersion, cleanRoutePath]);

  const contextValue = useMemo(
    () => ({
      url: route,
      navigate,
      back,
      forward,
      refresh,
      isPending,
    }),
    [route, isPending, refresh],
  );

  const slotContextValue = useMemo(
    () => ({
      pagePromise,
      resetKey: `${route}::${navCount}`,
    }),
    [pagePromise, route, navCount]
  );

  return (
    <RouterContext.Provider value={contextValue}>
      <ErrorBoundary
        resetKey={`${route}::${navCount}`}
        onError={isStaticExportMode() ? undefined : setNavError}
      >
        <DinouPageContext.Provider value={slotContextValue}>
          <RouterContent
            navError={navError}
            layoutPromise={layoutPromise}
            pagePromise={pagePromise}
          />
        </DinouPageContext.Provider>
      </ErrorBoundary>
    </RouterContext.Provider>
  );
}

const routerElement = createElement(Router);
const isDev = process.env.NODE_ENV !== "production";
const useStrictMode = isDev && (typeof window === "undefined" || window.__DINOU_STRICT_MODE__ !== false);

const app = useStrictMode
  ? createElement(StrictMode, null, routerElement)
  : routerElement;

let webpackDevOverlayPromise = null;
if (process.env.NODE_ENV !== "production" && typeof window !== "undefined") {
  webpackDevOverlayPromise = import(/* webpackMode: "eager" */ "./dev-error-overlay.js").catch(
    () => null,
  );
}

const reportWebpackDevRuntime = (error, meta) => {
  if (process.env.NODE_ENV === "production" || typeof window === "undefined") return;
  if (window.__DINOU_DEV_OVERLAY__?.reportRuntime) {
    window.__DINOU_DEV_OVERLAY__.reportRuntime(error, meta);
  } else if (webpackDevOverlayPromise) {
    webpackDevOverlayPromise.then((mod) => mod?.reportDinouRuntimeError?.(error, meta));
  }
};

const onRecoverableError = (error, errorInfo) => {
  if (isStaticExportUnloading()) {
    return;
  }
  if (isNavigationAbortError(error)) {
    return;
  }
  if (
    error?.name === "InvalidStateError" &&
    (error?.message?.includes("Document hidden") || (typeof document !== "undefined" && document.hidden))
  ) {
    return;
  }
  if (error?.name === "AbortError" && error?.message?.includes("transition")) {
    return;
  }

  reportWebpackDevRuntime(error, {
    kind: "recoverable",
    source: "React Recoverable",
    componentStack: errorInfo?.componentStack || "",
  });

  if (typeof reportError === "function") {
    reportError(error);
  } else {
    console.error(error);
  }
};

const onUncaughtError = (error, errorInfo) => {
  if (isStaticExportUnloading()) {
    return;
  }
  if (isNavigationAbortError(error)) {
    return;
  }
  reportWebpackDevRuntime(error, {
    kind: "uncaught",
    source: "Uncaught Render Error",
    componentStack: errorInfo?.componentStack || "",
  });
  if (typeof reportError === "function") {
    reportError(error);
  } else {
    console.error(error);
  }
};

const onCaughtError = (error, errorInfo) => {
  if (isStaticExportUnloading()) {
    return;
  }
  if (isNavigationAbortError(error)) {
    return;
  }
  if (error && error.isDinouNavError) {
    return;
  }
  reportWebpackDevRuntime(error, {
    kind: "caught",
    source: "Caught by ErrorBoundary",
    componentStack: errorInfo?.componentStack || "",
  });
  console.error(error);
};

// If the server rendered a fatal layout error during SSR (meaning there is no layout DOM to hydrate),
// do NOT attempt to hydrate the application over it.
const hasInitialServerError =
  typeof window !== "undefined" && Boolean(window.__DINOU_ERROR_MESSAGE__);
const isLayoutError =
  hasInitialServerError && window.__DINOU_ERROR_SEGMENT__ !== "page";

if (isStaticExportUnloading()) {
  // Document is already redirecting / unloading (e.g. PPR hole or streaming SSR redirect);
  // skip hydration so no spurious /____rsc_page____ or /____rsc_layout____ fetches are started.
} else if (!isLayoutError) {
  hydrateRoot(document, app, {
    onRecoverableError,
    onUncaughtError,
    onCaughtError,
  });
} else {
  console.warn(
    "[Dinou] Initial layout server error detected:",
    window.__DINOU_ERROR_MESSAGE__,
    "- skipping client hydration to preserve the server-rendered error screen."
  );
  if (typeof document !== "undefined" && document.body) {
    document.body.setAttribute("data-hydrated", "true");
  }
}

if (
  process.env.NODE_ENV !== "production" &&
  typeof window !== "undefined" &&
  typeof WebSocket !== "undefined"
) {
  try {
    const hmrPort = process.env.DINOU_HMR_PORT || "3001";
    const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProtocol}//${window.location.hostname}:${hmrPort}/ws`;
    const ws = new WebSocket(wsUrl);
    const devOverlayPromise =
      webpackDevOverlayPromise ||
      import(/* webpackMode: "eager" */ "./dev-error-overlay.js").catch(() => null);

    const applyStyleUpdate = (targetUrl) => {
      const cleanTarget = targetUrl ? targetUrl.split("?")[0] : "";
      const links = document.querySelectorAll('link[rel="stylesheet"]');
      for (const link of links) {
        const rawHref = link.getAttribute("href");
        if (!rawHref) continue;
        const cleanHref = rawHref.split("?")[0];
        if (
          !cleanTarget ||
          cleanHref.endsWith(cleanTarget) ||
          cleanTarget.endsWith(cleanHref) ||
          cleanHref.includes("styles.css")
        ) {
          const nextUrl = new URL(link.href, window.location.origin);
          nextUrl.searchParams.set("t", String(Date.now()));
          link.href = nextUrl.href;
        }
      }
    };

    ws.addEventListener("message", (event) => {
      if (!event?.data || typeof event.data !== "string") return;
      try {
        const parsed = JSON.parse(event.data);
        if (parsed.type === "static-changed") {
          window.location.reload();
          return;
        }
        if (parsed.type === "dinou-hmr" && parsed.data) {
          const msg = parsed.data;
          if (msg.type === "overlay-disabled") {
            window.__DINOU_DEV_OVERLAY_DISABLED__ = true;
            window.__DINOU_DEV_OVERLAY__?.disable?.();
            return;
          }
          if (msg.type === "build-error") {
            const payload =
              Array.isArray(msg.errors) && msg.errors.length > 0 ? msg.errors : msg.error;
            devOverlayPromise.then((mod) => mod?.showDinouBuildErrorOverlay?.(payload));
            return;
          }
          if (msg.type === "build-ok") {
            devOverlayPromise.then((mod) => mod?.clearDinouBuildErrorOverlay?.());
            return;
          }
          if (msg.type === "reload") {
            window.__DINOU_DEV_OVERLAY__?.clear?.();
            window.location.reload();
            return;
          }
          if (msg.type === "style-update") {
            applyStyleUpdate(msg.url || "/styles.css");
            return;
          }
          if (msg.type === "rsc-update") {
            window.__DINOU_DEV_OVERLAY__?.clearRuntime?.();
            if (typeof window.__DINOU_ROUTER_REFRESH__ === "function") {
              const refreshLayout = Boolean(
                msg.layout ||
                  (msg.path &&
                    (/(?:^|[\\/])layout(?:_functions)?\.[jt]sx?$/i.test(msg.path) ||
                      /[\\/]@[^\\/]+[\\/]/i.test(msg.path) ||
                      /\.module\.css$/i.test(msg.path)))
              );
              if (typeof window.__DINOU_INVALIDATE_CLIENT_CACHE__ === "function") {
                window.__DINOU_INVALIDATE_CLIENT_CACHE__({
                  allPages: true,
                  allLayouts: refreshLayout,
                });
              }
              window.__DINOU_ROUTER_REFRESH__({ layout: refreshLayout });
            } else {
              window.location.reload();
            }
          }
        }
      } catch (e) {}
    });
  } catch (e) {}
}

if (import.meta.hot) {
  import.meta.hot.accept();
}
