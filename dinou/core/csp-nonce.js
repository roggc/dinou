// dinou/core/csp-nonce.js
// Universal, zero-dependency, streaming per-request CSP nonce extractor & HTML <script> stamper.
// Works identically across Node.js, Cloudflare Workers, Deno, Bun, and Netlify while keeping
// cached SSG/ISR/PPR HTML artifacts 100% nonce-free and safely shareable across requests.

const VALID_CSP_NONCE_RE = /^[A-Za-z0-9+/=_-]{1,256}$/;
const MAX_SCRIPT_OPEN_TAG_LEN = 8192;

/**
 * Validates and sanitizes a CSP nonce token so it can never break out of an HTML attribute.
 * @param {unknown} value
 * @returns {string | null}
 */
export function sanitizeCspNonce(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !VALID_CSP_NONCE_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Extracts a script CSP nonce from a Content-Security-Policy header value following the
 * W3C CSP Level 3 script fallback chain: script-src-elem -> script-src -> default-src.
 * @param {string | null | undefined} cspHeader
 * @returns {string | null}
 */
export function extractNonceFromCspHeader(cspHeader) {
  if (typeof cspHeader !== "string" || !cspHeader) return null;
  const directiveValues = new Map();
  for (const rawDirective of cspHeader.split(";")) {
    const trimmed = rawDirective.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.search(/\s/);
    if (spaceIdx === -1) continue;
    const name = trimmed.slice(0, spaceIdx).toLowerCase();
    const rest = trimmed.slice(spaceIdx + 1);
    if (!directiveValues.has(name)) {
      directiveValues.set(name, rest);
    }
  }
  const candidates = ["script-src-elem", "script-src", "default-src"];
  for (const directiveName of candidates) {
    const val = directiveValues.get(directiveName);
    if (!val) continue;
    const m = val.match(/'nonce-([^'\s]+)'/i);
    if (m) {
      const clean = sanitizeCspNonce(m[1]);
      if (clean) return clean;
    }
  }
  return null;
}

/**
 * Resolves a per-request CSP nonce from:
 * 1) Explicit `rootContext.cspNonce`
 * 2) `Content-Security-Policy` / `Content-Security-Policy-Report-Only` response header
 * 3) Incoming `x-nonce` request header (upstream proxy / CDN)
 *
 * @param {{ request?: Request, rootContext?: any, bridge?: any, response?: Response }} sources
 * @returns {string | null}
 */
export function resolveCspNonce({ request, rootContext, bridge, response } = {}) {
  const fromCtx = sanitizeCspNonce(rootContext?.cspNonce);
  if (fromCtx) return fromCtx;

  const responseCsp =
    response?.headers?.get?.("content-security-policy") ||
    response?.headers?.get?.("content-security-policy-report-only") ||
    bridge?.headers?.get?.("content-security-policy") ||
    bridge?.headers?.get?.("content-security-policy-report-only") ||
    null;
  const fromRespCsp = extractNonceFromCspHeader(responseCsp);
  if (fromRespCsp) return fromRespCsp;

  const fromReqHeader = sanitizeCspNonce(request?.headers?.get?.("x-nonce"));
  if (fromReqHeader) return fromReqHeader;

  return null;
}

function stampNonceOnScriptOpenTag(openTag, nonce) {
  if (/\snonce(?:\s*=|[\s/>])/i.test(openTag)) {
    return openTag;
  }
  return `${openTag.slice(0, 7)} nonce="${nonce}"${openTag.slice(7)}`;
}

/**
 * Creates a streaming HTML state-machine processor that injects `nonce="..."` onto every
 * opening `<script ...>` tag outside HTML comments and `<script>...</script>` bodies,
 * safely handling arbitrary chunk boundaries without buffering full responses.
 * @param {string} nonce
 */
export function createCspNonceHtmlRewriter(nonce) {
  let state = "TEXT"; // "TEXT" | "COMMENT" | "SCRIPT_OPEN_TAG" | "SCRIPT_BODY"
  let carry = "";
  let openTagBuf = "";
  let openTagQuote = null;

  function processChunk(input, isFinal = false) {
    const text = carry + input;
    carry = "";
    if (!text) return "";

    let out = "";
    let i = 0;
    const len = text.length;

    while (i < len) {
      if (state === "TEXT") {
        const lt = text.indexOf("<", i);
        if (lt === -1) {
          out += text.slice(i);
          i = len;
          break;
        }
        if (lt > i) {
          out += text.slice(i, lt);
          i = lt;
        }

        const rem = text.slice(i);
        const remLower = rem.toLowerCase();

        // Check HTML comment start `<!--`
        if (rem.startsWith("<!--")) {
          out += "<!--";
          i += 4;
          state = "COMMENT";
          continue;
        }
        if (!isFinal && rem.length < 4 && "<!--".startsWith(rem)) {
          carry = rem;
          break;
        }

        // Check `<script` followed by whitespace, `/`, or `>`
        if (rem.length >= 8 && remLower.startsWith("<script")) {
          const boundaryCh = rem[7];
          if (
            boundaryCh === ">" ||
            boundaryCh === "/" ||
            boundaryCh === " " ||
            boundaryCh === "\t" ||
            boundaryCh === "\n" ||
            boundaryCh === "\r" ||
            boundaryCh === "\f"
          ) {
            openTagBuf = rem.slice(0, 7);
            openTagQuote = null;
            i += 7;
            state = "SCRIPT_OPEN_TAG";
            continue;
          }
        } else if (
          !isFinal &&
          rem.length < 8 &&
          "<script".startsWith(remLower)
        ) {
          carry = rem;
          break;
        }

        out += "<";
        i += 1;
      } else if (state === "COMMENT") {
        const endIdx = text.indexOf("-->", i);
        if (endIdx !== -1) {
          out += text.slice(i, endIdx + 3);
          i = endIdx + 3;
          state = "TEXT";
          continue;
        }
        if (isFinal) {
          out += text.slice(i);
          i = len;
          break;
        }
        const keep = Math.min(2, len - i);
        out += text.slice(i, len - keep);
        carry = text.slice(len - keep);
        break;
      } else if (state === "SCRIPT_OPEN_TAG") {
        const ch = text[i];
        openTagBuf += ch;
        i += 1;

        if (openTagQuote) {
          if (ch === openTagQuote) {
            openTagQuote = null;
          }
        } else if (ch === '"' || ch === "'") {
          openTagQuote = ch;
        } else if (ch === ">") {
          const stamped = stampNonceOnScriptOpenTag(openTagBuf, nonce);
          out += stamped;
          const isSelfClosing = /\/\s*>$/.test(openTagBuf);
          openTagBuf = "";
          openTagQuote = null;
          state = isSelfClosing ? "TEXT" : "SCRIPT_BODY";
          continue;
        }

        if (openTagBuf.length > MAX_SCRIPT_OPEN_TAG_LEN) {
          out += openTagBuf;
          openTagBuf = "";
          openTagQuote = null;
          state = "TEXT";
        }
      } else if (state === "SCRIPT_BODY") {
        const lowerSlice = text.toLowerCase();
        const closeIdx = lowerSlice.indexOf("</script", i);
        if (closeIdx !== -1) {
          if (closeIdx + 8 < len) {
            const nextCh = text[closeIdx + 8];
            if (
              nextCh === ">" ||
              nextCh === "/" ||
              nextCh === " " ||
              nextCh === "\t" ||
              nextCh === "\n" ||
              nextCh === "\r" ||
              nextCh === "\f"
            ) {
              const gtIdx = text.indexOf(">", closeIdx + 8);
              if (gtIdx !== -1) {
                out += text.slice(i, gtIdx + 1);
                i = gtIdx + 1;
                state = "TEXT";
                continue;
              }
              if (isFinal) {
                out += text.slice(i);
                i = len;
                break;
              }
              out += text.slice(i, closeIdx);
              carry = text.slice(closeIdx);
              break;
            }
            // False match like `</scripting>`
            out += text.slice(i, closeIdx + 8);
            i = closeIdx + 8;
            continue;
          }
          if (isFinal) {
            out += text.slice(i);
            i = len;
            break;
          }
          out += text.slice(i, closeIdx);
          carry = text.slice(closeIdx);
          break;
        }

        if (isFinal) {
          out += text.slice(i);
          i = len;
          break;
        }
        const keep = Math.min(7, len - i);
        out += text.slice(i, len - keep);
        carry = text.slice(len - keep);
        break;
      }
    }

    if (isFinal) {
      if (openTagBuf) {
        out += openTagBuf;
        openTagBuf = "";
      }
      if (carry) {
        out += carry;
        carry = "";
      }
    }
    return out;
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

/**
 * Convenience string helper for tests / static HTML stamping.
 * @param {string} html
 * @param {string} nonce
 * @returns {string}
 */
export function injectCspNonceIntoHtmlString(html, nonce) {
  const cleanNonce = sanitizeCspNonce(nonce);
  if (!cleanNonce || typeof html !== "string" || !html) return html;
  const rewriter = createCspNonceHtmlRewriter(cleanNonce);
  return rewriter.write(html) + rewriter.end();
}

/**
 * Wraps a `text/html` Web `Response` in a zero-buffering `TransformStream` that stamps
 * `nonce="..."` onto all `<script>` opening tags at HTTP delivery time.
 * Returns the original `Response` untouched when no valid nonce is present or when the
 * response is not uncompressed `text/html`.
 *
 * @param {Response} response
 * @param {string | null | undefined} nonce
 * @returns {Response}
 */
export function applyCspNonceToHtmlResponse(response, nonce) {
  const cleanNonce = sanitizeCspNonce(nonce);
  if (!cleanNonce || !(response instanceof Response) || !response.body) {
    return response;
  }
  if (response.status === 204 || response.status === 304) {
    return response;
  }
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (!contentType.includes("text/html")) {
    return response;
  }
  const contentEncoding = (response.headers.get("content-encoding") || "").trim().toLowerCase();
  if (contentEncoding && contentEncoding !== "identity") {
    return response;
  }

  const rewriter = createCspNonceHtmlRewriter(cleanNonce);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  const transform = new TransformStream({
    transform(chunk, controller) {
      const text =
        typeof chunk === "string"
          ? chunk
          : decoder.decode(chunk, { stream: true });
      const stamped = rewriter.write(text);
      if (stamped) {
        controller.enqueue(encoder.encode(stamped));
      }
    },
    flush(controller) {
      const tail = decoder.decode();
      let finalStr = "";
      if (tail) finalStr += rewriter.write(tail);
      finalStr += rewriter.end();
      if (finalStr) {
        controller.enqueue(encoder.encode(finalStr));
      }
    },
  });

  const headers = new Headers(response.headers);
  headers.delete("content-length");

  return new Response(response.body.pipeThrough(transform), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  sanitizeCspNonce,
  extractNonceFromCspHeader,
  resolveCspNonce,
  createCspNonceHtmlRewriter,
  injectCspNonceIntoHtmlString,
  applyCspNonceToHtmlResponse,
};
