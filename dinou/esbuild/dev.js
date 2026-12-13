process.env.DINOU_DEV = "true";
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = "development";
}

import esbuild from "esbuild";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import getConfigEsbuild from "./helpers-esbuild/get-config-esbuild.js";
import getEsbuildEntries from "./helpers-esbuild/get-esbuild-entries.js";
import path from "node:path";
import normalizePath from "./helpers-esbuild/normalize-path.js";
import { fileURLToPath } from "url";
import { updateManifestForModule } from "./helpers-esbuild/update-manifest-for-module.js";
import {
  syncAllSwcFiles,
  transformToDisk,
  getMirrorPath,
} from "./helpers-esbuild/swc-disk-cache.js";
import { generateRouteTypes } from "../core/generate-route-types.js";
import { syncGeneratedLayoutsModule } from "../core/discover-layouts.js";
import { getDinouConfig } from "../core/load-dinou-config.js";
import { loadEnvFiles } from "../core/env.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function startEsbuildDev(options = {}) {
  loadEnvFiles(process.cwd(), { mode: "development" });
  const onRebuilt = options.onRebuilt || (() => {});
  const onBuildStart = options.onBuildStart || (() => {});
  const onBuildEnd = options.onBuildEnd || (() => {});
  const onBuildError = options.onBuildError || (() => {});
  const onBuildSuccess = options.onBuildSuccess || (() => {});
  const outdir = ".dinou/public";
  if (typeof globalThis !== "undefined") {
    if (globalThis.__DINOU_MEM_FILES__) {
      globalThis.__DINOU_MEM_FILES__.clear();
    }
    delete globalThis.__DINOU_RAW_CLIENT_MANIFEST__;
    delete globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__;
  }
  await fs.rm(outdir, { recursive: true, force: true });
  for (const stale of [
    "react-client-manifest.json",
    "server-functions-manifest.json",
    "manifest.json",
  ]) {
    await fs.rm(path.join(".dinou/node-dev", stale), { force: true });
  }

  let currentCtx = null; // Track the active esbuild context
  let activeBuildResolve = null;
  let clientComponentsPaths = [];
  let currentServerFiles = new Set();
  const absPathToClientRedirect = path.resolve(
    __dirname,
    "../core/client-redirect.jsx"
  );
  const absPathToLink = path.resolve(
    __dirname,
    "../core/link.jsx"
  );
  const absPathToSlot = path.resolve(
    __dirname,
    "../core/slot.js"
  );

  const frameworkEntryPoints = {
    main: path.resolve(__dirname, "../core/client.jsx"),
    serverFunctionProxy: path.resolve(
      __dirname,
      "../core/server-function-proxy.js"
    ),
    runtime: path.resolve(__dirname, "react-refresh/react-refresh-runtime.js"),
    "react-refresh-entry": path.resolve(
      __dirname,
      "react-refresh/react-refresh-entry.js"
    ),
    dinouClientRedirect: absPathToClientRedirect,
    dinouLink: absPathToLink,
    dinouSlot: absPathToSlot,
  };

  const changedIds = new Set();
  const hmrEngine = { value: null };
  const cssRefreshRef = { refresh: null };

  let manifest = {};
  let entryPoints = {};
  let cssEntryPoints = {};
  let serverAssetPaths = [];
  let activeDinouConfig = null;
  let allComponentEntries = {};
  let activeComponentEntries = new Map();
  let pathToOutfile = new Map();
  let outfileNameToPath = new Map();

  async function updateEntriesAndComponents() {
    activeDinouConfig = await getDinouConfig();
    try {
      generateRouteTypes(process.cwd());
    } catch (e) {}
    try {
      syncGeneratedLayoutsModule(process.cwd());
    } catch (e) {}
    manifest = {};
    const [
      esbuildEntries,
      detectedCSSEntries,
      detectedAssetEntries,
      serverFiles,
    ] = await getEsbuildEntries({ manifest, dinouConfig: activeDinouConfig });

    updateManifestForModule(
      absPathToClientRedirect,
      await fs.readFile(absPathToClientRedirect, "utf8"),
      true,
      manifest
    );
    updateManifestForModule(
      absPathToLink,
      await fs.readFile(absPathToLink, "utf8"),
      true,
      manifest
    );
    updateManifestForModule(
      absPathToSlot,
      await fs.readFile(absPathToSlot, "utf8"),
      true,
      manifest
    );

    currentServerFiles = new Set(
      serverFiles.map((f) => normalizePath(path.resolve(f)))
    );

    recentSwcErrors.clear();
    await syncAllSwcFiles(path.resolve(process.cwd(), "src"), process.cwd(), {
      onTransformError: (err, srcPath, mirrorPath) => {
        if (mirrorPath) {
          recentSwcErrors.set(normKey(mirrorPath), { err, srcPath });
        }
      },
    });

    const componentEntryPoints = [...esbuildEntries].reduce((acc, dCE) => {
      const mirrorPath = getMirrorPath(dCE.absPath, process.cwd());
      const resolvedEntry =
        mirrorPath && fsSync.existsSync(mirrorPath) ? mirrorPath : dCE.absPath;
      return { ...acc, [dCE.outfileName]: resolvedEntry };
    }, {});

    clientComponentsPaths = Object.values(componentEntryPoints);

    cssEntryPoints = [...detectedCSSEntries].reduce(
      (acc, dCSSE) => ({ ...acc, [dCSSE.outfileName]: dCSSE.absPath }),
      {}
    );

    serverAssetPaths = [...detectedAssetEntries].map((dAE) => dAE.absPath);

    allComponentEntries = componentEntryPoints;
    for (const [outName, absP] of Object.entries(componentEntryPoints)) {
      const norm = normKey(absP);
      pathToOutfile.set(norm, outName);
      outfileNameToPath.set(outName, absP);
    }
    for (const dCE of esbuildEntries) {
      pathToOutfile.set(normKey(dCE.absPath), dCE.outfileName);
    }

    entryPoints = {
      ...frameworkEntryPoints,
      ...componentEntryPoints,
      ...cssEntryPoints,
    };
  }

  // Function to (re)create esbuild context with current entries
  async function createEsbuildContext(waitForBuild = false) {
    try {
      if (currentCtx) {
        await currentCtx.dispose();
        currentCtx = null;
      }

      let buildPromise = null;
      if (waitForBuild) {
        buildPromise = new Promise((res) => {
          activeBuildResolve = res;
        });
      }

      currentCtx = await esbuild.context(
        getConfigEsbuild({
          entryPoints,
          manifest,
          changedIds,
          hmrEngine,
          cssRefreshRef,
          serverFiles: currentServerFiles,
          serverAssetPaths,
          dinouConfig: activeDinouConfig,
          hmrPort: options.hmrPort,
          onManifestUpdated: async () => {
            await onRebuilt();
          },
          onBuildStart: () => {
            onBuildStart();
          },
          onBuildEnd: async (result) => {
            await onBuildEnd(result);
            if (activeBuildResolve) {
              const res = activeBuildResolve;
              activeBuildResolve = null;
              res();
            }
          },
        })
      );

      const isStandalone =
        process.argv[1] &&
        fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

      if (isStandalone) {
        await currentCtx.watch();
      } else {
        await currentCtx.rebuild();
      }
      if (buildPromise) {
        await buildPromise;
      }
      onBuildSuccess("client");
    } catch (err) {
      console.error("Error recreating context:", err);
      onBuildError(resolveClientBuildError(err), "client");
      if (activeBuildResolve) {
        const res = activeBuildResolve;
        activeBuildResolve = null;
        res();
      }
    }
  }

  const recentSwcErrors = new Map();

  function resolveClientBuildError(err) {
    const firstLocFile = err?.errors?.[0]?.location?.file;
    if (firstLocFile && typeof firstLocFile === "string") {
      const absErrFile = path.resolve(process.cwd(), firstLocFile);
      const swcEntry = recentSwcErrors.get(normKey(absErrFile));
      if (swcEntry && swcEntry.err) {
        const wrapped =
          swcEntry.err instanceof Error
            ? swcEntry.err
            : new Error(String(swcEntry.err));
        wrapped.__dinouSourceFile = swcEntry.srcPath;
        wrapped.__dinouIsSwcError = true;
        return wrapped;
      }
    }
    return err;
  }

  const normKey = (p) => {
    if (!p) return "";
    let s = path.resolve(p).replace(/\\/g, "/");
    if (process.platform === "win32") {
      s = s.replace(/^([a-zA-Z]):/, (_, d) => d.toLowerCase() + ":");
    }
    return s;
  };

  // Initial build
  const tBabel0 = Date.now();
  await updateEntriesAndComponents();
  const clientEntriesBabel = Date.now() - tBabel0;

  const tClientBuild0 = Date.now();
  await createEsbuildContext(true);
  const clientBuild = Date.now() - tClientBuild0;

  // Serialized context mutex & batched rebuild queue:
  // esbuild's `ctx.rebuild()` coalesces concurrent calls onto an already-running
  // build instead of running a fresh pass. Without serialization, if file B
  // finishes `transformToDisk()` while a rebuild started for file A is still in
  // flight, calling `ctx.rebuild()` directly silently returns file A's stale
  // bundle and drops file B's update. Queueing pending paths and running one
  // SWC + esbuild pass at a time guarantees every notified file is transformed to
  // `.dinou/swc/` before the `ctx.rebuild()` pass that resolves its caller starts,
  // and keeps `ensureActiveRoute()`, `restart()`, and `close()` from racing with
  // an in-flight rebuild.
  let contextLockChain = Promise.resolve();
  function withContextLock(task) {
    const run = contextLockChain.then(task, task);
    contextLockChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  const pendingChangedFiles = new Set();
  let pendingWaiters = [];
  let rebuildQueuePromise = null;
  let isClosed = false;

  async function drainRebuildQueue() {
    // Yield one microtask so synchronous same-tick calls to notifyFileChanged(a),
    // notifyFileChanged(b) coalesce into a single SWC + esbuild rebuild pass.
    await Promise.resolve();
    let lastResult;
    try {
      while (!isClosed && pendingChangedFiles.size > 0) {
        lastResult = await withContextLock(async () => {
          if (isClosed || pendingChangedFiles.size === 0) {
            return lastResult;
          }
          const batchFiles = Array.from(pendingChangedFiles);
          pendingChangedFiles.clear();
          const batchWaiters = pendingWaiters;
          pendingWaiters = [];

          let batchResult;
          try {
            const jsTsFiles = batchFiles.filter((fp) => /\.[jt]sx?$/i.test(fp));
            let swcMirrors = [];
            if (jsTsFiles.length > 0) {
              const tSwc0 = Date.now();
              swcMirrors = await Promise.all(
                jsTsFiles.map((fp) => {
                  let hadSwcErr = false;
                  return transformToDisk(fp, process.cwd(), {
                    onTransformError: (err, srcPath, mirrorPath) => {
                      hadSwcErr = true;
                      if (mirrorPath) {
                        recentSwcErrors.set(normKey(mirrorPath), { err, srcPath });
                      }
                    },
                  })
                    .then((mirrorPath) => {
                      if (!hadSwcErr && mirrorPath) {
                        recentSwcErrors.delete(normKey(mirrorPath));
                      }
                      return mirrorPath;
                    })
                    .catch((err) => {
                      console.error("❌ [Esbuild Dev] SWC transform error:", err);
                      return null;
                    });
                })
              );
              globalThis.__DINOU_SWC_TIME__ = Date.now() - tSwc0;
              globalThis.__DINOU_SWC_COUNT__ = jsTsFiles.length;
            }

            // Populate changedIds right before currentCtx.rebuild() so an earlier
            // build's `changedIds.clear()` can never erase IDs belonging to this batch.
            for (const fp of batchFiles) {
              changedIds.add(normKey(fp));
            }
            for (const mirrorPath of swcMirrors) {
              if (mirrorPath) {
                changedIds.add(normKey(mirrorPath));
              }
            }

            if (currentCtx && !isClosed) {
              const t0 = Date.now();
              batchResult = await currentCtx
                .rebuild()
                .then((result) => {
                  globalThis.__ESBUILD_CORE_TIME__ = Date.now() - t0;
                  onBuildSuccess("client");
                  return result;
                })
                .catch((err) => {
                  console.error("❌ [Esbuild Dev] Rebuild error:", err);
                  onBuildError(resolveClientBuildError(err), "client");
                  return undefined;
                });
            }
          } finally {
            for (const resolve of batchWaiters) {
              resolve(batchResult);
            }
          }
          return batchResult;
        });
      }
    } finally {
      if (isClosed && pendingWaiters.length > 0) {
        const leftover = pendingWaiters;
        pendingWaiters = [];
        pendingChangedFiles.clear();
        for (const resolve of leftover) {
          resolve(undefined);
        }
      }
      rebuildQueuePromise = null;
      if (!isClosed && pendingChangedFiles.size > 0) {
        rebuildQueuePromise = drainRebuildQueue();
      }
    }
    return lastResult;
  }

  function notifyFilesChanged(filePaths) {
    if (isClosed) return Promise.resolve();
    const list = Array.isArray(filePaths) ? filePaths : [filePaths];
    let added = false;
    for (const fp of list) {
      if (fp) {
        pendingChangedFiles.add(fp);
        added = true;
      }
    }
    if (!added) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      pendingWaiters.push(resolve);
      if (!rebuildQueuePromise) {
        rebuildQueuePromise = drainRebuildQueue();
      }
    });
  }

  return {
    broadcast: (msg) => {
      hmrEngine.value?.broadcastMessage?.(msg);
    },
    ensureActiveRoute: async (routeOrChunk) => {
      if (isClosed || !currentCtx || !routeOrChunk) return false;
      // Ignore route paths (e.g. "/test-dev"). Esbuild compiles entrypoints eagerly.
      if (typeof routeOrChunk === "string" && (routeOrChunk.startsWith("/") || routeOrChunk.startsWith("\\"))) {
        return true;
      }
      const clean = routeOrChunk.replace(/^\//, "").replace(/\.js$/, "");
      const hasChunk = () => {
        const mem = globalThis.__DINOU_MEM_FILES__;
        return Boolean(
          mem?.has(clean) ||
          mem?.has(`${clean}.js`) ||
          mem?.has(`/${clean}.js`) ||
          mem?.has(`/${clean}`)
        );
      };
      if (hasChunk()) {
        return true;
      }
      return withContextLock(async () => {
        if (isClosed || !currentCtx) return false;
        if (hasChunk()) return true;
        try {
          await updateEntriesAndComponents();
          await currentCtx.rebuild();
          return hasChunk();
        } catch (e) {
          return false;
        }
      });
    },
    notifyFilesChanged,
    notifyFileChanged: (filePath) => notifyFilesChanged(filePath ? [filePath] : []),
    refreshStyles: async () => {
      if (typeof cssRefreshRef.refresh === "function") {
        try {
          const res = await cssRefreshRef.refresh();
          onBuildSuccess("css");
          return res;
        } catch (err) {
          console.error("❌ [Esbuild Dev] CSS refresh error:", err);
          onBuildError(err, "css");
        }
      }
      return false;
    },
    restart: async () => {
      console.log("⚡ [Esbuild Dev] Recreating client bundle due to directive change...");
      await withContextLock(async () => {
        if (isClosed) return;
        await updateEntriesAndComponents();
        await createEsbuildContext(true);
      });
    },
    close: async () => {
      isClosed = true;
      await withContextLock(async () => {
        try {
          if (currentCtx) {
            await currentCtx.dispose();
            currentCtx = null;
          }
          if (hmrEngine.value?.server?.close) {
            try { hmrEngine.value.server.close(); } catch (e) {}
          }
        } catch (e) {}
      });
    },
    timings: {
      clientEntriesBabel,
      clientBuild,
      postCss: globalThis.__DINOU_POSTCSS_TIME__ || 0,
      postCssCount: globalThis.__DINOU_POSTCSS_COUNT__ || 0,
      swc: globalThis.__DINOU_SWC_TIME__ || 0,
      swcCount: globalThis.__DINOU_SWC_COUNT__ || 0,
      sf: globalThis.__DINOU_SF_TIME__ || 0,
      sfCount: globalThis.__DINOU_SF_COUNT__ || 0,
      rcm: globalThis.__DINOU_RCM_TIME__ || 0,
      stable: globalThis.__DINOU_STABLE_TIME__ || 0,
      writeDisk: globalThis.__DINOU_WRITE_TIME__ || 0,
    },
  };
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  startEsbuildDev();
}
