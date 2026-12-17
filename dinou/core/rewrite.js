// dinou/core/rewrite.js
// Universal, zero-dependency, streaming server-side URL rewrite utilities for Dinou.
// Works identically across Node.js, Cloudflare Workers, Deno, Bun, and Netlify while keeping
// cached SSG/ISR/PPR artifacts 100% pure and rewrite-free in StorageAdapter.

import { safeJsonForInlineScript } from "./inline-rsc.js";

export const MAX_REWRITES = 4;
export const REWRITE_NONE_LAYOUT_TOKEN = "__NONE__";

const RESERVED_REWRITE_PREFIXES = [
  "/____rsc_",
  "/____server_function____",
  "/__dinou_",
  "/.dinou/",
  "/.dinou",
];

function isReservedDist2Path(pathname) {
  if (!pathname || typeof pathname !== "string") return false;
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {}
  const firstSeg = decoded.replace(/\\/g, "/").replace(/^\/+/, "").split("/")[0] || "";
  return firstSeg.toLowerCase() === "__dinou_dist2";
}

/**
 * Validates and parses an internal rewrite target path.
 * Strictly blocks external origins, protocol-relative URLs, backslashes,
 * control characters, path traversal (`..`), and reserved internal Dinou wire prefixes.
 *
 * @param {unknown} rawTarget
 * @returns {{ ok: true, pathname: string, search: string, searchParams: URLSearchParams } | { ok: false, reason: string }}
 */
export function validateRewriteTarget(rawTarget) {
  if (typeof rawTarget !== "string" || !rawTarget.trim()) {
    return { ok: false, reason: "Rewrite target must be a non-empty string starting with '/'." };
  }
  const target = rawTarget.trim();
  if (/[\u0000-\u001F\u007F]/.test(target)) {
    return { ok: false, reason: "Rewrite target contains forbidden control characters." };
  }
  if (!target.startsWith("/") || target.startsWith("//") || target.startsWith("/\\")) {
    return {
      ok: false,
      reason: "Rewrite target must be a same-origin internal path starting with a single '/'.",
    };
  }
  const hashIdx = target.indexOf("#");
  const withoutHash = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
  const queryIdx = withoutHash.indexOf("?");
  const rawPathPart = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;

  if (rawPathPart.includes("\\")) {
    return { ok: false, reason: "Rewrite target path must not contain backslashes." };
  }

  // Reject path traversal segments BEFORE URL normalization collapses them
  const rawSegs = rawPathPart.split("/");
  for (const seg of rawSegs) {
    if (seg === ".." || seg === ".") {
      return { ok: false, reason: "Rewrite target must not contain relative '.' or '..' segments." };
    }
    try {
      const dec = decodeURIComponent(seg);
      if (dec === ".." || dec === "." || dec.includes("/") || dec.includes("\\") || dec.includes("\0")) {
        return { ok: false, reason: "Rewrite target contains invalid encoded path segment." };
      }
    } catch {
      return { ok: false, reason: "Rewrite target contains malformed percent-encoding." };
    }
  }

  let parsed;
  try {
    parsed = new URL(withoutHash, "http://dinou.invalid");
  } catch {
    return { ok: false, reason: "Rewrite target is not a valid URL path." };
  }
  if (parsed.origin !== "http://dinou.invalid") {
    return { ok: false, reason: "Rewrite target must be same-origin." };
  }

  // Collapse multiple slashes cleanly, strip trailing slash except root
  let normalizedPath = parsed.pathname.replace(/\/{2,}/g, "/");
  if (normalizedPath.length > 1 && normalizedPath.endsWith("/")) {
    normalizedPath = normalizedPath.slice(0, -1);
  }
  if (!normalizedPath.startsWith("/")) {
    normalizedPath = "/" + normalizedPath;
  }

  const lowerPath = normalizedPath.toLowerCase();
  for (const prefix of RESERVED_REWRITE_PREFIXES) {
    if (
      lowerPath === prefix ||
      lowerPath.startsWith(prefix.endsWith("/") ? prefix : prefix + "/") ||
      (prefix === "/____rsc_" && lowerPath.startsWith("/____rsc_")) ||
      (prefix === "/__dinou_" && lowerPath.startsWith("/__dinou_"))
    ) {
      return {
        ok: false,
        reason: `Rewrite target cannot point to reserved internal Dinou prefix '${prefix}'.`,
      };
    }
  }

  if (isReservedDist2Path(normalizedPath)) {
    return {
      ok: false,
      reason: "Rewrite target cannot point to reserved dist2 asset path.",
    };
  }

  return {
    ok: true,
    pathname: normalizedPath,
    search: parsed.search,
    searchParams: parsed.searchParams,
  };
}

/**
 * Resolves the effective normalized request hostname (or host:port when `includePort: true`),
 * respecting `security.trustProxy` / `DINOU_TRUST_PROXY=true` so `X-Forwarded-Host` is
 * never trusted unless explicitly enabled.
 *
 * @param {Request | null | undefined} request
 * @param {any} [context]
 * @param {{ includePort?: boolean, config?: any }} [options]
 * @returns {string}
 */
export function getEffectiveHost(request, context, options = {}) {
  const cfg =
    options?.config ||
    context?.platformContext?.dinouConfig ||
    (typeof globalThis !== "undefined"
      ? globalThis.__DINOU_AOT_CONFIG__ || globalThis.__DINOU_CONFIG__
      : null) ||
    null;

  const trustProxy = Boolean(
    cfg?.security?.trustProxy === true ||
      cfg?.trustProxy === true ||
      (typeof process !== "undefined" && process?.env?.DINOU_TRUST_PROXY === "true") ||
      context?.env?.DINOU_TRUST_PROXY === "true"
  );

  const readHeader = (name) => {
    if (request && typeof request.headers?.get === "function") {
      return request.headers.get(name) || "";
    }
    const h = context?.req?.headers;
    if (h) {
      if (typeof h.get === "function") return h.get(name) || "";
      return h[name] || h[name.toLowerCase()] || "";
    }
    return "";
  };

  let rawHost = "";
  if (trustProxy) {
    rawHost = String(readHeader("x-forwarded-host") || "").split(",")[0].trim();
  }
  if (!rawHost) {
    rawHost = String(readHeader("host") || "").split(",")[0].trim();
  }
  if (!rawHost && request?.url) {
    try {
      rawHost = new URL(request.url).host;
    } catch {}
  }

  const normalized = rawHost.toLowerCase().trim();
  if (!normalized) return "";
  if (options?.includePort) {
    return normalized;
  }

  // Strip :port cleanly while preserving IPv6 literals like [::1]:3000 -> [::1]
  if (normalized.startsWith("[")) {
    const closeIdx = normalized.indexOf("]");
    return closeIdx >= 0 ? normalized.slice(0, closeIdx + 1) : normalized;
  }
  const colonIdx = normalized.indexOf(":");
  return colonIdx >= 0 ? normalized.slice(0, colonIdx) : normalized;
}

/**
 * Merges incoming query params with rewrite target query params according to `policy`
 * (`"merge"` | `"replace"` | `"preserve"`), mutating `queryObj` in place and returning
 * the canonical query string (`""` or `"?..."`).
 *
 * @param {Record<string, string | string[]>} queryObj
 * @param {URLSearchParams} targetSearchParams
 * @param {"merge" | "replace" | "preserve"} [policy]
 * @returns {string}
 */
export function mergeRewriteQuery(queryObj, targetSearchParams, policy = "merge") {
  const mode = policy === "replace" || policy === "preserve" ? policy : "merge";

  if (mode === "replace") {
    for (const k of Object.keys(queryObj)) {
      delete queryObj[k];
    }
    if (targetSearchParams) {
      for (const k of new Set(targetSearchParams.keys())) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        const vals = targetSearchParams.getAll(k);
        queryObj[k] = vals.length > 1 ? vals : vals[0];
      }
    }
  } else if (mode === "merge" && targetSearchParams) {
    for (const k of new Set(targetSearchParams.keys())) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      const vals = targetSearchParams.getAll(k);
      queryObj[k] = vals.length > 1 ? vals : vals[0];
    }
  }

  const outParams = new URLSearchParams();
  for (const [k, v] of Object.entries(queryObj)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== undefined) outParams.append(k, String(item));
      }
    } else {
      outParams.append(k, String(v));
    }
  }
  const serialized = outParams.toString();
  return serialized ? `?${serialized}` : "";
}

/**
 * Appends header names (e.g. `["Host"]`) to a `Vary` header without duplicates
 * and without clobbering `Vary: *`.
 *
 * @param {Headers} headers
 * @param {string[]} values
 */
export function appendVaryHeader(headers, values) {
  if (!headers || !Array.isArray(values) || values.length === 0) return;
  const existingRaw = headers.get("vary") || "";
  if (existingRaw.trim() === "*") return;
  const existing = existingRaw
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  const existingLower = new Set(existing.map((v) => v.toLowerCase()));
  let changed = false;
  for (const val of values) {
    const clean = String(val || "").trim();
    if (!clean) continue;
    if (!existingLower.has(clean.toLowerCase())) {
      existing.push(clean);
      existingLower.add(clean.toLowerCase());
      changed = true;
    }
  }
  if (changed) {
    headers.set("Vary", existing.join(", "));
  }
}

/**
 * Builds the inline bootstrap `<script>` stamped at HTTP delivery time onto rewritten
 * HTML documents (before CSP nonce stamping so CSP nonces automatically cover it).
 *
 * @param {{ activeLayoutKey?: string | null, targetPath?: string | null, clientCache?: "dynamic" | "preserve", exposeRewrittenPath?: boolean }} meta
 * @returns {string}
 */
export function buildRewriteBootstrapScript(meta) {
  const parts = ["window.__DINOU_REWRITTEN__=true;"];
  const clientCacheMode = meta?.clientCache === "preserve" ? "preserve" : "dynamic";
  parts.push(
    `window.__DINOU_REWRITE_CLIENT_CACHE__=${safeJsonForInlineScript(clientCacheMode)};`
  );
  if (meta && Object.prototype.hasOwnProperty.call(meta, "activeLayoutKey")) {
    const layoutVal =
      meta.activeLayoutKey === null
        ? "null"
        : safeJsonForInlineScript(String(meta.activeLayoutKey));
    parts.push(`window.__DINOU_REWRITTEN_LAYOUT_KEY__=${layoutVal};`);
  }
  if (meta?.exposeRewrittenPath !== false && typeof meta?.targetPath === "string") {
    parts.push(
      `window.__DINOU_REWRITTEN_TARGET_PATH__=${safeJsonForInlineScript(meta.targetPath)};`
    );
  }
  return `<script>${parts.join("")}</script>`;
}

/**
 * Streaming zero-buffering HTML injector that inserts `snippet` right before the first
 * closing `</head>` tag (case-insensitive, chunk-boundary safe). Falls back to appending
 * at end-of-stream if the HTML fragment contains no `</head>`.
 *
 * @param {string} snippet
 */
export function createHeadCloseInjector(snippet) {
  let injected = false;
  let carry = "";
  const TARGET = "</head>";
  const TARGET_LEN = TARGET.length;

  function processChunk(input, isFinal = false) {
    if (injected) return input;
    const text = carry + input;
    carry = "";
    if (!text) return "";

    const lower = text.toLowerCase();
    const idx = lower.indexOf(TARGET);
    if (idx !== -1) {
      injected = true;
      return text.slice(0, idx) + snippet + text.slice(idx);
    }

    if (isFinal) {
      injected = true;
      return text + snippet;
    }

    // Keep trailing (TARGET_LEN - 1) chars in carry in case `</head>` straddles a chunk boundary
    const keep = Math.min(TARGET_LEN - 1, text.length);
    carry = text.slice(text.length - keep);
    return text.slice(0, text.length - keep);
  }

  return {
    write(chunk) {
      return processChunk(chunk, false);
    },
    end() {
      return processChunk("", true);
    },
  };
}

function encodeDecodedPathForHeader(rawPath) {
  if (typeof rawPath !== "string" || !rawPath) return "/";
  if (rawPath === REWRITE_NONE_LAYOUT_TOKEN) return rawPath;
  return rawPath
    .split("/")
    .map((seg) => {
      try {
        return encodeURIComponent(seg);
      } catch {
        return seg.replace(/[^\x21-\x7E]/gu, "");
      }
    })
    .join("/");
}

function encodeUriPathForHeader(rawPath) {
  if (typeof rawPath !== "string" || !rawPath) return "/";
  return rawPath.replace(/[^\x21-\x7E]/gu, (ch) => {
    try {
      return encodeURIComponent(ch);
    } catch {
      return "";
    }
  });
}

/**
 * Applies rewrite headers (`X-Dinou-Rewritten`, `X-Dinou-Layout-Key`, `X-Dinou-Cache-Mode`,
 * `Vary: Host`), optional document HTTP status override, and streaming HTML bootstrap stamping
 * at the single HTTP exit point in `handleRequest()` (right before CSP nonce stamping).
 *
 * @param {Response} response
 * @param {any} rewriteMeta
 * @param {{ isRscWireRequest?: boolean, isRscPageRequest?: boolean, trustProxy?: boolean, exposeRewrittenPath?: boolean }} [opts]
 * @returns {Response}
 */
export function applyRewriteToResponse(response, rewriteMeta, opts = {}) {
  if (!(response instanceof Response) || !rewriteMeta) {
    return response;
  }

  const isRewritten = Boolean(rewriteMeta.isRewritten);
  const isRscWire = Boolean(opts.isRscWireRequest);
  const isRscPage = Boolean(opts.isRscPageRequest);
  const hasLayoutKey = Object.prototype.hasOwnProperty.call(rewriteMeta, "activeLayoutKey");

  // Nothing to annotate on non-rewritten, non-RSC-page responses
  if (!isRewritten && !(isRscPage && hasLayoutKey)) {
    return response;
  }

  // Never alter 3xx redirects, 204, or 304 (except Vary header on rewritten responses)
  const status = response.status;
  const isRedirectOrEmpty =
    status === 204 || status === 304 || (status >= 300 && status < 400);

  const headers = new Headers(response.headers);

  if (isRscPage && hasLayoutKey && !headers.has("x-rsc-redirect")) {
    const headerVal =
      rewriteMeta.activeLayoutKey === null
        ? REWRITE_NONE_LAYOUT_TOKEN
        : encodeDecodedPathForHeader(String(rewriteMeta.activeLayoutKey));
    headers.set("X-Dinou-Layout-Key", headerVal);
  }

  if (!isRewritten) {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (rewriteMeta.varyOnHost !== false) {
    appendVaryHeader(
      headers,
      opts.trustProxy ? ["Host", "X-Forwarded-Host"] : ["Host"]
    );
  }

  if (isRscWire) {
    if (!headers.has("x-rsc-redirect")) {
      headers.set("X-Dinou-Rewritten", "1");
      if (
        opts.exposeRewrittenPath !== false &&
        typeof rewriteMeta.targetPath === "string"
      ) {
        headers.set(
          "X-Dinou-Rewritten-Path",
          encodeUriPathForHeader(rewriteMeta.targetPath)
        );
      }
      if (rewriteMeta.clientCache !== "preserve") {
        headers.set("X-Dinou-Cache-Mode", "dynamic");
        headers.delete("X-Dinou-Revalidate");
      }
    }
    const wireBody =
      status === 204 || status === 205 || status === 304 ? null : response.body;
    return new Response(wireBody, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // Document HTML response (SSR / cached SSG / ISR / resumed PPR stream)
  const finalStatus =
    typeof rewriteMeta.status === "number" &&
    rewriteMeta.status >= 100 &&
    rewriteMeta.status <= 599 &&
    status === 200
      ? rewriteMeta.status
      : status;

  const contentType = (headers.get("content-type") || "").toLowerCase();
  const contentEncoding = (headers.get("content-encoding") || "").trim().toLowerCase();
  const canInjectHtml =
    !isRedirectOrEmpty &&
    Boolean(response.body) &&
    contentType.includes("text/html") &&
    (!contentEncoding || contentEncoding === "identity");

  if (!canInjectHtml) {
    return new Response(response.body, {
      status: finalStatus,
      statusText: response.statusText,
      headers,
    });
  }

  const snippet = buildRewriteBootstrapScript({
    activeLayoutKey: rewriteMeta.activeLayoutKey,
    targetPath: rewriteMeta.targetPath,
    clientCache: rewriteMeta.clientCache,
    exposeRewrittenPath: opts.exposeRewrittenPath,
  });

  const injector = createHeadCloseInjector(snippet);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  const transform = new TransformStream({
    transform(chunk, controller) {
      const text =
        typeof chunk === "string"
          ? chunk
          : decoder.decode(chunk, { stream: true });
      const out = injector.write(text);
      if (out) {
        controller.enqueue(encoder.encode(out));
      }
    },
    flush(controller) {
      const tail = decoder.decode();
      let finalStr = "";
      if (tail) finalStr += injector.write(tail);
      finalStr += injector.end();
      if (finalStr) {
        controller.enqueue(encoder.encode(finalStr));
      }
    },
  });

  headers.delete("content-length");
  headers.delete("etag");

  return new Response(response.body.pipeThrough(transform), {
    status: finalStatus,
    statusText: response.statusText,
    headers,
  });
}

export default {
  MAX_REWRITES,
  REWRITE_NONE_LAYOUT_TOKEN,
  validateRewriteTarget,
  getEffectiveHost,
  mergeRewriteQuery,
  appendVaryHeader,
  buildRewriteBootstrapScript,
  createHeadCloseInjector,
  applyRewriteToResponse,
};
