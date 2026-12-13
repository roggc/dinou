// plugins-esbuild/esm-hmr-plugin.mjs
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { transform } from "@swc/core";
import { createServer } from "node:http";
import { EsmHmrEngine } from "./esm-hmr/server.js";
import { fileURLToPath } from "node:url";
import write from "../helpers-esbuild/write.js";
import normalizePath from "../helpers-esbuild/normalize-path.js";
import stripNamespace from "../helpers-esbuild/strip-namespace.js";

const norm = (p) => path.resolve(p).replace(/\\/g, "/");
const normKey = (p) => {
  if (!p) return "";
  let s = path.resolve(p).replace(/\\/g, "/");
  if (process.platform === "win32") {
    s = s.replace(/^([a-zA-Z]):/, (_, d) => d.toLowerCase() + ":");
  }
  return s;
};

let serverStarted = false;

const swcGlobalCache = new Map();
let swcCacheLoaded = false;
let swcCacheDirty = false;

function getSwcCachePath() {
  const dir = path.resolve(process.cwd(), ".dinou/cache");
  return { dir, file: path.join(dir, "swc-dev-cache.json") };
}

function loadSwcCache() {
  if (swcCacheLoaded) return;
  swcCacheLoaded = true;
  try {
    const { file } = getSwcCachePath();
    if (fsSync.existsSync(file)) {
      const parsed = JSON.parse(fsSync.readFileSync(file, "utf8"));
      for (const [k, v] of Object.entries(parsed)) {
        swcGlobalCache.set(k, v);
      }
    }
  } catch (e) {}
}

async function saveSwcCache() {
  if (!swcCacheDirty) return;
  swcCacheDirty = false;
  try {
    const { dir, file } = getSwcCachePath();
    if (!fsSync.existsSync(dir)) {
      fsSync.mkdirSync(dir, { recursive: true });
    }
    const data = {};
    for (const [k, v] of swcGlobalCache.entries()) {
      data[k] = v;
    }
    await fs.writeFile(file, JSON.stringify(data), "utf8");
  } catch (e) {}
}

export default function esmHmrPlugin({
  entryNames = ["main", "error"],
  changedIds,
  cssModuleClassChanges,
  hmrEngine,
  hmrPort,
} = {}) {
  const port =
    hmrPort !== undefined
      ? hmrPort
      : Number(process.env.HMR_PORT || Number(process.env.PORT || 3000) + 1);

  const isPureCssStyleUpdate = (lowerPath) => {
    if (
      !lowerPath.endsWith(".css") &&
      !lowerPath.endsWith(".scss") &&
      !lowerPath.endsWith(".less")
    ) {
      return false;
    }
    if (!lowerPath.endsWith(".module.css")) {
      return true;
    }
    return !cssModuleClassChanges?.has(lowerPath);
  };

  return {
    name: "esm-hmr",

    setup(build) {
      let isInitialBuild = true;
      let swcTotalTime = 0;
      let swcCount = 0;
      const outdir = build.initialOptions.outdir || ".dinou/public";
      const entryPoints = build.initialOptions.entryPoints;

      const entrySources = [];
      const entryAbsPaths = [];
      const entryOutputNames = [];

      if (!serverStarted && !hmrEngine?.value) {
        const server = createServer();
        server.on("error", (err) => {
          if (err.code === "EADDRINUSE") {
            console.warn(`⚠️ [esm-hmr] Port ${port} already in use. HMR may be affected if another server is running.`);
          } else {
            console.error("❌ [esm-hmr] Server error:", err);
          }
        });
        hmrEngine.value = new EsmHmrEngine({ server });
        hmrEngine.value.server = server;
        server.listen(port, () => {
          // console.log(`[esm-hmr] WebSocket server listening on port ${port}`);
        });
        serverStarted = true;
      }

      const rootEntryMap = new Map();
      let entryPointsSet = null;

      let onLoadCount = 0;
      let onLoadTime = 0;

      build.onStart(async () => {
        swcTotalTime = 0;
        swcCount = 0;
        onLoadCount = 0;
        onLoadTime = 0;
        if (!entryPointsSet) {
          entryPointsSet = new Set(
            Object.values(entryPoints || {}).map((val) => normKey(path.resolve(val)))
          );
        }
        if (rootEntryMap.size === 0) {
          for (const entryName of entryNames) {
            const entryPath = entryPoints?.[entryName];
            if (!entryPath) continue;

            const absPath = path.resolve(entryPath);
            const source = await fs.readFile(absPath, "utf8");
            entryAbsPaths.push(absPath);
            entrySources.push(source);
            entryOutputNames.push(entryName + ".js");
            rootEntryMap.set(normKey(absPath), source);
          }
        }
      });

      build.onLoad({ filter: /[/\\]client\.[jt]sx?$/i }, async (args) => {
        const abs = path.resolve(args.path);
        const absNorm = normKey(abs);

        // Check if it is a ROOT Entry (client.jsx)
        const rootSource = rootEntryMap.get(absNorm);
        if (rootSource) {
          let injectCode = `import { createHotContext } from "/__hmr_client__.js";\n`;
          injectCode += `window.__hotContext = createHotContext;\n`;

          return {
            contents: injectCode + rootSource,
            loader: "jsx",
            watchFiles: [abs],
          };
        }

        return null;
      });

      build.onEnd(async (result) => {
        if (!result || !result.outputFiles) return;
        const pluginDir = path.dirname(fileURLToPath(import.meta.url));
        const clientPath = path.resolve(pluginDir, "./esm-hmr/client.js");
        const overlayPath = path.resolve(pluginDir, "../../core/dev-error-overlay.js");
        let clientCode = await fs.readFile(clientPath, "utf8");
        try {
          const rawOverlay = await fs.readFile(overlayPath, "utf8");
          const inlineOverlay = rawOverlay.replace(/^export\s+(?=function\s)/gm, "");
          clientCode = inlineOverlay + "\n" + clientCode;
        } catch (e) {}
        const isDebug =
          process.env.DINOU_DEBUG === "true" ||
          process.env.DINOU_DEBUG === "1" ||
          process.env.DEBUG === "true" ||
          process.env.DEBUG === "1";
        if (isDebug) {
          clientCode = `window.__DINOU_DEBUG__ = true;\n` + clientCode;
        }
        const assetPath = path.join(outdir, "__hmr_client__.js");
        result.outputFiles.push({
          path: assetPath,
          contents: new TextEncoder().encode(clientCode),
        });
      });

      build.onEnd(async (result) => {
        const tWrap0 = Date.now();
        if (!result.metafile) {
          // console.warn(
          //   "[hmr-plugin] Metafile is missing. Enable 'metafile: true'"
          // );
          return;
        }
        const bundleFiles = Object.keys(result.metafile.outputs);
        const normalizeRel = (p) => p.replace(/\\/g, "/");

        const outputFilesByRelPath = new Map();
        for (const f of result.outputFiles) {
          outputFilesByRelPath.set(normalizeRel(path.relative(process.cwd(), f.path)), f);
        }

        for (const bF of bundleFiles) {
          if (!bF.endsWith(".js")) {
            continue;
          }
          const relPath = normalizeRel(bF);
          const outputFile = outputFilesByRelPath.get(relPath);
          if (!outputFile) continue;
          const baseName = path.basename(bF, ".js");

          const outfile = `${baseName}.js`;
          const outfile_basename = path.basename(outfile);
          const urlId = "/" + outfile_basename;
          const safeId = JSON.stringify(urlId);
          if (outfile_basename === "main.js") {
            const mainSource = new TextDecoder().decode(outputFile.contents);
            if (!/^\s*import\s+["']\/runtime\.js["'];/.test(mainSource)) {
              outputFile.contents = new TextEncoder().encode(
                `import "/runtime.js";\n${mainSource}`
              );
            }
            continue;
          }
          const frameworkEntries = new Set([
            "main.js",
            "serverFunctionProxy.js",
            "runtime.js",
            "react-refresh-entry.js",
          ]);
          if (frameworkEntries.has(outfile_basename)) continue;

          // Only wrap user component chunks that contain actual app code (not third-party libraries/vendor)
          const outputInfo = result.metafile.outputs[bF];
          const inputFiles = Object.keys(outputInfo?.inputs || {});
          const hasUserCode = inputFiles.some(
            (f) =>
              !f.includes("node_modules") &&
              !f.includes("/dinou/core/") &&
              !f.includes("\\dinou\\core\\") &&
              /\.(jsx?|tsx?)$/.test(f)
          );
          if (!hasUserCode) continue;

          const source = new TextDecoder().decode(outputFile.contents);
          if (source.includes("__reactRefreshRuntime")) {
            continue;
          }

          const imports = Array.from(
            source.matchAll(/import\s+["'](.+?)["']/g),
          ).map((m) => m[1]);

          if (hmrEngine.value) {
            hmrEngine.value.setEntry(urlId, imports, true);
            const acceptedEntry = hmrEngine.value.getEntry(urlId, true);
            if (acceptedEntry) acceptedEntry.isHmrAccepted = true;
          }
          const wrappedCode = `
          const RefreshRuntime = window.__reactRefreshRuntime;
          const actualRuntime = RefreshRuntime?.default || RefreshRuntime;
          let prevRefreshReg = window.$RefreshReg$;
          let prevRefreshSig = window.$RefreshSig$;
          window.$RefreshReg$ = (type, id) => {
            const fullId = (id && id.includes('#')) ? id : (${safeId} + '#' + id);
            actualRuntime?.register(type, fullId);
          };
          window.$RefreshSig$ = actualRuntime?.createSignatureFunctionForTransform
            ? actualRuntime.createSignatureFunctionForTransform.bind(actualRuntime)
            : (prevRefreshSig || (() => (type) => type));
          if (!import.meta.hot) import.meta.hot = window.__hotContext?.(${safeId});
          // --- original code ---
          ${source}
          // --- end original code ---
          if (import.meta.hot) {
            import.meta.hot.accept(({module}) => {
              if (window.__isReactRefreshBoundary && window.__isReactRefreshBoundary(module)) {
                window.__debouncePerformReactRefresh?.();
              } else {
                // Fallback: full reload if it is not a boundary
                import.meta.hot.invalidate();
              }
            });
          }
          window.$RefreshReg$ = prevRefreshReg;
          window.$RefreshSig$ = prevRefreshSig;
        `;
          const encodedWrapped = new TextEncoder().encode(wrappedCode);
          outputFile.contents = encodedWrapped;
        }
        globalThis.__DINOU_WRAP_TIME__ = Date.now() - tWrap0;
      });

      build.onEnd(write);

      build.onEnd(async (result) => {
        const tBroadcast0 = Date.now();
        if (!globalThis.__DINOU_SWC_TIME__) {
          globalThis.__DINOU_SWC_TIME__ = swcTotalTime;
          globalThis.__DINOU_SWC_COUNT__ = swcCount;
        }
        if (isInitialBuild) {
          isInitialBuild = false;
          changedIds?.clear();
          cssModuleClassChanges?.clear();
          return;
        }

        if (!result.metafile) {
          return;
        }

        if (changedIds.size === 0) {
          cssModuleClassChanges?.clear();
          return;
        }

        // If only CSS files (or CSS Modules whose exported class names did not change)
        // were modified, styles are updated via style-update in cssProcessorPlugin.
        // Do NOT trigger full reload or JS component updates.
        const isCssOnly = Array.from(changedIds).every((id) =>
          isPureCssStyleUpdate(id.toLowerCase())
        );
        if (isCssOnly) {
          changedIds.clear();
          cssModuleClassChanges?.clear();
          return;
        }

        const bundleFiles = Object.keys(result.metafile.outputs);
        const pendingUpdateUrls = new Set();
        let needsFullReload = false;

        const frameworkEntries = new Set([
          "main.js",
          "serverFunctionProxy.js",
          "runtime.js",
          "react-refresh-entry.js",
        ]);

        for (const fileName of bundleFiles) {
          // Only inspect actual JavaScript output chunks (skip sourcemaps, css, images, etc.)
          if (!fileName.endsWith(".js") || fileName.endsWith(".js.map")) {
            continue;
          }
          const baseName = path.basename(fileName);
          if (frameworkEntries.has(baseName)) {
            continue;
          }

          const chunk = result.metafile.outputs[fileName];
          const modules = Object.keys(chunk?.inputs ?? {});

          const isChangedByModule = modules.some((modulePath) => {
            const cleanPath = stripNamespace(modulePath);
            const norm = normKey(cleanPath);
            const lower = norm.toLowerCase();
            if (isPureCssStyleUpdate(lower)) {
              return false;
            }
            return changedIds.has(norm);
          });

          if (isChangedByModule) {
            const url = "/" + path.relative(outdir, fileName).replace(/\\/g, "/");
            const baseNameUrl = "/" + baseName;
            const entry = hmrEngine.value.getEntry(url) || hmrEngine.value.getEntry(baseNameUrl);
            if (entry?.isHmrAccepted) {
              pendingUpdateUrls.add(baseNameUrl);
            } else {
              needsFullReload = true;
            }
          }
        }

        const timelineTime = () => new Date().toTimeString().slice(0, 8) + "." + String(Date.now() % 1000).padStart(3, "0");
        const timelineRel = () => globalThis.__TIMELINE_T0__ ? `[+${Date.now() - globalThis.__TIMELINE_T0__}ms]` : ``;

        const isDebug =
          process.env.DINOU_DEBUG === "true" ||
          process.env.DINOU_DEBUG === "1" ||
          process.env.DEBUG === "true" ||
          process.env.DEBUG === "1";

        if (pendingUpdateUrls.size > 0 && !needsFullReload) {
          for (const url of pendingUpdateUrls) {
            if (isDebug) {
              console.log(`⏱️ [TIMELINE ${timelineTime()}] ${timelineRel()} ⚡ [HMR Broadcast] Sending update to browser: ${url}`);
            } else {
              console.log(`⚡ [HMR] Updating client component: ${url}`);
            }
            hmrEngine.value.broadcastMessage({ type: "update", url });
          }
        } else if (needsFullReload) {
          if (isDebug) {
            console.log(`⏱️ [TIMELINE ${timelineTime()}] ${timelineRel()} ⚡ [HMR Broadcast] Full reload triggered (needsFullReload: ${needsFullReload})`);
          } else {
            console.log(`⚡ [HMR] Full reload triggered`);
          }
          hmrEngine.value.broadcastMessage({ type: "reload" });
        }
        saveSwcCache().catch(() => {});
        changedIds.clear();
        cssModuleClassChanges?.clear();
        globalThis.__DINOU_BROADCAST_TIME__ = Date.now() - tBroadcast0;
      });
    },
  };
}

export { esmHmrPlugin };
