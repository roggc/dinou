// dinou/core/http-adapter.js
// Bidirectional adapter between Node.js HTTP (IncomingMessage/ServerResponse)
// and WHATWG Web Standards (Request/Response/ReadableStream).

import { Readable } from "node:stream";

const DINOU_RAW_BODY = Symbol.for("dinou.rawResponseBody");

/**
 * Converts a Node.js IncomingMessage / Express Request into a standard Web Request.
 * When `res` (ServerResponse) is provided, wires `request.signal` to abort cleanly
 * on premature client disconnect (SSE / long-lived streams / cancelled fetches)
 * without leaking listeners across HTTP/1.1 keep-alive connections.
 * @param {import('express').Request | import('http').IncomingMessage} req
 * @param {import('express').Response | import('http').ServerResponse} [res]
 * @returns {Request}
 */
function nodeToWebRequest(req, res) {
  const protocol = req.headers["x-forwarded-proto"] || (req.socket?.encrypted ? "https" : "http");
  const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  const url = new URL(req.originalUrl || req.url || "/", `${protocol}://${host}`).href;

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }

  const method = req.method || "GET";
  const isBodyAllowed = method !== "GET" && method !== "HEAD";

  let body = null;
  if (isBodyAllowed) {
    if (req.body && typeof req.body === "object" && !(req.body instanceof Buffer)) {
      const contentType = req.headers["content-type"] || "";
      if (contentType.includes("application/json")) {
        body = JSON.stringify(req.body);
      } else {
        body = JSON.stringify(req.body);
      }
    } else if (Buffer.isBuffer(req.body) || typeof req.body === "string") {
      body = req.body;
    } else if (typeof req.on === "function") {
      // If body hasn't been consumed yet, wrap Node stream into Web ReadableStream
      body = Readable.toWeb(req);
    }
  }

  let abortController = null;
  let retainedWebRequest = null;
  let attachAbortListeners = false;
  const hasAbortSources = Boolean(
    (req && typeof req.once === "function") ||
      (res && typeof res.once === "function")
  );
  if (hasAbortSources && typeof AbortController === "function") {
    abortController = new AbortController();
    const removeListenerSafe = (emitter, event, fn) => {
      if (!emitter) return;
      if (typeof emitter.off === "function") {
        emitter.off(event, fn);
      } else if (typeof emitter.removeListener === "function") {
        emitter.removeListener(event, fn);
      }
    };
    const cleanup = () => {
      removeListenerSafe(req, "aborted", onAbort);
      removeListenerSafe(res, "close", onResClose);
      removeListenerSafe(res, "finish", cleanup);
      retainedWebRequest = null;
    };
    const onAbort = () => {
      const keepRequest = retainedWebRequest;
      cleanup();
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
      if (keepRequest && !keepRequest.signal.aborted) {
        // keepRequest retains Undici's WeakRef(Request) across abort().
      }
    };
    const onResClose = () => {
      const keepRequest = retainedWebRequest;
      const abortedPrematurely = Boolean(res && !res.writableEnded);
      cleanup();
      if (abortedPrematurely && !abortController.signal.aborted) {
        abortController.abort();
      }
      if (keepRequest && !keepRequest.signal.aborted) {
        // keepRequest retains Undici's WeakRef(Request) across abort().
      }
    };
    if (req?.aborted || (res && res.destroyed && !res.writableEnded)) {
      abortController.abort();
    } else {
      attachAbortListeners = true;
      if (req && typeof req.once === "function") {
        req.once("aborted", onAbort);
      }
      if (res && typeof res.once === "function") {
        res.once("close", onResClose);
        res.once("finish", cleanup);
      }
    }
  }

  const init = {
    method,
    headers,
    body: isBodyAllowed ? body : null,
    ...(abortController ? { signal: abortController.signal } : {}),
  };

  // Node.js fetch / undici requires duplex: 'half' when streaming request bodies
  if (body && typeof body.getReader === "function") {
    init.duplex = "half";
  }

  const webRequest = new Request(url, init);
  if (attachAbortListeners) {
    // Keep a strong reference to `webRequest` until the response finishes or
    // closes (`cleanup()`). In Node.js / Undici, `new Request(url, { signal })`
    // forwards aborts from `init.signal` through a WeakRef to the `Request`
    // instance itself (not just `request.signal`); once `sendWebResponseToNode()`
    // returns after starting an async streaming pump (e.g. SSE), V8 GC can
    // collect `webRequest` mid-stream, silently dropping `request.signal` abort
    // propagation even when `"abort"` listeners are attached.
    retainedWebRequest = webRequest;
  }
  return webRequest;
}

/**
 * Sends a standard Web Response into a Node.js ServerResponse / Express Response.
 * @param {Response} webResponse 
 * @param {import('express').Response | import('http').ServerResponse} res 
 */
async function sendWebResponseToNode(webResponse, res) {
  res.statusCode = webResponse.status;
  if (webResponse.statusText) {
    res.statusMessage = webResponse.statusText;
  }

  // Handle cookies (multiple Set-Cookie headers) while preserving any Set-Cookie
  // already appended by upstream Node configureServer middlewares.
  const appendSetCookies = (newCookies) => {
    if (!newCookies || newCookies.length === 0) return;
    const existing =
      typeof res.getHeader === "function" ? res.getHeader("Set-Cookie") : undefined;
    if (!existing) {
      res.setHeader("Set-Cookie", newCookies);
      return;
    }
    const existingArr = Array.isArray(existing) ? existing : [String(existing)];
    res.setHeader("Set-Cookie", [...existingArr, ...newCookies]);
  };

  if (typeof webResponse.headers.getSetCookie === "function") {
    const cookies = webResponse.headers.getSetCookie();
    if (cookies && cookies.length > 0) {
      appendSetCookies(cookies);
    }
  }

  const existingContentEncoding =
    typeof res.getHeader === "function" ? res.getHeader("content-encoding") : undefined;
  const hasMiddlewareCompression =
    Boolean(existingContentEncoding) &&
    String(existingContentEncoding).trim().toLowerCase() !== "identity";

  for (const [key, value] of webResponse.headers.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey === "set-cookie") {
      if (typeof webResponse.headers.getSetCookie !== "function") {
        appendSetCookies([value]);
      }
    } else if (lowerKey === "content-encoding") {
      // Never clobber an active compression middleware's Content-Encoding (gzip/br) with "identity"
      if (hasMiddlewareCompression && String(value).trim().toLowerCase() === "identity") {
        continue;
      }
      res.setHeader(key, value);
    } else if (lowerKey === "content-length") {
      // Never emit an uncompressed Content-Length when compression middleware is transforming the body
      if (hasMiddlewareCompression) {
        continue;
      }
      res.setHeader(key, value);
    } else if (lowerKey === "vary") {
      const existingVary =
        typeof res.getHeader === "function" ? res.getHeader("vary") : undefined;
      if (existingVary) {
        const merged = [];
        const seen = new Set();
        const addTokens = (raw) => {
          const list = Array.isArray(raw) ? raw : [String(raw)];
          for (const item of list) {
            for (const tok of String(item).split(",")) {
              const t = tok.trim();
              if (!t) continue;
              const tl = t.toLowerCase();
              if (!seen.has(tl)) {
                seen.add(tl);
                merged.push(t);
              }
            }
          }
        };
        addTokens(existingVary);
        addTokens(value);
        res.setHeader("Vary", merged.join(", "));
      } else {
        res.setHeader(key, value);
      }
    } else {
      res.setHeader(key, value);
    }
  }

  const incomingReq = res?.req;
  const reqMethod = String(incomingReq?.method || "").toUpperCase();
  const reqHasUnreadBody = Boolean(
    incomingReq &&
      reqMethod !== "GET" &&
      reqMethod !== "HEAD" &&
      !incomingReq.complete &&
      (incomingReq.headers?.["transfer-encoding"] ||
        Number(incomingReq.headers?.["content-length"] || 0) > 0)
  );
  if (reqHasUnreadBody || webResponse.status === 413) {
    // RFC 9112 §9.6: when responding before consuming the full request body
    // (e.g. 413 Payload Too Large or early 403 CSRF rejection), close the
    // HTTP/1.1 connection so pooled keep-alive clients/proxies never reuse a
    // socket with unread body bytes still queued on the wire.
    res.setHeader("Connection", "close");
  }

  if (reqMethod === "HEAD") {
    if (
      !webResponse[DINOU_RAW_BODY] &&
      webResponse.body &&
      typeof webResponse.body.cancel === "function"
    ) {
      try {
        const cancelResult = webResponse.body.cancel();
        if (cancelResult && typeof cancelResult.catch === "function") {
          cancelResult.catch(() => {});
        }
      } catch (_) {}
    }
    return res.end();
  }

  const rawBuf = webResponse[DINOU_RAW_BODY];
  if (rawBuf && (Buffer.isBuffer(rawBuf) || rawBuf instanceof Uint8Array)) {
    if (res.destroyed || res.writableEnded) {
      return;
    }
    const nodeBuf = Buffer.isBuffer(rawBuf)
      ? rawBuf
      : Buffer.from(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
    const existingContentLength =
      typeof res.getHeader === "function"
        ? res.getHeader("content-length")
        : webResponse.headers.get("content-length");
    if (!hasMiddlewareCompression && !existingContentLength) {
      const rawResCe =
        typeof res.getHeader === "function"
          ? res.getHeader("content-encoding")
          : webResponse.headers.get("content-encoding");
      const resCe = String(rawResCe || "")
        .trim()
        .toLowerCase();
      if (!resCe || resCe === "identity") {
        res.setHeader("Content-Length", String(nodeBuf.byteLength));
      }
    }
    res.end(nodeBuf);
    return;
  }

  if (!webResponse.body) {
    return res.end();
  }

  if (typeof webResponse.body.getReader === "function") {
    if (res.destroyed || res.writableEnded) {
      if (typeof webResponse.body.cancel === "function") {
        try {
          const cancelResult = webResponse.body.cancel();
          if (cancelResult && typeof cancelResult.catch === "function") {
            cancelResult.catch(() => {});
          }
        } catch (_) {}
      }
      return;
    }
    const reader = webResponse.body.getReader();
    let clientClosed = false;
    const cancelReaderOnce = () => {
      if (clientClosed) return;
      clientClosed = true;
      try {
        const cancelRes = reader.cancel();
        if (cancelRes && typeof cancelRes.catch === "function") {
          cancelRes.catch(() => {});
        }
      } catch (_) {}
    };
    const onResClose = () => {
      if (!res.writableEnded) {
        cancelReaderOnce();
      }
    };
    const cleanup = () => {
      if (typeof res.off === "function") {
        res.off("close", onResClose);
      } else if (typeof res.removeListener === "function") {
        res.removeListener("close", onResClose);
      }
    };
    if (typeof res.once === "function") {
      res.once("close", onResClose);
    }
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (clientClosed || res.destroyed || res.writableEnded) {
            cancelReaderOnce();
            break;
          }
          if (value && value.byteLength > 0) {
            const chunk = Buffer.isBuffer(value)
              ? value
              : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            const canContinue = res.write(chunk);
            if (typeof res.flush === "function") {
              try {
                res.flush();
              } catch (_) {}
            }
            if (!canContinue && !clientClosed && !res.destroyed && !res.writableEnded) {
              await new Promise((resolve) => {
                const onReady = () => {
                  if (typeof res.off === "function") {
                    res.off("drain", onReady);
                    res.off("close", onReady);
                    res.off("error", onReady);
                  } else if (typeof res.removeListener === "function") {
                    res.removeListener("drain", onReady);
                    res.removeListener("close", onReady);
                    res.removeListener("error", onReady);
                  }
                  resolve();
                };
                if (typeof res.once === "function") {
                  res.once("drain", onReady);
                  res.once("close", onReady);
                  res.once("error", onReady);
                } else {
                  resolve();
                }
              });
            }
          }
        }
        if (!clientClosed && !res.destroyed && !res.writableEnded) {
          res.end();
        }
      } catch (err) {
        const isBenignAbort =
          clientClosed ||
          res.destroyed ||
          res.writableEnded ||
          err?.code === "ERR_STREAM_PREMATURE_CLOSE" ||
          err?.code === "ECONNRESET" ||
          err?.name === "AbortError";
        if (isBenignAbort) {
          cancelReaderOnce();
        } else {
          console.error("[http-adapter] Error in response stream:", err);
          if (!res.headersSent) {
            res.statusCode = 500;
            res.end("Internal Server Error");
          } else {
            res.destroy(err);
          }
        }
      } finally {
        cleanup();
        try {
          reader.releaseLock();
        } catch (_) {}
      }
    })();
  } else {
    const arrayBuffer = await webResponse.arrayBuffer();
    res.end(Buffer.from(arrayBuffer));
  }
}

export {
  DINOU_RAW_BODY,
  nodeToWebRequest,
  sendWebResponseToNode,
};
export default {
  DINOU_RAW_BODY,
  nodeToWebRequest,
  sendWebResponseToNode,
};
