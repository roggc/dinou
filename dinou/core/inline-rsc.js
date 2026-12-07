// dinou/core/inline-rsc.js
// Shared XSS-safe inline RSC script formatting and HTML injection helpers.
// Used by handler.js (SSG, ISG, Dynamic SSR, lazy re-composition),
// cache-revalidate.js (revalidatePage / Path / Tag), and ppr-runtime.js (PPR resume).

export function safeJsonForInlineScript(str) {
  return JSON.stringify(str)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function formatRscPushScript(kind, chunkStr) {
  const arrName = `__DINOU_RSC_${kind}__`;
  const pushFn = `__DINOU_RSC_${kind}_PUSH__`;
  const encoded = safeJsonForInlineScript(chunkStr);
  return `<script>(function(c){if(self.${pushFn})self.${pushFn}(c);else(self.${arrName}=self.${arrName}||[]).push(c);})(${encoded});</script>`;
}

export function formatRscDoneScript(kind) {
  const doneName = `__DINOU_RSC_${kind}_DONE__`;
  const closeFn = `__DINOU_RSC_${kind}_CLOSE__`;
  return `<script>self.${doneName}=true;if(self.${closeFn})self.${closeFn}();</script>`;
}

/**
 * Strips any previously injected inline RSC `<script>` blocks from an HTML string.
 * Safe against arbitrary payload content because `safeJsonForInlineScript` escapes `<` and `>`.
 */
export function stripInlineRscFromHtmlString(html) {
  if (typeof html !== "string" || !html.includes("__DINOU_INLINE_RSC__")) {
    return html;
  }
  return html
    .replace(
      /<script[^>]*>window\.__DINOU_INLINE_RSC__\s*=\s*true;[\s\S]*?<\/script>/g,
      ""
    )
    .replace(
      /<script[^>]*>(?:\(function\(c\)\{if\(self\.__DINOU_RSC_[LP]_PUSH__\)|\(self\.__DINOU_RSC_[LP]__=self\.__DINOU_RSC_[LP]__\|\|\[\]\)\.push\()[\s\S]*?<\/script>/g,
      ""
    )
    .replace(
      /<script[^>]*>self\.__DINOU_RSC_[LP]_DONE__=true;if\(self\.__DINOU_RSC_[LP]_CLOSE__\)self\.__DINOU_RSC_[LP]_CLOSE__\(\);<\/script>/g,
      ""
    );
}

/**
 * Injects inline RSC scripts (`window.__DINOU_INLINE_RSC__=true`, `__DINOU_RSC_L__`, `__DINOU_RSC_P__`)
 * into a complete HTML document string right before the client entry `<script src="/main...">`
 * (or before `</body>`).
 *
 * By default, guards against double-injection by returning `fullHtml` unchanged if
 * `window.__DINOU_INLINE_RSC__` is already present. Pass `{ replaceExisting: true }`
 * to strip any stale inline block before re-injecting.
 */
export function injectInlineRscIntoHtmlString(
  fullHtml,
  layoutRscText,
  pageRscText,
  hasLayout,
  cacheMeta = null,
  options = null
) {
  if (!fullHtml || !pageRscText || (hasLayout && !layoutRscText)) {
    return fullHtml;
  }
  let targetHtml = fullHtml;
  if (targetHtml.includes("window.__DINOU_INLINE_RSC__")) {
    if (options && options.replaceExisting) {
      targetHtml = stripInlineRscFromHtmlString(targetHtml);
    } else {
      return fullHtml;
    }
  }

  let cacheMetaScript = "";
  if (cacheMeta && typeof cacheMeta === "object") {
    if (cacheMeta.pageCacheMode) {
      cacheMetaScript += `window.__DINOU_PAGE_CACHE_MODE__=${JSON.stringify(cacheMeta.pageCacheMode)};`;
    }
    if (cacheMeta.layoutCacheMode) {
      cacheMetaScript += `window.__DINOU_LAYOUT_CACHE_MODE__=${JSON.stringify(cacheMeta.layoutCacheMode)};`;
    }
    if (cacheMeta.pageRevalidate !== undefined) {
      cacheMetaScript += `window.__DINOU_PAGE_REVALIDATE__=${cacheMeta.pageRevalidate === null ? "null" : Number(cacheMeta.pageRevalidate)};`;
    }
    if (cacheMeta.layoutRevalidate !== undefined) {
      cacheMetaScript += `window.__DINOU_LAYOUT_REVALIDATE__=${cacheMeta.layoutRevalidate === null ? "null" : Number(cacheMeta.layoutRevalidate)};`;
    }
  }

  let inlineScripts =
    `<script>window.__DINOU_INLINE_RSC__=true;${cacheMetaScript}window.__DINOU_RSC_P__=window.__DINOU_RSC_P__||[];window.__DINOU_RSC_L__=window.__DINOU_RSC_L__||[];</script>`;
  if (hasLayout && layoutRscText) {
    inlineScripts +=
      formatRscPushScript("L", layoutRscText) + formatRscDoneScript("L");
  }
  inlineScripts +=
    formatRscPushScript("P", pageRscText) + formatRscDoneScript("P");

  const scriptMatch = targetHtml.match(/<script[^>]*\bsrc="\/(?:runtime|main)/i);
  if (scriptMatch && typeof scriptMatch.index === "number") {
    const idx = scriptMatch.index;
    return targetHtml.slice(0, idx) + inlineScripts + targetHtml.slice(idx);
  }
  const bodyCloseIdx = targetHtml.toLowerCase().lastIndexOf("</body>");
  if (bodyCloseIdx !== -1) {
    return (
      targetHtml.slice(0, bodyCloseIdx) +
      inlineScripts +
      targetHtml.slice(bodyCloseIdx)
    );
  }
  return targetHtml + inlineScripts;
}

export default {
  safeJsonForInlineScript,
  formatRscPushScript,
  formatRscDoneScript,
  stripInlineRscFromHtmlString,
  injectInlineRscIntoHtmlString,
};
