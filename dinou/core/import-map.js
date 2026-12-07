// dinou/core/import-map.js
// Unified `<script type="importmap">` builder shared across `dev` and all
// production build targets (`node`, `bun`, `cloudflare`, `deno`).
//
// In Dinou's Dual-Bundle architecture (`esbuild` and `rollup` in both `dev` and
// `prod`), RSC Flight `I[id, chunks, name]` payloads already emit final
// root-relative chunk URLs (e.g. `"/chunk-HASH.js"`), and client ESM bundles
// emit relative `./chunk-HASH.js` imports with zero bare specifiers.
// Therefore, only genuinely bare/non-URL specifiers require an importmap entry;
// when none are needed, this returns `""` so zero bytes are injected into HTML
// and `edge-ssr.js` skips the importmap TransformStream entirely.

export function isResolvedBrowserUrl(specifier) {
  if (typeof specifier !== "string" || !specifier) return false;
  return (
    specifier.startsWith("/") ||
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith("http://") ||
    specifier.startsWith("https://")
  );
}

/**
 * Builds a minimal, deduplicated `<script type="importmap">` HTML tag when
 * bare/non-URL module specifiers actually need browser importmap resolution,
 * or returns `""` when all client module IDs are already resolved browser URLs.
 *
 * @param {{
 *   parsedClientManifest?: Record<string, { id?: string, url?: string, target?: string }>,
 *   isWebpackBuild?: boolean,
 *   extraImports?: Record<string, string> | null,
 * }} [options]
 * @returns {string}
 */
export function buildImportMapHtml({
  parsedClientManifest = {},
  isWebpackBuild = false,
  extraImports = null,
} = {}) {
  if (isWebpackBuild) {
    return "";
  }

  const imports = {};

  if (parsedClientManifest && typeof parsedClientManifest === "object") {
    for (const val of Object.values(parsedClientManifest)) {
      if (!val || typeof val !== "object") continue;
      const id = typeof val.id === "string" ? val.id : "";
      if (!id || isResolvedBrowserUrl(id) || id.startsWith("file://")) {
        continue;
      }
      const target =
        typeof val.url === "string" && isResolvedBrowserUrl(val.url)
          ? val.url
          : typeof val.target === "string" && isResolvedBrowserUrl(val.target)
          ? val.target
          : "";
      if (target && !(id in imports)) {
        imports[id] = target;
      }
    }
  }

  if (extraImports && typeof extraImports === "object") {
    for (const [spec, target] of Object.entries(extraImports)) {
      if (
        typeof spec === "string" &&
        spec &&
        !isResolvedBrowserUrl(spec) &&
        typeof target === "string" &&
        isResolvedBrowserUrl(target) &&
        !(spec in imports)
      ) {
        imports[spec] = target;
      }
    }
  }

  if (Object.keys(imports).length === 0) {
    return "";
  }

  const safeJson = JSON.stringify({ imports })
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `<script type="importmap">${safeJson}</script>`;
}

export default {
  isResolvedBrowserUrl,
  buildImportMapHtml,
};
