/**
 * Dinou Dev Error Overlay (Shadow DOM, zero external dependencies, dev-only).
 * Shared by Esbuild, Rollup (inlined into /__hmr_client__.js) and Webpack clients.
 *
 * Two-tier presentation:
 *  - Build Errors (Rose): blocking modal, minimizes to closable bottom-left pill, auto-clears on build-ok.
 *  - Runtime / Caught / Hydration Issues (Amber): non-blocking closable bottom-left pill, expands to modal on click.
 */

const DINOU_OVERLAY_TAG_ID = "dinou-dev-build-error-overlay";
const MAX_RUNTIME_ISSUES = 20;

const KNOWN_EXTENSION_ATTR_PATTERNS = [
  /^bis_skin_checked$/i,
  /^bis_register$/i,
  /^__processed_[0-9a-f-]+__$/i,
  /^data-new-gr-c-s-check-loaded$/i,
  /^data-gr-ext-installed$/i,
  /^data-gramm(?:_editor)?$/i,
  /^cz-shortcut-listen$/i,
  /^fdprocessedid$/i,
  /^data-darkreader-/i,
  /^data-lt-installed$/i,
  /^vsc-initialized$/i,
  /^data-arp-/i,
  /^data-extension-/i,
];

function isDinouOverlayDisabled() {
  return (
    typeof window !== "undefined" &&
    window.__DINOU_DEV_OVERLAY_DISABLED__ === true
  );
}

function escapeOverlayHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderCodeFrameHtml(frame) {
  if (!frame) return "";
  const lines = String(frame).replace(/\r\n/g, "\n").split("\n");
  const isSwcCaret = (l) => /^\s*[:·]\s*[\^~─┬╰]/.test(l);
  return lines
    .map((line, idx) => {
      const nextLine = lines[idx + 1] || "";
      const isHighlight =
        /^\s*>/.test(line) || (/^\s*\d+\s*[|│]/.test(line) && isSwcCaret(nextLine));
      const isCaret = /^\s*\|\s*[\^~]/.test(line) || isSwcCaret(line);
      const cls = isHighlight
        ? "dinou-frame-line dinou-frame-line-err"
        : isCaret
          ? "dinou-frame-line dinou-frame-line-caret"
          : "dinou-frame-line";
      return `<div class="${cls}">${escapeOverlayHtml(line) || " "}</div>`;
    })
    .join("");
}

function renderHydrationDiffHtml(diffText) {
  if (!diffText) return "";
  const lines = String(diffText).replace(/\r\n/g, "\n").split("\n");
  return lines
    .map((line) => {
      const trimmed = line.trimStart();
      let cls = "dinou-frame-line";
      if (trimmed.startsWith("- ") || trimmed === "-") {
        cls = "dinou-frame-line dinou-diff-del";
      } else if (trimmed.startsWith("+ ") || trimmed === "+") {
        cls = "dinou-frame-line dinou-diff-add";
      }
      return `<div class="${cls}">${escapeOverlayHtml(line) || " "}</div>`;
    })
    .join("");
}

function cleanClientRuntimeStack(stack) {
  if (!stack || typeof stack !== "string") return "";
  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "";
  const lines = stack.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  for (const raw of lines) {
    let line = raw;
    if (
      line.includes("__hmr_client__") ||
      line.includes("dev-error-overlay") ||
      line.includes("resolveErrorDev") ||
      line.includes("processFullStringRow") ||
      line.includes("processFullBinaryRow") ||
      line.includes("buildFakeCallStack") ||
      line.includes("createFakeFunction")
    ) {
      continue;
    }
    if (origin) {
      line = line.split(origin).join("");
    }
    line = line.replace(/\?(?:mtime|t|v)=[^:)\s]+/g, "");
    out.push(line);
    if (out.length >= 22) break;
  }
  return out.join("\n").trim();
}

function extractLocationFromRuntime(errOrStack, fallbackFile, fallbackLine, fallbackCol) {
  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "";
  const stripOrigin = (f) => {
    if (!f) return "";
    let s = String(f);
    if (origin && s.startsWith(origin)) {
      s = s.slice(origin.length);
    }
    return s.replace(/\?(?:mtime|t|v)=[^:)\s]+/g, "").replace(/^\/+/, "");
  };

  if (fallbackFile) {
    return {
      file: stripOrigin(fallbackFile),
      line: Number(fallbackLine) || 0,
      column: Number(fallbackCol) || 0,
    };
  }

  const stack =
    typeof errOrStack === "string"
      ? errOrStack
      : typeof errOrStack?.stack === "string"
        ? errOrStack.stack
        : "";
  if (stack) {
    for (const line of stack.split("\n")) {
      if (
        !line.includes("at ") ||
        line.includes("__hmr_client__") ||
        line.includes("dev-error-overlay") ||
        line.includes("node_modules") ||
        line.includes("node:internal") ||
        line.includes(".dinou/node-dev") ||
        line.includes(".dinou\\node-dev")
      ) {
        continue;
      }
      const m = line.match(/(?:https?:\/\/[^\s)]+|file:\/\/\/[^\s)]+|\/[^\s)]+):(\d+):(\d+)/);
      if (m) {
        const rawUrl = m[0].slice(0, m[0].lastIndexOf(":", m[0].lastIndexOf(":") - 1));
        return {
          file: stripOrigin(rawUrl),
          line: Number(m[1]) || 0,
          column: Number(m[2]) || 0,
        };
      }
    }
  }
  return { file: "", line: 0, column: 0 };
}

function isKnownExtensionAttr(attrName) {
  if (!attrName) return false;
  return KNOWN_EXTENSION_ATTR_PATTERNS.some((re) => re.test(attrName));
}

export function classifyHydrationDiff(diffText) {
  if (!diffText || typeof diffText !== "string") {
    return { likelyBrowserExtension: false, detectedExtensionAttrs: [] };
  }
  const lines = diffText.replace(/\r\n/g, "\n").split("\n");
  const diffLines = [];
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("- ") || trimmed.startsWith("+ ")) {
      diffLines.push(trimmed.slice(2).trim());
    }
  }
  if (diffLines.length === 0) {
    return { likelyBrowserExtension: false, detectedExtensionAttrs: [] };
  }

  const matchedAttrs = new Set();
  for (const content of diffLines) {
    // Expect an attribute assignment like `bis_skin_checked="1"` or boolean attr `fdprocessedid`
    const attrMatch = content.match(/^([a-zA-Z_:@][-a-zA-Z0-9_.:@]*)(?:\s*=|$)/);
    if (!attrMatch || !isKnownExtensionAttr(attrMatch[1])) {
      return { likelyBrowserExtension: false, detectedExtensionAttrs: [] };
    }
    matchedAttrs.add(attrMatch[1]);
  }

  return {
    likelyBrowserExtension: matchedAttrs.size > 0,
    detectedExtensionAttrs: Array.from(matchedAttrs),
  };
}

function isNoisyRuntimeError(message, filename, stack) {
  const msg = String(message || "");
  if (
    msg.includes("ResizeObserver loop completed") ||
    msg.includes("ResizeObserver loop limit exceeded")
  ) {
    return true;
  }
  if (msg === "Script error." && !filename && !stack) {
    return true;
  }
  const src = String(filename || stack || "");
  if (
    /^(?:chrome|moz|safari|safari-web)-extension:\/\//i.test(String(filename || "")) ||
    (!filename && /(?:chrome|moz|safari|safari-web)-extension:\/\//i.test(src) && !src.includes("localhost"))
  ) {
    return true;
  }
  return false;
}

function isBuiltInDinouErrorScreenVisible() {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector('[data-dinou-dev-error-screen="true"]'));
}

let dinouOverlayKeyHandler = null;
let dinouOverlayHadActiveBuildError = false;
let dinouBuildErrors = [];
let dinouBuildActiveIndex = 0;
let dinouBuildViewMode = "hidden"; // "modal" | "pill" | "hidden"

let dinouRuntimeIssues = [];
let dinouRuntimeActiveIndex = 0;
let dinouRuntimeViewMode = "hidden"; // "modal" | "pill" | "hidden"
let dinouRuntimeClearEpoch = 0;

let dinouHydrationWaitTimer = null;
let dinouInitialSsrErrorTimer = null;
let dinouBuiltInErrorObserver = null;
let dinouBuiltInErrorObserverTimer = null;
let dinouPendingSlotErrorCallbacks = [];
const dinouLoggedBuildErrorKeys = new Set();
const dinouSeenErrorObjects = typeof WeakSet !== "undefined" ? new WeakSet() : null;
const dinouReactReportedErrors = typeof WeakSet !== "undefined" ? new WeakSet() : null;

function cancelInitialSsrErrorCheck() {
  if (dinouInitialSsrErrorTimer !== null) {
    clearInterval(dinouInitialSsrErrorTimer);
    dinouInitialSsrErrorTimer = null;
  }
}

function stopBuiltInErrorScreenObserver() {
  if (dinouBuiltInErrorObserver) {
    try {
      dinouBuiltInErrorObserver.disconnect();
    } catch (e) {}
    dinouBuiltInErrorObserver = null;
  }
  if (dinouBuiltInErrorObserverTimer !== null) {
    clearTimeout(dinouBuiltInErrorObserverTimer);
    dinouBuiltInErrorObserverTimer = null;
  }
}

function pruneCaughtIssuesIfBuiltInScreenVisible() {
  if (!isBuiltInDinouErrorScreenVisible()) return false;
  stopBuiltInErrorScreenObserver();
  const prevLen = dinouRuntimeIssues.length;
  if (prevLen === 0) return true;
  dinouRuntimeIssues = dinouRuntimeIssues.filter(
    (it) => it.kind !== "caught" && it.kind !== "uncaught" && it.kind !== "server",
  );
  if (dinouRuntimeIssues.length !== prevLen) {
    if (dinouRuntimeIssues.length === 0) {
      dinouRuntimeActiveIndex = 0;
      dinouRuntimeViewMode = "hidden";
    } else if (dinouRuntimeActiveIndex >= dinouRuntimeIssues.length) {
      dinouRuntimeActiveIndex = 0;
    }
    renderActiveOverlayNow();
  }
  return true;
}

function watchForBuiltInErrorScreen() {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
  if (pruneCaughtIssuesIfBuiltInScreenVisible()) return;
  stopBuiltInErrorScreenObserver();
  const target = document.documentElement || document.body;
  if (!target) return;
  dinouBuiltInErrorObserver = new MutationObserver(() => {
    pruneCaughtIssuesIfBuiltInScreenVisible();
  });
  dinouBuiltInErrorObserver.observe(target, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-dinou-dev-error-screen"],
  });
  dinouBuiltInErrorObserverTimer = setTimeout(() => {
    stopBuiltInErrorScreenObserver();
  }, 3000);
}

function cancelDinouHydrationWait() {
  if (dinouHydrationWaitTimer !== null) {
    clearInterval(dinouHydrationWaitTimer);
    dinouHydrationWaitTimer = null;
  }
}

function detachDinouOverlayKeyHandler() {
  if (dinouOverlayKeyHandler && typeof window !== "undefined") {
    window.removeEventListener("keydown", dinouOverlayKeyHandler, true);
    dinouOverlayKeyHandler = null;
  }
}

function removeOverlayHost() {
  if (typeof document === "undefined") return;
  const el = document.getElementById(DINOU_OVERLAY_TAG_ID);
  if (el) el.remove();
  detachDinouOverlayKeyHandler();
}

function getBuildErrorConsoleKey(err) {
  return `${err?.file || ""}:${err?.line || 0}:${err?.column || 0}:${err?.message || ""}`;
}

function getRuntimeIssueFingerprint(issue) {
  const firstStackLine = String(issue.stack || "")
    .split("\n")
    .find((l) => l.trim().startsWith("at ")) || "";
  return `${issue.kind || "runtime"}::${issue.source || ""}::${issue.message || ""}::${firstStackLine.trim()}`;
}

function getActiveChannel() {
  if (dinouBuildErrors.length > 0 && dinouBuildViewMode !== "hidden") {
    return "build";
  }
  if (dinouRuntimeIssues.length > 0 && dinouRuntimeViewMode !== "hidden") {
    return "runtime";
  }
  return null;
}

function renderActiveOverlayNow() {
  if (typeof document === "undefined") return;
  if (isDinouOverlayDisabled()) {
    removeOverlayHost();
    return;
  }

  const channel = getActiveChannel();
  if (!channel) {
    removeOverlayHost();
    return;
  }

  if (channel === "build") {
    if (dinouBuildViewMode === "pill") {
      renderMinimizedPill("build");
    } else {
      renderModal("build", dinouBuildActiveIndex);
    }
    return;
  }

  if (dinouRuntimeViewMode === "modal") {
    renderModal("runtime", dinouRuntimeActiveIndex);
  } else {
    renderMinimizedPill("runtime");
  }
}

function scheduleHydrationSafeRender() {
  if (typeof document === "undefined" || isDinouOverlayDisabled()) return;
  cancelDinouHydrationWait();

  if (document.body?.getAttribute("data-hydrated") === "true") {
    renderActiveOverlayNow();
    return;
  }

  let attempts = 0;
  dinouHydrationWaitTimer = setInterval(() => {
    attempts++;
    if (!getActiveChannel()) {
      cancelDinouHydrationWait();
      return;
    }
    if (document.body?.getAttribute("data-hydrated") === "true" || attempts >= 20) {
      cancelDinouHydrationWait();
      renderActiveOverlayNow();
    }
  }, 50);
}

function renderMinimizedPill(channel) {
  if (typeof document === "undefined") return;
  detachDinouOverlayKeyHandler();

  const isBuild = channel === "build";
  const items = isBuild ? dinouBuildErrors : dinouRuntimeIssues;
  const total = items.length;
  if (total === 0) {
    removeOverlayHost();
    return;
  }

  let label;
  if (isBuild) {
    label = total === 1 ? "1 Build Error" : `${total} Build Errors`;
  } else {
    const allHydration = items.every((it) => it.kind === "hydration");
    const allServer = items.every((it) => it.kind === "server");
    if (allHydration) {
      label = total === 1 ? "1 Hydration Warning" : `${total} Hydration Warnings`;
    } else if (allServer) {
      label = total === 1 ? "1 Server Error" : `${total} Server Errors`;
    } else {
      label = total === 1 ? "1 Runtime Issue" : `${total} Runtime Issues`;
    }
  }

  const bg = isBuild ? "#e11d48" : "#d97706";
  const bgHover = isBuild ? "#be123c" : "#b45309";
  const shadowColor = isBuild ? "rgba(225, 29, 72, 0.52)" : "rgba(217, 119, 6, 0.50)";
  const dotBg = isBuild ? "#ffe4e6" : "#fef3c7";
  const dotRing = isBuild ? "rgba(255, 228, 230, 0.30)" : "rgba(254, 243, 199, 0.32)";
  const closeTitle = isBuild
    ? "Hide badge (reload page to restore overlay)"
    : "Clear runtime issues";

  let host = document.getElementById(DINOU_OVERLAY_TAG_ID);
  if (!host) {
    host = document.createElement("div");
    host.id = DINOU_OVERLAY_TAG_ID;
    (document.body || document.documentElement).appendChild(host);
  }
  host.style.cssText =
    "position:fixed;left:16px;bottom:16px;z-index:2147483647;display:block;pointer-events:auto;";

  const shadow = host.shadowRoot || host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>
      :host {
        all: initial;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      * { box-sizing: border-box; }
      .pill-wrap {
        display: inline-flex;
        align-items: center;
        background: ${bg};
        color: #ffffff;
        border: 1px solid rgba(255, 255, 255, 0.22);
        border-radius: 9999px;
        box-shadow: 0 10px 28px -4px ${shadowColor}, 0 4px 10px rgba(0, 0, 0, 0.35);
        overflow: hidden;
        animation: dinouPillIn 160ms ease-out;
        transition: transform 140ms ease, box-shadow 140ms ease;
      }
      .pill-wrap:hover {
        transform: translateY(-1px);
      }
      .reopen-btn {
        appearance: none;
        border: none;
        background: transparent;
        color: #ffffff;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 8px 10px 8px 13px;
        font-size: 12.5px;
        font-weight: 650;
        letter-spacing: 0.01em;
        cursor: pointer;
        transition: background 120ms ease;
      }
      .reopen-btn:hover {
        background: ${bgHover};
      }
      .dot {
        width: 8px;
        height: 8px;
        border-radius: 9999px;
        background: ${dotBg};
        box-shadow: 0 0 0 3px ${dotRing};
        flex-shrink: 0;
      }
      .pill-sep {
        width: 1px;
        height: 16px;
        background: rgba(255, 255, 255, 0.25);
        flex-shrink: 0;
      }
      .pill-close-btn {
        appearance: none;
        border: none;
        background: transparent;
        color: rgba(255, 255, 255, 0.88);
        font-size: 15px;
        line-height: 1;
        padding: 7px 11px 7px 9px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        transition: background 120ms ease, color 120ms ease;
      }
      .pill-close-btn:hover {
        background: ${bgHover};
        color: #ffffff;
      }
      @keyframes dinouPillIn {
        from { opacity: 0; transform: translateY(6px) scale(0.96); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
    </style>
    <div class="pill-wrap" data-channel="${channel}">
      <button
        type="button"
        class="reopen-btn"
        id="dinou-reopen-btn"
        title="Open Dinou Error Overlay"
        aria-label="Open ${escapeOverlayHtml(label)}"
      >
        <span class="dot" aria-hidden="true"></span>
        <span>${escapeOverlayHtml(label)}</span>
      </button>
      <span class="pill-sep" aria-hidden="true"></span>
      <button
        type="button"
        class="pill-close-btn"
        id="dinou-pill-close-btn"
        title="${escapeOverlayHtml(closeTitle)}"
        aria-label="${escapeOverlayHtml(closeTitle)}"
      >&times;</button>
    </div>
  `;

  const reopenBtn = shadow.getElementById("dinou-reopen-btn");
  if (reopenBtn) {
    reopenBtn.addEventListener("click", () => {
      if (isBuild) {
        dinouBuildViewMode = "modal";
      } else {
        dinouRuntimeViewMode = "modal";
      }
      renderActiveOverlayNow();
    });
  }

  const pillCloseBtn = shadow.getElementById("dinou-pill-close-btn");
  if (pillCloseBtn) {
    pillCloseBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      if (isBuild) {
        dinouBuildViewMode = "hidden";
      } else {
        dinouRuntimeIssues = [];
        dinouRuntimeActiveIndex = 0;
        dinouRuntimeViewMode = "hidden";
      }
      renderActiveOverlayNow();
    });
  }
}

function renderModal(channel, index) {
  if (typeof document === "undefined") return;

  const isBuild = channel === "build";
  const items = isBuild ? dinouBuildErrors : dinouRuntimeIssues;
  if (items.length === 0) {
    removeOverlayHost();
    return;
  }

  const total = items.length;
  const activeIdx = ((index % total) + total) % total;
  if (isBuild) {
    dinouBuildActiveIndex = activeIdx;
  } else {
    dinouRuntimeActiveIndex = activeIdx;
  }
  const error = items[activeIdx];

  const title =
    error.title ||
    (isBuild
      ? "Dinou Build Error"
      : error.kind === "hydration"
        ? "Dinou Hydration Warning"
        : "Dinou Runtime Issue");
  const source = error.source || (isBuild ? "Compiler" : "Runtime");
  const message = error.message || (isBuild ? "Compilation failed." : "Runtime error.");
  const file = error.file || "";
  const locationSuffix =
    file && error.line
      ? `:${error.line}${error.column ? `:${error.column}` : ""}`
      : "";
  const fullLocation = file ? `${file}${locationSuffix}` : "";
  const frame = error.frame || "";
  const hydrationDiff = error.hydration?.diff || "";
  const likelyExt = Boolean(error.hydration?.likelyBrowserExtension);
  const extAttrs = Array.isArray(error.hydration?.detectedExtensionAttrs)
    ? error.hydration.detectedExtensionAttrs
    : [];
  const stack = !frame && error.stack ? error.stack : "";
  const componentStack = error.componentStack || "";
  const count = Number(error.count || 1);
  const hasMultiple = total > 1;

  // Color palette: Rose for Build Errors, Amber for Runtime / Hydration Issues
  const borderAccent = isBuild ? "rgba(244, 63, 94, 0.38)" : "rgba(245, 158, 11, 0.42)";
  const accentGrad = isBuild
    ? "linear-gradient(90deg, #e11d48, #fb7185, #f43f5e)"
    : "linear-gradient(90deg, #d97706, #fbbf24, #f59e0b)";
  const headerBg = isBuild ? "rgba(225, 29, 72, 0.08)" : "rgba(217, 119, 6, 0.10)";
  const badgeBg = isBuild ? "#e11d48" : "#d97706";
  const locColor = isBuild ? "#fda4af" : "#fcd34d";
  const locBg = isBuild ? "rgba(244, 63, 94, 0.12)" : "rgba(245, 158, 11, 0.12)";
  const locBorder = isBuild ? "rgba(244, 63, 94, 0.25)" : "rgba(245, 158, 11, 0.28)";

  let host = document.getElementById(DINOU_OVERLAY_TAG_ID);
  if (!host) {
    host = document.createElement("div");
    host.id = DINOU_OVERLAY_TAG_ID;
    (document.body || document.documentElement).appendChild(host);
  }
  host.style.cssText =
    "position:fixed;inset:0;z-index:2147483647;display:block;pointer-events:auto;";

  const shadow = host.shadowRoot || host.attachShadow({ mode: "open" });

  const copyPayload = [
    `${title} (${source})${hasMultiple ? ` [${activeIdx + 1}/${total}]` : ""}${count > 1 ? ` (×${count})` : ""}`,
    fullLocation ? `File: ${fullLocation}` : "",
    message,
    frame || hydrationDiff || stack,
    componentStack ? `Component Stack:\n${componentStack}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  shadow.innerHTML = `
    <style>
      :host {
        all: initial;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      * { box-sizing: border-box; }
      .backdrop {
        position: fixed;
        inset: 0;
        background: rgba(9, 13, 24, 0.80);
        backdrop-filter: blur(6px);
        -webkit-backdrop-filter: blur(6px);
        display: flex;
        align-items: flex-start;
        justify-content: center;
        padding: 40px 20px;
        overflow-y: auto;
        animation: dinouFadeIn 140ms ease-out;
      }
      @keyframes dinouFadeIn {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      .card {
        width: 100%;
        max-width: 880px;
        background: #0f172a;
        color: #f8fafc;
        border: 1px solid ${borderAccent};
        border-radius: 14px;
        box-shadow: 0 24px 60px -12px rgba(0, 0, 0, 0.65);
        overflow: hidden;
      }
      .accent {
        height: 4px;
        background: ${accentGrad};
      }
      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
        padding: 16px 20px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.14);
        background: ${headerBg};
      }
      .badges {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        min-width: 0;
      }
      .badge-primary {
        background: ${badgeBg};
        color: #ffffff;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.03em;
        text-transform: uppercase;
        padding: 3px 9px;
        border-radius: 9999px;
      }
      .badge-source {
        background: rgba(148, 163, 184, 0.14);
        color: #cbd5e1;
        border: 1px solid rgba(148, 163, 184, 0.22);
        font-size: 11px;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 6px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      }
      .badge-count {
        background: rgba(245, 158, 11, 0.18);
        color: #fde68a;
        border: 1px solid rgba(245, 158, 11, 0.35);
        font-size: 11px;
        font-weight: 700;
        padding: 2px 7px;
        border-radius: 9999px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      }
      .pager {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        background: rgba(15, 23, 42, 0.78);
        border: 1px solid rgba(148, 163, 184, 0.24);
        border-radius: 8px;
        padding: 2px;
      }
      .pager-btn {
        appearance: none;
        border: none;
        background: transparent;
        color: #e2e8f0;
        font-size: 13px;
        line-height: 1;
        padding: 4px 8px;
        border-radius: 6px;
        cursor: pointer;
        transition: background 120ms ease, color 120ms ease;
      }
      .pager-btn:hover {
        background: rgba(51, 65, 85, 0.95);
        color: #ffffff;
      }
      .pager-count {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 11.5px;
        font-weight: 600;
        color: #cbd5e1;
        padding: 0 6px;
        user-select: none;
      }
      .header-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-shrink: 0;
      }
      .btn {
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.24);
        background: rgba(30, 41, 59, 0.85);
        color: #e2e8f0;
        font-size: 12px;
        font-weight: 500;
        padding: 5px 10px;
        border-radius: 7px;
        cursor: pointer;
        transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
      }
      .btn:hover {
        background: rgba(51, 65, 85, 0.95);
        border-color: rgba(148, 163, 184, 0.45);
        color: #ffffff;
      }
      .body {
        padding: 20px;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .location {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 12.5px;
        color: ${locColor};
        background: ${locBg};
        border: 1px solid ${locBorder};
        padding: 6px 10px;
        border-radius: 8px;
        word-break: break-all;
        width: fit-content;
        max-width: 100%;
      }
      .message {
        margin: 0;
        font-size: 16px;
        line-height: 1.45;
        font-weight: 650;
        color: #ffffff;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .ext-banner {
        background: rgba(56, 189, 248, 0.12);
        border: 1px solid rgba(56, 189, 248, 0.30);
        border-radius: 9px;
        padding: 10px 14px;
        font-size: 12.5px;
        line-height: 1.5;
        color: #bae6fd;
      }
      .ext-banner code {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        background: rgba(15, 23, 42, 0.65);
        padding: 1px 5px;
        border-radius: 4px;
        color: #e0f2fe;
      }
      .section-label {
        font-size: 11px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: #94a3b8;
        margin: 2px 0 -8px;
      }
      .frame {
        margin: 0;
        background: #020617;
        border: 1px solid rgba(148, 163, 184, 0.16);
        border-radius: 10px;
        padding: 14px 0;
        overflow-x: auto;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 12.5px;
        line-height: 1.6;
        color: #cbd5e1;
      }
      .dinou-frame-line {
        padding: 0 16px;
        white-space: pre;
      }
      .dinou-frame-line-err {
        background: rgba(225, 29, 72, 0.22);
        color: #fff1f2;
        border-left: 3px solid #f43f5e;
        padding-left: 13px;
        font-weight: 600;
      }
      .dinou-frame-line-caret {
        color: #fb7185;
        font-weight: 700;
      }
      .dinou-diff-del {
        background: rgba(225, 29, 72, 0.18);
        color: #fda4af;
        border-left: 3px solid #f43f5e;
        padding-left: 13px;
      }
      .dinou-diff-add {
        background: rgba(16, 185, 129, 0.16);
        color: #6ee7b7;
        border-left: 3px solid #10b981;
        padding-left: 13px;
      }
      .stack {
        margin: 0;
        background: #020617;
        border: 1px solid rgba(148, 163, 184, 0.16);
        border-radius: 10px;
        padding: 14px 16px;
        overflow-x: auto;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 12px;
        line-height: 1.55;
        color: #cbd5e1;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
        padding: 12px 20px;
        border-top: 1px solid rgba(148, 163, 184, 0.12);
        background: rgba(15, 23, 42, 0.6);
        font-size: 12px;
        color: #94a3b8;
      }
      kbd {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 11px;
        padding: 1px 5px;
        border-radius: 4px;
        border: 1px solid rgba(148, 163, 184, 0.3);
        background: rgba(30, 41, 59, 0.9);
        color: #e2e8f0;
      }
    </style>
    <div class="backdrop" part="backdrop">
      <div class="card" role="alertdialog" aria-modal="true" aria-label="${escapeOverlayHtml(title)}" data-channel="${channel}">
        <div class="accent"></div>
        <div class="header">
          <div class="badges">
            <span class="badge-primary">${escapeOverlayHtml(title)}</span>
            <span class="badge-source">${escapeOverlayHtml(source)}</span>
            ${count > 1 ? `<span class="badge-count" title="Occurred ${count} times">&times;${count}</span>` : ""}
            ${
              hasMultiple
                ? `<div class="pager" aria-label="Error pagination">
              <button type="button" class="pager-btn" id="dinou-prev-btn" title="Previous (${isBuild ? "error" : "issue"}) (←)" aria-label="Previous">&larr;</button>
              <span class="pager-count" id="dinou-pager-count">${activeIdx + 1} / ${total}</span>
              <button type="button" class="pager-btn" id="dinou-next-btn" title="Next (${isBuild ? "error" : "issue"}) (→)" aria-label="Next">&rarr;</button>
            </div>`
                : ""
            }
          </div>
          <div class="header-actions">
            <button type="button" class="btn" id="dinou-copy-btn">Copy</button>
            <button type="button" class="btn" id="dinou-close-btn" title="Minimize to badge (Esc)">&times; Dismiss</button>
          </div>
        </div>
        <div class="body">
          ${fullLocation ? `<div class="location">${escapeOverlayHtml(fullLocation)}</div>` : ""}
          <p class="message">${escapeOverlayHtml(message)}</p>
          ${
            likelyExt
              ? `<div class="ext-banner">
            All detected attribute differences (${extAttrs.map((a) => `<code>${escapeOverlayHtml(a)}</code>`).join(", ")}) match known browser-extension injections. Production React 19 ignores attribute diffs during hydration; verify in an Incognito window or disable extensions on <code>localhost</code>.
          </div>`
              : ""
          }
          ${frame ? `<pre class="frame">${renderCodeFrameHtml(frame)}</pre>` : ""}
          ${hydrationDiff ? `<pre class="frame">${renderHydrationDiffHtml(hydrationDiff)}</pre>` : ""}
          ${stack ? `<pre class="stack">${escapeOverlayHtml(stack)}</pre>` : ""}
          ${componentStack ? `<div class="section-label">Component Stack</div><pre class="stack">${escapeOverlayHtml(componentStack)}</pre>` : ""}
        </div>
        <div class="footer">
          <span>${
            isBuild
              ? `Fix the error${hasMultiple ? "s" : ""} and save — this overlay will close automatically.`
              : `Runtime issues clear automatically on your next HMR update, or via × on the badge.`
          }</span>
          <span>${hasMultiple ? `Use <kbd>&larr;</kbd> <kbd>&rarr;</kbd> to switch &middot; ` : ""}<kbd>Esc</kbd> to minimize</span>
        </div>
      </div>
    </div>
  `;

  const prevBtn = shadow.getElementById("dinou-prev-btn");
  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      renderModal(channel, activeIdx - 1);
    });
  }

  const nextBtn = shadow.getElementById("dinou-next-btn");
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      renderModal(channel, activeIdx + 1);
    });
  }

  const closeBtn = shadow.getElementById("dinou-close-btn");
  if (closeBtn) {
    closeBtn.addEventListener("click", () => {
      if (isBuild) {
        dinouBuildViewMode = "pill";
      } else {
        dinouRuntimeViewMode = "pill";
      }
      renderActiveOverlayNow();
    });
  }

  const copyBtn = shadow.getElementById("dinou-copy-btn");
  if (copyBtn) {
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(copyPayload);
        copyBtn.textContent = "Copied!";
        setTimeout(() => {
          copyBtn.textContent = "Copy";
        }, 1500);
      } catch (e) {}
    });
  }

  detachDinouOverlayKeyHandler();
  dinouOverlayKeyHandler = (evt) => {
    if (!document.getElementById(DINOU_OVERLAY_TAG_ID)) {
      detachDinouOverlayKeyHandler();
      return;
    }
    if (evt.key === "Escape") {
      if (isBuild) {
        dinouBuildViewMode = "pill";
      } else {
        dinouRuntimeViewMode = "pill";
      }
      renderActiveOverlayNow();
    } else if (evt.key === "ArrowLeft" && items.length > 1) {
      evt.preventDefault();
      renderModal(channel, activeIdx - 1);
    } else if (evt.key === "ArrowRight" && items.length > 1) {
      evt.preventDefault();
      renderModal(channel, activeIdx + 1);
    }
  };
  window.addEventListener("keydown", dinouOverlayKeyHandler, true);
}

export function clearDinouRuntimeIssues() {
  dinouRuntimeClearEpoch++;
  dinouPendingSlotErrorCallbacks = [];
  cancelInitialSsrErrorCheck();
  stopBuiltInErrorScreenObserver();
  dinouRuntimeIssues = [];
  dinouRuntimeActiveIndex = 0;
  dinouRuntimeViewMode = "hidden";
  renderActiveOverlayNow();
}

export function clearDinouBuildErrorOverlay() {
  if (typeof document === "undefined") return;
  dinouRuntimeClearEpoch++;
  dinouPendingSlotErrorCallbacks = [];
  cancelDinouHydrationWait();
  cancelInitialSsrErrorCheck();
  stopBuiltInErrorScreenObserver();
  dinouBuildErrors = [];
  dinouBuildActiveIndex = 0;
  dinouBuildViewMode = "hidden";
  dinouLoggedBuildErrorKeys.clear();
  // Also clear stale runtime issues from the previously broken build
  dinouRuntimeIssues = [];
  dinouRuntimeActiveIndex = 0;
  dinouRuntimeViewMode = "hidden";
  removeOverlayHost();
  if (dinouOverlayHadActiveBuildError) {
    dinouOverlayHadActiveBuildError = false;
    console.info("[Dinou Dev] Build error resolved.");
  }
}

export function showDinouBuildErrorOverlay(errorOrErrors) {
  if (typeof document === "undefined" || !errorOrErrors || isDinouOverlayDisabled()) return;
  const list = Array.isArray(errorOrErrors)
    ? errorOrErrors.filter(Boolean)
    : [errorOrErrors];
  if (list.length === 0) return;

  dinouOverlayHadActiveBuildError = true;
  dinouBuildErrors = list;
  dinouBuildActiveIndex = 0;
  dinouBuildViewMode = "modal";

  const currentKeys = new Set();
  for (const err of list) {
    const key = getBuildErrorConsoleKey(err);
    currentKeys.add(key);
    if (!dinouLoggedBuildErrorKeys.has(key)) {
      dinouLoggedBuildErrorKeys.add(key);
      const source = err.source || "Compiler";
      const file = err.file || "";
      const locSuffix =
        file && err.line ? `:${err.line}${err.column ? `:${err.column}` : ""}` : "";
      const fullLoc = file ? `${file}${locSuffix}` : "";
      const msg = err.message || "Compilation failed.";
      const frame = err.frame || "";
      console.error(
        `[Dinou Build Error] (${source})${fullLoc ? ` ${fullLoc}` : ""}\n${msg}${frame ? `\n\n${frame}` : ""}`,
      );
    }
  }
  for (const prevKey of Array.from(dinouLoggedBuildErrorKeys)) {
    if (!currentKeys.has(prevKey)) {
      dinouLoggedBuildErrorKeys.delete(prevKey);
    }
  }

  scheduleHydrationSafeRender();
}

export function reportDinouRuntimeError(errOrMessage, meta = {}) {
  if (typeof document === "undefined" || isDinouOverlayDisabled()) return;
  if (!errOrMessage && !meta.message) return;

  const isErrObj = errOrMessage && typeof errOrMessage === "object";
  if (isErrObj) {
    if (errOrMessage.isDinouNavError || errOrMessage.name === "AbortError") {
      return;
    }
    if (!meta._fromWindowEvent) {
      if (dinouReactReportedErrors) {
        dinouReactReportedErrors.add(errOrMessage);
      }
      // React DEV's invokeGuardedCallbackDev dispatches a synthetic DOM event that
      // triggers window "error" before ErrorBoundary catches the render throw and
      // calls onCaughtError/onUncaughtError. Prune any superseded raw window entry.
      const prevLen = dinouRuntimeIssues.length;
      if (prevLen > 0) {
        dinouRuntimeIssues = dinouRuntimeIssues.filter(
          (it) => !(it._fromWindowEvent && it._errObj === errOrMessage),
        );
        if (dinouRuntimeIssues.length !== prevLen) {
          if (dinouRuntimeIssues.length === 0) {
            dinouRuntimeActiveIndex = 0;
            dinouRuntimeViewMode = "hidden";
          } else if (dinouRuntimeActiveIndex >= dinouRuntimeIssues.length) {
            dinouRuntimeActiveIndex = 0;
          }
          renderActiveOverlayNow();
        }
      }
    }
    if (dinouSeenErrorObjects) {
      if (
        meta._fromWindowEvent &&
        (dinouSeenErrorObjects.has(errOrMessage) ||
          dinouReactReportedErrors?.has(errOrMessage))
      ) {
        return;
      }
      dinouSeenErrorObjects.add(errOrMessage);
    }
  }

  const errName = isErrObj && errOrMessage.name ? String(errOrMessage.name) : "";
  const rawMsg =
    meta.message ||
    (isErrObj && errOrMessage.message
      ? String(errOrMessage.message)
      : String(errOrMessage ?? "Runtime error"));
  const displayMsg =
    errName && errName !== "Error" && !rawMsg.startsWith(errName)
      ? `${errName}: ${rawMsg}`
      : rawMsg;

  const rawStack =
    (typeof meta.stack === "string" && meta.stack) ||
    (isErrObj && typeof errOrMessage.stack === "string" ? errOrMessage.stack : "");
  if (isNoisyRuntimeError(displayMsg, meta.filename, rawStack)) {
    return;
  }

  const loc = extractLocationFromRuntime(
    rawStack || (isErrObj ? errOrMessage : null),
    meta.filename,
    meta.lineno,
    meta.colno,
  );
  const cleanedStack = cleanClientRuntimeStack(rawStack);
  const cleanedComponentStack = meta.componentStack
    ? String(meta.componentStack).trim()
    : "";

  const kind = meta.kind || "runtime";
  const issue = {
    kind,
    title:
      kind === "hydration"
        ? "Dinou Hydration Warning"
        : kind === "server"
          ? "Dinou Server Error"
          : "Dinou Runtime Issue",
    source: meta.source || "Runtime Error",
    message: displayMsg,
    file: loc.file,
    line: loc.line,
    column: loc.column,
    stack: cleanedStack,
    componentStack: cleanedComponentStack,
    hydration: meta.hydration || null,
    count: 1,
    timestamp: Date.now(),
    _errObj: isErrObj ? errOrMessage : null,
    _fromWindowEvent: Boolean(meta._fromWindowEvent),
  };

  const issueEpoch = dinouRuntimeClearEpoch;
  const enqueueIssue = () => {
    if (isDinouOverlayDisabled() || issueEpoch !== dinouRuntimeClearEpoch) return;
    if (
      meta._fromWindowEvent &&
      isErrObj &&
      dinouReactReportedErrors?.has(errOrMessage)
    ) {
      return;
    }
    // Skip redundant pill when Dinou's built-in red dev error screen is already rendered
    if (
      (kind === "caught" || kind === "uncaught" || kind === "server") &&
      isBuiltInDinouErrorScreenVisible()
    ) {
      return;
    }

    const fp = getRuntimeIssueFingerprint(issue);
    const existing = dinouRuntimeIssues.find(
      (it) => getRuntimeIssueFingerprint(it) === fp,
    );
    if (existing) {
      existing.count = (existing.count || 1) + 1;
      existing.timestamp = Date.now();
    } else {
      dinouRuntimeIssues.unshift(issue);
      if (dinouRuntimeIssues.length > MAX_RUNTIME_ISSUES) {
        dinouRuntimeIssues.length = MAX_RUNTIME_ISSUES;
      }
      if (dinouRuntimeViewMode === "modal") {
        dinouRuntimeActiveIndex = 0;
      }
    }

    if (dinouRuntimeViewMode === "hidden") {
      dinouRuntimeViewMode = "pill";
    }

    // If a build error is currently active, keep build error on top (runtime pill will appear once cleared or if not cleared)
    if (dinouBuildErrors.length > 0 && dinouBuildViewMode !== "hidden") {
      return;
    }
    scheduleHydrationSafeRender();
    // SlotErrorRenderer fetches getErrorRSC() asynchronously, so Dinou's built-in
    // red dev screen (`data-dinou-dev-error-screen="true"`) may mount a few ms after
    // onCaughtError fires; observe briefly to suppress the redundant pill on mount.
    if (kind === "caught" || kind === "uncaught" || kind === "server") {
      watchForBuiltInErrorScreen();
    }
  };

  // Defer caught/server/window events by one tick (0ms) so React finishes committing
  // and claims the Error object via onCaughtError/onUncaughtError before we render.
  // For caught errors while SlotErrorBoundary is suspending on /____rsc_error____,
  // wait for SlotErrorCommitNotifier's pre-paint useLayoutEffect (zero flash, zero magic delay).
  const runAfterSlotErrorCommit = () => {
    if (issueEpoch !== dinouRuntimeClearEpoch) return;
    if (typeof window !== "undefined" && window.__DINOU_SLOT_ERROR_PENDING__ === true) {
      let ran = false;
      const runOnce = () => {
        if (ran) return;
        ran = true;
        enqueueIssue();
      };
      dinouPendingSlotErrorCallbacks.push(runOnce);
      // Safety fallback in case the error RSC request is aborted and never commits
      setTimeout(runOnce, 2500);
      return;
    }
    enqueueIssue();
  };

  if (kind === "caught") {
    setTimeout(runAfterSlotErrorCommit, 0);
  } else if (kind === "server" || meta._fromWindowEvent) {
    setTimeout(enqueueIssue, 0);
  } else {
    enqueueIssue();
  }
}

function installDinouRuntimeCollectors() {
  if (typeof window === "undefined" || window.__DINOU_RUNTIME_COLLECTORS_INSTALLED__) {
    return;
  }
  window.__DINOU_RUNTIME_COLLECTORS_INSTALLED__ = true;

  // 1. Uncaught synchronous errors, event handlers (onClick/onSubmit), timers, & reportError()
  window.addEventListener("error", (event) => {
    if (isDinouOverlayDisabled()) return;
    if (!event) return;
    const err = event.error || event.message;
    if (!err) return;
    reportDinouRuntimeError(err, {
      kind: "runtime",
      source: "Runtime Error",
      filename: event.filename || "",
      lineno: event.lineno || 0,
      colno: event.colno || 0,
      _fromWindowEvent: true,
    });
  });

  // 2. Unhandled async / Promise rejections (fetch, async onClick, uncaught Server Functions)
  window.addEventListener("unhandledrejection", (event) => {
    if (isDinouOverlayDisabled()) return;
    if (!event) return;
    const reason = event.reason;
    if (!reason) return;
    reportDinouRuntimeError(reason, {
      kind: "runtime",
      source: "Unhandled Rejection",
      _fromWindowEvent: true,
    });
  });

  // 4. Passive React 19 Hydration Attribute Diff Observer (always forwards console.error untouched)
  if (typeof console !== "undefined" && typeof console.error === "function") {
    const origConsoleError = console.error;
    console.error = function dinouHydrationObserver(...args) {
      try {
        if (!isDinouOverlayDisabled() && typeof args[0] === "string") {
          const first = args[0];
          if (
            first.includes("A tree hydrated but some attributes of the server rendered HTML didn't match") ||
            first.includes("https://react.dev/link/hydration-mismatch")
          ) {
            let diff = "";
            for (let i = 1; i < args.length; i++) {
              if (
                typeof args[i] === "string" &&
                (args[i].includes("\n+ ") || args[i].includes("\n- ") || /^\s*[+-]\s/m.test(args[i]))
              ) {
                diff = args[i];
                break;
              }
            }
            if (!diff && (first.includes("\n+ ") || first.includes("\n- "))) {
              const splitIdx = first.indexOf("\n");
              if (splitIdx >= 0) diff = first.slice(splitIdx + 1);
            }
            const classification = classifyHydrationDiff(diff);
            reportDinouRuntimeError(
              "A tree hydrated but some attributes of the server rendered HTML didn't match the client properties.",
              {
                kind: "hydration",
                source: classification.likelyBrowserExtension
                  ? "Hydration · Browser Extension"
                  : "Hydration Warning",
                hydration: {
                  diff: diff.trim(),
                  likelyBrowserExtension: classification.likelyBrowserExtension,
                  detectedExtensionAttrs: classification.detectedExtensionAttrs,
                },
              },
            );
          }
        }
      } catch (e) {}
      return origConsoleError.apply(this, args);
    };
  }

  // 5. Initial SSR server error caught by a user's custom error.tsx / error.jsx:
  // When SSR fails on a route that defines a custom error boundary, React hydrates
  // the custom error UI cleanly without throwing in the browser, while handler.js
  // exposes window.__DINOU_ERROR_MESSAGE__ / window.__DINOU_ERROR_STACK__.
  const checkInitialSsrServerError = () => {
    if (isDinouOverlayDisabled() || typeof window === "undefined") return;
    if (!window.__DINOU_ERROR_MESSAGE__) return;
    if (isBuiltInDinouErrorScreenVisible()) return;
    const name = window.__DINOU_ERROR_NAME__ || "";
    const msg = String(window.__DINOU_ERROR_MESSAGE__);
    const formattedMsg =
      name && name !== "Error" && !msg.startsWith(name) ? `${name}: ${msg}` : msg;
    reportDinouRuntimeError(formattedMsg, {
      kind: "server",
      source: "Server Error (caught by error.tsx)",
      stack: typeof window.__DINOU_ERROR_STACK__ === "string" ? window.__DINOU_ERROR_STACK__ : "",
    });
  };

  if (typeof document !== "undefined") {
    if (document.body?.getAttribute("data-hydrated") === "true") {
      setTimeout(checkInitialSsrServerError, 0);
    } else {
      let ssrAttempts = 0;
      dinouInitialSsrErrorTimer = setInterval(() => {
        ssrAttempts++;
        if (isDinouOverlayDisabled()) {
          cancelInitialSsrErrorCheck();
          return;
        }
        if (document.body?.getAttribute("data-hydrated") === "true" || ssrAttempts >= 40) {
          cancelInitialSsrErrorCheck();
          checkInitialSsrServerError();
        }
      }, 50);
    }
  }
}

if (typeof window !== "undefined") {
  window.__DINOU_ON_SLOT_ERROR_COMMITTED__ = () => {
    const cbs = dinouPendingSlotErrorCallbacks;
    dinouPendingSlotErrorCallbacks = [];
    for (const cb of cbs) {
      try {
        cb();
      } catch (e) {}
    }
  };
  window.__DINOU_DEV_OVERLAY__ = {
    show: showDinouBuildErrorOverlay,
    clear: clearDinouBuildErrorOverlay,
    reportRuntime: reportDinouRuntimeError,
    clearRuntime: clearDinouRuntimeIssues,
    disable: () => {
      window.__DINOU_DEV_OVERLAY_DISABLED__ = true;
      clearDinouBuildErrorOverlay();
    },
  };
  installDinouRuntimeCollectors();
}
