// dinou/node/dev.mjs
// Incremental Dual-Bundle Development Server for Dinou.
// Eliminates child_process.fork() by compiling Pass A (RSC) and Pass B (SSR)
// using esbuild.context() in memory, running a single unified streaming process.

process.env.DINOU_DEV = "true";
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = "development";
}

import {
  loadEnvFiles,
  getEsbuildPublicEnvDefines,
  getWebpackPublicEnvDefines,
  isWatchedDotEnvFile,
} from "../core/env.js";
loadEnvFiles(process.cwd(), { mode: "development" });

import ensureVendorMode from "../core/ensure-vendor-mode.js";
if (!ensureVendorMode()) {
  await new Promise(() => {});
}

import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import chokidarModule from "#chokidar";
import { createRequire, builtinModules } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import {
  startSpinner,
  updateSpinner,
  stopSpinner,
  logSuccess,
  logInfo,
  showIdleStatus,
  printReadyBanner,
} from "./terminal-status.js";
import { resolveDevPorts } from "./port-selector.js";
import {
  getDinouConfig,
  clearDinouConfigCache,
  isWatchedDinouConfigOrSetupFile,
  isTrackedDinouConfigDependency,
  getDinouConfigTrackedDepsCount,
  isDinouConfigLoadFailed,
} from "../core/load-dinou-config.js";
import { resolveSetupFiles } from "../core/resolve-setup-files.js";
import {
  runNodeMiddlewares,
  applyConfigureServerPlugins,
} from "../core/node-middleware-runner.js";
import { generateRouteModulesCode, generateRouteTypes } from "../core/route-generator.js";
import { discoverLayoutsFromFs, syncGeneratedLayoutsModule } from "../core/discover-layouts.js";
import { buildImportMapHtml } from "../core/import-map.js";
import { esbuildContextualDinouPlugin, isUnderscoreEscapedSrcPath } from "../core/resolve-contextual-dinou.js";
import {
  getStaticContentType,
  normalizePublicRequestPath,
  parseHttpByteRange,
  resolveConfinedStaticFile,
} from "../core/static-assets.js";
import {
  formatDevBuildErrors,
  dedupeDevBuildErrors,
  getDevBuildErrorLocationKey,
  renderStartupBuildErrorHtml,
} from "../core/format-dev-build-error.js";
import parseExports from "../core/parse-exports.js";
import { useClientRegex, useServerRegex } from "../constants.js";
import {
  transformServerFunctions,
  hasServerFunctions,
  buildSsrServerReferenceModule,
  generateSsrServerManifestStubs,
} from "../core/transform-server-functions.js";
import { nodeToWebRequest, sendWebResponseToNode } from "../core/http-adapter.js";
import { setStorageAdapter, hasExplicitStorageAdapter, FileSystemStorage, MemoryStorage } from "../core/storage-adapter.js";
import {
  createServerAssetPlugin,
  getAssetExtensionsInfo,
} from "../core/asset-extensions.js";
import {
  clearServerCssModulesCache,
  createServerCssModulesPlugin,
  didCssModuleExportsChange,
} from "../core/server-css-modules-plugin.js";
import { resolveStyleImportFromCode } from "../core/get-abs-path-with-ext.js";
import {
  clearTsconfigAliasCache,
  esbuildTsconfigAliasesPlugin,
  getWatchedTsconfigFiles,
  matchesExplicitUserAlias,
} from "../core/tsconfig-aliases.js";
import {
  isSupportedClientModule,
  scanProjectDependenciesForClientComponents,
  scanProjectDependenciesForClientComponentsAsync,
} from "../core/scan-dependency-components.js";

// Resolve dev HTTP and HMR ports before initiating background compilation
const { port: PORT, hmrPort: HMR_PORT } =
  process.env.DINOU_BUILD_DEV_ONLY === "true"
    ? {
        port: Number(process.env.PORT || 0),
        hmrPort: Number(process.env.HMR_PORT || 0),
      }
    : await resolveDevPorts();

const devStartTime = Date.now();
const devTimings = {};
startSpinner("Initializing Incremental Dual-Bundle Engine (No fork)...");

const projectRoot = process.cwd();
const dinouRequire = createRequire(import.meta.url);
const projectRequire = createRequire(path.resolve(projectRoot, "package.json"));
const require = Object.assign(
  (id) => {
    try {
      return dinouRequire(id);
    } catch {
      return projectRequire(id);
    }
  },
  {
    resolve(id, options) {
      if (options) {
        try {
          return projectRequire.resolve(id, options);
        } catch {
          return dinouRequire.resolve(id, options);
        }
      }
      try {
        return dinouRequire.resolve(id);
      } catch {
        return projectRequire.resolve(id);
      }
    },
  }
);
const esbuild = require("esbuild");
const chokidar = chokidarModule?.default || chokidarModule;

// Protect file descriptor operations against transient EMFILE spikes on Windows
try {
  const gracefulFs = require("graceful-fs");
  gracefulFs.gracefulify(fs);
} catch (e) {}

async function dynamicImportWithRetry(fileUrl, maxRetries = 6, delayMs = 60) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await import(fileUrl);
    } catch (err) {
      if ((err.code === "EMFILE" || err.code === "EBUSY" || err.code === "EPERM") && i < maxRetries - 1) {
        await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
        continue;
      }
      throw err;
    }
  }
}

process.env.NODE_ENV = "development";
process.env.DINOU_DEV = "true";
process.env.DINOU_RUNTIME = "node-bundle";
if (typeof globalThis !== "undefined") {
  globalThis.__DINOU_DEV__ = true;
  globalThis.__DINOU_RUNTIME__ = "node-bundle";
}

const isWebpackBuild = process.env.DINOU_BUILD_TOOL === "webpack";
const devDir = path.resolve(projectRoot, ".dinou/node-dev");
fs.mkdirSync(devDir, { recursive: true });
if (process.env.DINOU_STANDALONE_SERVER !== "true") {
  for (const stale of [
    "react-client-manifest.json",
    "react-ssr-manifest.json",
    "server-functions-manifest.json",
    "manifest.json",
  ]) {
    try {
      fs.rmSync(path.join(devDir, stale), { force: true });
    } catch (e) {}
  }
  try {
    fs.rmSync(path.join(devDir, "chunks"), { recursive: true, force: true });
  } catch (e) {}
}

// Locate Dinou core directory
const dinouDir = fs.existsSync(path.resolve(projectRoot, "dinou"))
  ? path.resolve(projectRoot, "dinou")
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dinouDirSlash = dinouDir.replace(/\\/g, "/");

async function executeSetupFilesInDevProcess(files) {
  if (!Array.isArray(files) || files.length === 0) return;
  const setupOutDir = path.join(devDir, "setup-bundles");
  fs.mkdirSync(setupOutDir, { recursive: true });
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    try {
      const outPath = path.join(setupOutDir, `setup-${i}.mjs`);
      await esbuild.build({
        entryPoints: [f],
        outfile: outPath,
        bundle: true,
        format: "esm",
        platform: "node",
        target: "node20",
        packages: "external",
        jsx: "automatic",
        plugins: [
          esbuildTsconfigAliasesPlugin({
            projectRoot,
            skipAssets: false,
          }),
        ],
      });
      await dynamicImportWithRetry(
        `${pathToFileURL(outPath).href}?t=${Date.now()}-${i}`
      );
    } catch (e) {
      console.error(`❌ [Dinou Dev] Error executing setupFile "${f}":`, e);
    }
  }
}

// Resolve and execute setupFiles immediately before any compilation
const dinouConfig = await getDinouConfig();
let lastDinouConfigLoadFailed = isDinouConfigLoadFailed(dinouConfig);
const setupFiles = resolveSetupFiles(projectRoot, dinouConfig);
if (setupFiles.length > 0) {
  console.log(`  🔌 [Dinou Setup] Executing setup files (${setupFiles.length}):`, setupFiles.map((f) => path.relative(projectRoot, f)).join(", "));
  await executeSetupFilesInDevProcess(setupFiles);
}

function getFallbackChunkId(absPath) {
  const norm = absPath.replace(/\\/g, "/");
  const name = path.basename(absPath, path.extname(absPath));
  if (isWebpackBuild) {
    return `/${name}.js`;
  }
  const buildTool = (process.env.DINOU_BUILD_TOOL || "esbuild").toLowerCase();
  if (buildTool === "rollup") {
    return `/${name}.js`;
  }
  const hash = crypto.createHash("sha1").update(norm).digest("hex").slice(0, 8);
  return `/${name}-${hash}.js`;
}

try {
  generateRouteTypes(projectRoot);
} catch (e) {}

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

// Initialize Dinou Storage
try {
  const dist2Dir = path.resolve(projectRoot, ".dinou/dist2");
  try { fs.rmSync(path.join(dist2Dir, "slots"), { recursive: true, force: true }); } catch (e) {}
  if (!hasExplicitStorageAdapter()) {
    setStorageAdapter(new FileSystemStorage(dist2Dir));
  }
} catch (e) {
  if (!hasExplicitStorageAdapter()) {
    setStorageAdapter(new MemoryStorage());
  }
}

// Candidate Link and Redirect paths
const candidateDinouRoots = [
  dinouDir,
  path.resolve(projectRoot, "dinou"),
  path.resolve(projectRoot, "node_modules/dinou/dinou"),
  path.resolve(projectRoot, "node_modules/dinou"),
];
const candidateLinkPaths = new Set();
const candidateRedirectPaths = new Set();
const candidateSlotPaths = new Set();
for (const r of candidateDinouRoots) {
  candidateLinkPaths.add(path.resolve(r, "core/link.jsx"));
  candidateRedirectPaths.add(path.resolve(r, "core/client-redirect.jsx"));
  candidateSlotPaths.add(path.resolve(r, "core/slot.js"));
}

function generateAllUrlVariants(absPath) {
  const norm = absPath.replace(/\\/g, "/");
  const fileUrl = pathToFileURL(absPath).href;
  const urls = new Set([fileUrl]);
  urls.add(fileUrl.replace(/file:\/\/\/([a-zA-Z]):/, (m, d) => 'file:///' + d.toLowerCase() + ':'));
  urls.add(fileUrl.replace(/file:\/\/\/([a-zA-Z]):/, (m, d) => 'file:///' + d.toUpperCase() + ':'));
  urls.add("file:///" + norm);
  urls.add("file://" + norm);
  return Array.from(urls);
}

const srcDir = path.resolve(projectRoot, "src");


async function findClientComponents(parsedClientManifest = {}) {
  const clientFiles = new Set();
  async function walk(dir) {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith("_")) await walk(full);
      } else if (/\.[jt]sx?$/.test(entry.name)) {
        try {
          const content = fs.readFileSync(full, "utf8");
          if (useClientRegex.test(content.trim()) && isSupportedClientModule(full, content)) {
            clientFiles.add(path.resolve(full));
          } else if (useServerRegex.test(content.trim())) {
            knownServerFiles.add(path.resolve(full));
          } else if (hasServerFunctions(content)) {
            try {
              const sfRes = transformServerFunctions(content, full);
              if (sfRes?.actions?.length > 0) {
                knownServerFiles.add(path.resolve(full));
              }
            } catch (e) {}
          }
        } catch (e) {}
      }
    }
    await yieldToEventLoop();
  }
  await walk(srcDir);

  for (const f of [...candidateLinkPaths, ...candidateRedirectPaths, ...candidateSlotPaths]) {
    if (fs.existsSync(f)) clientFiles.add(path.resolve(f));
  }

  if (typeof scanProjectDependenciesForClientComponentsAsync === "function") {
    await scanProjectDependenciesForClientComponentsAsync(projectRoot, clientFiles, useClientRegex);
  } else {
    scanProjectDependenciesForClientComponents(projectRoot, clientFiles, useClientRegex);
  }
  await yieldToEventLoop();

  for (const k of Object.keys(parsedClientManifest)) {
    const fileUrl = k.split("#")[0];
    if (fileUrl.startsWith("file:///")) {
      try {
        const filePath = fileURLToPath(fileUrl);
        if (isProjectInternalOutputPath(filePath)) continue;
        const base = path.basename(filePath);
        if (
          base === "client.jsx" ||
          base === "client-webpack.jsx" ||
          base.startsWith("react-refresh") ||
          base === "runtime.js" ||
          filePath.includes("react-refresh")
        ) continue;
        if (fs.existsSync(filePath) && isSupportedClientModule(filePath)) {
          clientFiles.add(path.resolve(filePath));
        }
      } catch (e) {}
    }
  }

  return Array.from(clientFiles);
}

const normProjectRootForFilter = path.resolve(projectRoot).replace(/\\/g, "/");
const normProjectRootLowerForFilter =
  process.platform === "win32"
    ? normProjectRootForFilter.toLowerCase()
    : normProjectRootForFilter;

function isProjectInternalOutputPath(rawPathOrUrl) {
  if (!rawPathOrUrl || typeof rawPathOrUrl !== "string") return false;
  let candidate = rawPathOrUrl.split("#")[0].split("?")[0];
  if (candidate.startsWith("file://")) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      candidate = candidate.replace(/^file:\/\/\/?/, "");
    }
  }
  const norm = candidate.replace(/\\/g, "/");
  const normCmp = process.platform === "win32" ? norm.toLowerCase() : norm;
  if (normCmp === normProjectRootLowerForFilter) return false;
  if (normCmp.startsWith(normProjectRootLowerForFilter + "/")) {
    const rel = norm.slice(normProjectRootForFilter.length + 1);
    return (
      rel.startsWith("out/") ||
      rel.startsWith("dist/") ||
      rel.startsWith(".dinou/")
    );
  }
  const relClean = norm.replace(/^\.\/+/, "").replace(/^\/+/, "");
  return (
    relClean.startsWith("out/") ||
    relClean.startsWith("dist/") ||
    relClean.startsWith(".dinou/")
  );
}

// Manifest paths and helpers
function findManifest(filename, folder) {
  const candidate = path.resolve(projectRoot, ".dinou", folder, filename);
  return fs.existsSync(candidate) ? candidate : null;
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const text = fs.readFileSync(filePath, "utf8").trim();
    if (text.length > 2) return JSON.parse(text);
  } catch (e) {}
  return null;
}

let parsedClientManifest = {};
let parsedServerFunctionsManifest = {};
let parsedAssetManifest = {};
let clientComponents = [];
let linkChunkId = null;
let redirectChunkId = null;
let slotChunkId = null;
const knownClientFiles = new Set();
const knownServerFiles = new Set();
const liveServerFunctionsMap = new Map();
const compExportsCache = new Map();

function getCachedFileExports(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const cached = compExportsCache.get(filePath);
    if (cached && cached.mtime === stat.mtimeMs) {
      return cached.exports;
    }
    const content = fs.readFileSync(filePath, "utf8");
    const exports = parseExports(content);
    if (!exports.includes("default")) {
      exports.push("default");
    }
    const prevExports = cached ? cached.exports : null;
    const exportsChanged = prevExports
      ? (prevExports.length !== exports.length || prevExports.some((e, i) => e !== exports[i]))
      : false;
    compExportsCache.set(filePath, { mtime: stat.mtimeMs, exports, exportsChanged });
    return exports;
  } catch (e) {
    return ["default"];
  }
}

async function updateManifestsState(options = {}) {
  const forceRescan = options.forceRescan || false;
  const cPath = findManifest("react-client-manifest.json", "node-dev");
  const sfPath = findManifest("server-functions-manifest.json", "node-dev");
  const aPath = isWebpackBuild ? findManifest("manifest.json", "node-dev") : null;

  const rawClient = globalThis.__DINOU_RAW_CLIENT_MANIFEST__ || readJsonSafe(cPath);
  const devBundleEpoch = !isWebpackBuild
    ? Number(globalThis.__DINOU_DEV_BUNDLE_EPOCH__ || 0)
    : 0;
  const applyDevEpoch = (chunkUrl) => {
    if (!chunkUrl || devBundleEpoch <= 0) return chunkUrl;
    const base = String(chunkUrl).split("?")[0];
    return base.endsWith(".js") ? `${base}?v=${devBundleEpoch}` : chunkUrl;
  };
  if (rawClient) {
    const cleanClient = {};
    for (const [k, v] of Object.entries(rawClient)) {
      if (
        isProjectInternalOutputPath(k) ||
        isProjectInternalOutputPath(v?.id || "")
      ) {
        continue;
      }
      cleanClient[k] =
        devBundleEpoch > 0 && v?.id
          ? { ...v, id: applyDevEpoch(v.id) }
          : v;
    }
    parsedClientManifest = cleanClient;
  }

  const rawSf = globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__ || readJsonSafe(sfPath);
  if (rawSf) {
    parsedServerFunctionsManifest = { ...rawSf };
  }
  for (const [relPath, actions] of liveServerFunctionsMap.entries()) {
    if (actions && actions.length > 0) {
      parsedServerFunctionsManifest[relPath] = actions;
    } else {
      delete parsedServerFunctionsManifest[relPath];
    }
  }
  if (typeof globalThis !== "undefined" && globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__) {
    globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__ = parsedServerFunctionsManifest;
  }

  const rawAsset = isWebpackBuild
    ? globalThis.__DINOU_RAW_ASSET_MANIFEST__ || readJsonSafe(aPath)
    : null;
  parsedAssetManifest = rawAsset || {};

  // Normalize client manifest
  const normalized = { ...parsedClientManifest };
  for (const [k, v] of Object.entries(parsedClientManifest)) {
    if (k.startsWith("file:///c:/")) {
      normalized["file:///C:/" + k.slice(11)] = v;
    } else if (k.startsWith("file:///C:/")) {
      normalized["file:///c:/" + k.slice(11)] = v;
    }
    const hashIdx = k.indexOf("#");
    if (hashIdx === -1) {
      const defKey = k + "#default";
      const defEntry = { ...v, name: "default" };
      normalized[defKey] = defEntry;
      if (k.startsWith("file:///c:/")) {
        normalized["file:///C:/" + k.slice(11) + "#default"] = defEntry;
      } else if (k.startsWith("file:///C:/")) {
        normalized["file:///c:/" + k.slice(11) + "#default"] = defEntry;
      }
    } else {
      const expName = k.slice(hashIdx + 1);
      const expEntry = { ...v, name: expName };
      normalized[k] = expEntry;
      const baseKey = k.slice(0, hashIdx);
      if (!normalized[baseKey]) normalized[baseKey] = v;
      if (baseKey.startsWith("file:///c:/")) {
        normalized["file:///C:/" + baseKey.slice(11)] = v;
        normalized["file:///C:/" + baseKey.slice(11) + "#" + expName] = expEntry;
      } else if (baseKey.startsWith("file:///C:/")) {
        normalized["file:///c:/" + baseKey.slice(11)] = v;
        normalized["file:///c:/" + baseKey.slice(11) + "#" + expName] = expEntry;
      }
    }
  }

  let resolvedLinkChunkId = null;
  let resolvedRedirectChunkId = null;
  let linkEntry = null;
  let redirectEntry = null;
  for (const [k, v] of Object.entries(parsedClientManifest)) {
    if (isProjectInternalOutputPath(k)) continue;
    if (k.includes("/core/link.jsx") || k.includes("dinouLink")) {
      if (v?.id) { resolvedLinkChunkId = v.id; linkEntry = v; }
    }
    if (k.includes("/core/client-redirect.jsx") || k.includes("dinouClientRedirect")) {
      if (v?.id) { resolvedRedirectChunkId = v.id; redirectEntry = v; }
    }
  }
  linkChunkId = resolvedLinkChunkId;
  redirectChunkId = resolvedRedirectChunkId;

  if (!isWebpackBuild) {
    if (!redirectChunkId || redirectChunkId.includes("node_modules")) {
      redirectChunkId = applyDevEpoch("/dinouClientRedirect.js");
    }
    if (!linkChunkId || linkChunkId.includes("node_modules")) {
      linkChunkId = applyDevEpoch("/dinouLink.js");
    }
  }

  if (linkChunkId) {
    const linkChunks = isWebpackBuild ? (linkEntry?.chunks || [linkChunkId]) : "Link";
    const linkDefaultChunks = isWebpackBuild ? (linkEntry?.chunks || [linkChunkId]) : "default";
    for (const lp of candidateLinkPaths) {
      for (const url of generateAllUrlVariants(lp)) {
        normalized[`${url}#Link`] = { id: linkChunkId, chunks: linkChunks, name: "Link" };
        normalized[`${url}#default`] = { id: linkChunkId, chunks: linkDefaultChunks, name: "default" };
        normalized[url] = { id: linkChunkId, chunks: linkDefaultChunks, name: "default" };
      }
    }
  }

  if (redirectChunkId) {
    const redirectChunks = isWebpackBuild ? (redirectEntry?.chunks || [redirectChunkId]) : "ClientRedirect";
    const redirectDefaultChunks = isWebpackBuild ? (redirectEntry?.chunks || [redirectChunkId]) : "default";
    for (const rp of candidateRedirectPaths) {
      for (const url of generateAllUrlVariants(rp)) {
        normalized[`${url}#ClientRedirect`] = { id: redirectChunkId, chunks: redirectChunks, name: "ClientRedirect" };
        normalized[`${url}#default`] = { id: redirectChunkId, chunks: redirectDefaultChunks, name: "default" };
        normalized[url] = { id: redirectChunkId, chunks: redirectDefaultChunks, name: "default" };
      }
    }
  }

  slotChunkId = null;
  let slotEntry = null;
  for (const [k, v] of Object.entries(parsedClientManifest)) {
    if (k.includes("/core/slot.") || k.includes("dinouSlot")) {
      if (v && v.id) {
        slotChunkId = v.id;
        slotEntry = v;
      }
    }
  }
  if (!isWebpackBuild && (!slotChunkId || slotChunkId.includes("node_modules"))) {
    slotChunkId = applyDevEpoch("/dinouSlot.js");
  }
  if (slotChunkId) {
    const slotChunks = isWebpackBuild ? (slotEntry?.chunks || [slotChunkId]) : "DinouPageSlot";
    const slotBoundaryChunks = isWebpackBuild ? (slotEntry?.chunks || [slotChunkId]) : "DinouCacheSlotBoundary";
    const slotErrorResetChunks = isWebpackBuild ? (slotEntry?.chunks || [slotChunkId]) : "DinouErrorResetWrapper";
    const slotDefaultChunks = isWebpackBuild ? (slotEntry?.chunks || [slotChunkId]) : "default";
    for (const sp of candidateSlotPaths) {
      for (const url of generateAllUrlVariants(sp)) {
        normalized[`${url}#DinouPageSlot`] = { id: slotChunkId, chunks: slotChunks, name: "DinouPageSlot" };
        normalized[`${url}#DinouCacheSlotBoundary`] = { id: slotChunkId, chunks: slotBoundaryChunks, name: "DinouCacheSlotBoundary" };
        normalized[`${url}#DinouErrorResetWrapper`] = { id: slotChunkId, chunks: slotErrorResetChunks, name: "DinouErrorResetWrapper" };
        normalized[`${url}#default`] = { id: slotChunkId, chunks: slotDefaultChunks, name: "default" };
        normalized[url] = { id: slotChunkId, chunks: slotDefaultChunks, name: "default" };
      }
    }
  }

  // Detect if parsedClientManifest introduces any brand new client components not in knownClientFiles
  let hasNewClientFiles = false;
  if (!forceRescan && clientComponents.length > 0) {
    for (const k of Object.keys(parsedClientManifest)) {
      const fileUrl = k.split("#")[0];
      if (fileUrl.startsWith("file:///")) {
        try {
          const fp = fileURLToPath(fileUrl);
          if (!knownClientFiles.has(path.resolve(fp)) && fs.existsSync(fp)) {
            hasNewClientFiles = true;
            break;
          }
        } catch (e) {}
      }
    }
  }

  let componentsChanged = false;
  if (forceRescan || clientComponents.length === 0 || hasNewClientFiles) {
    const prevSet = new Set(clientComponents.map((c) => path.resolve(c)));
    clientComponents = await findClientComponents(parsedClientManifest);
    knownClientFiles.clear();
    let compScanIdx = 0;
    for (const comp of clientComponents) {
      const resolved = path.resolve(comp);
      knownClientFiles.add(resolved);
      if (!prevSet.has(resolved)) {
        componentsChanged = true;
      }
      const urlVariants = generateAllUrlVariants(comp);
      const fileExports = getCachedFileExports(comp);

      if (++compScanIdx % 5 === 0) {
        await yieldToEventLoop();
      }

      const isValidEntryId = (entry) =>
        Boolean(
          entry?.id &&
            (isWebpackBuild || String(entry.id).split("?")[0].endsWith(".js"))
        );

      // Check if parsedClientManifest already has an entry for this component
      let matchedEntry = null;
      for (const u of urlVariants) {
        if (isValidEntryId(parsedClientManifest[u])) { matchedEntry = parsedClientManifest[u]; break; }
        if (isValidEntryId(parsedClientManifest[`${u}#default`])) { matchedEntry = parsedClientManifest[`${u}#default`]; break; }
        for (const exp of fileExports) {
          const expEntry = parsedClientManifest[`${u}#${exp}`];
          if (isValidEntryId(expEntry)) {
            matchedEntry = expEntry;
            break;
          }
        }
        if (matchedEntry) break;
      }
      if (!matchedEntry) {
        for (const u of urlVariants) {
          const uLower = u.toLowerCase();
          for (const [k, v] of Object.entries(parsedClientManifest)) {
            const kLower = k.toLowerCase();
            if ((kLower === uLower || kLower.startsWith(uLower + "#")) && isValidEntryId(v)) {
              matchedEntry = v;
              break;
            }
          }
          if (matchedEntry) break;
        }
      }

      const compId = isValidEntryId(matchedEntry)
        ? matchedEntry.id
        : applyDevEpoch(getFallbackChunkId(comp));
      const compChunks = isWebpackBuild ? (matchedEntry?.chunks || []) : "default";

      for (const u of urlVariants) {
        if (!normalized[u] || !normalized[u].id || !isValidEntryId(normalized[u])) {
          normalized[u] = { id: compId, chunks: compChunks, name: "*" };
        } else if (isValidEntryId(matchedEntry)) {
          normalized[u].id = compId;
          normalized[u].chunks = compChunks;
        }
        for (const exp of fileExports) {
          const hashKey = `${u}#${exp}`;
          const expEntry = parsedClientManifest[hashKey];
          const expId = isValidEntryId(expEntry)
            ? expEntry.id
            : compId;
          const expChunks = isWebpackBuild ? (expEntry?.chunks || compChunks) : exp;

          normalized[hashKey] = { id: expId, chunks: expChunks, name: exp };
        }
      }
    }
    if (prevSet.size !== clientComponents.length) {
      componentsChanged = true;
    }
  } else {
    // Fast path: update normalized mapping for known client components without re-reading files or parsing AST
    const isValidEntryId = (entry) =>
      Boolean(
        entry?.id &&
          (isWebpackBuild || String(entry.id).split("?")[0].endsWith(".js"))
      );
    for (const comp of clientComponents) {
      const urlVariants = generateAllUrlVariants(comp);
      const fileExports = getCachedFileExports(comp);
      const cachedExportInfo = compExportsCache.get(comp);
      if (cachedExportInfo?.exportsChanged) {
        componentsChanged = true;
      }
      let matchedEntry = null;
      for (const u of urlVariants) {
        if (isValidEntryId(parsedClientManifest[u])) { matchedEntry = parsedClientManifest[u]; break; }
        if (isValidEntryId(parsedClientManifest[`${u}#default`])) { matchedEntry = parsedClientManifest[`${u}#default`]; break; }
        for (const exp of fileExports) {
          const expEntry = parsedClientManifest[`${u}#${exp}`];
          if (isValidEntryId(expEntry)) {
            matchedEntry = expEntry;
            break;
          }
        }
        if (matchedEntry) break;
      }
      if (!matchedEntry) {
        for (const u of urlVariants) {
          const uLower = u.toLowerCase();
          for (const [k, v] of Object.entries(parsedClientManifest)) {
            const kLower = k.toLowerCase();
            if ((kLower === uLower || kLower.startsWith(uLower + "#")) && isValidEntryId(v)) {
              matchedEntry = v;
              break;
            }
          }
          if (matchedEntry) break;
        }
      }

      const compId = isValidEntryId(matchedEntry)
        ? matchedEntry.id
        : applyDevEpoch(getFallbackChunkId(comp));
      const compChunks = isWebpackBuild ? (matchedEntry?.chunks || []) : "default";

      for (const u of urlVariants) {
        if (!normalized[u] || !normalized[u].id || !isValidEntryId(normalized[u])) {
          normalized[u] = { id: compId, chunks: compChunks, name: "*" };
        } else if (isValidEntryId(matchedEntry)) {
          normalized[u].id = compId;
          normalized[u].chunks = compChunks;
        }
        for (const exp of fileExports) {
          const hashKey = `${u}#${exp}`;
          const expEntry = parsedClientManifest[hashKey];
          const expId = isValidEntryId(expEntry)
            ? expEntry.id
            : compId;
          const expChunks = isWebpackBuild ? (expEntry?.chunks || compChunks) : exp;

          normalized[hashKey] = { id: expId, chunks: expChunks, name: exp };
        }
      }
    }
  }

  for (const f of Object.keys(parsedServerFunctionsManifest)) {
    knownServerFiles.add(path.resolve(projectRoot, f));
  }

  if (Object.keys(normalized).length > 0) {
    globalThis.__DINOU_CLIENT_MANIFEST__ = normalized;
  }
  globalThis.__DINOU_SERVER_FUNCTIONS_MANIFEST__ = parsedServerFunctionsManifest;
  globalThis.__DINOU_ASSET_MANIFEST__ = parsedAssetManifest;

  // Import map generation for non-Webpack (esbuild / rollup)
  const importMapHtml = buildImportMapHtml({
    parsedClientManifest,
    isWebpackBuild,
  });
  globalThis.__DINOU_IMPORT_MAP_HTML__ = importMapHtml;

  // Dynamic SSR module map and chunk reverse mapping for 0-rebuild dev SSR
  const dynamicSsrModuleMap = {};
  const chunkToFile = {};

  const registerModuleMapEntry = (chunkId, fileUrl, expName) => {
    if (!chunkId || !fileUrl) return;
    const baseChunkId = String(chunkId).split("?")[0];
    const ids = Array.from(
      new Set([
        chunkId,
        chunkId.startsWith("/") ? chunkId.slice(1) : "/" + chunkId,
        baseChunkId,
        baseChunkId.startsWith("/") ? baseChunkId.slice(1) : "/" + baseChunkId,
      ])
    );

    // Canonicalize fileUrl to 3 slashes (standard file URL)
    let canonicalUrl = fileUrl;
    if (canonicalUrl.startsWith("file://") && !canonicalUrl.startsWith("file:///")) {
      canonicalUrl = "file:///" + canonicalUrl.slice(7);
    }

    const urls = [canonicalUrl];
    if (canonicalUrl.startsWith("file:///c:/")) urls.push("file:///C:/" + canonicalUrl.slice(11));
    else if (canonicalUrl.startsWith("file:///C:/")) urls.push("file:///c:/" + canonicalUrl.slice(11));

    // Also include 2-slash variants
    const twoSlashUrls = urls.map((u) => "file://" + u.slice(8));
    const allUrls = [...urls, ...twoSlashUrls];

    for (const id of ids) {
      if (!dynamicSsrModuleMap[id]) {
        dynamicSsrModuleMap[id] = { "*": { id: canonicalUrl, chunks: [], name: "*" } };
      }
      if (expName) {
        dynamicSsrModuleMap[id][expName] = { id: canonicalUrl, chunks: [], name: expName };
      }
      chunkToFile[id] = canonicalUrl;
    }

    for (const u of allUrls) {
      if (!dynamicSsrModuleMap[u]) {
        dynamicSsrModuleMap[u] = { "*": { id: canonicalUrl, chunks: [], name: "*" } };
      }
      if (expName) {
        dynamicSsrModuleMap[u][expName] = { id: canonicalUrl, chunks: [], name: expName };
      }
      chunkToFile[u] = canonicalUrl;
    }
  };

  for (const [k, v] of Object.entries(parsedClientManifest)) {
    const fileUrl = k.split("#")[0];
    const expName = k.includes("#") ? k.split("#")[1] : null;
    if (v?.id) {
      registerModuleMapEntry(v.id, fileUrl, expName);
    }
  }

  for (const [k, v] of Object.entries(normalized)) {
    const fileUrl = k.split("#")[0];
    const expName = k.includes("#") ? k.split("#")[1] : null;
    if (
      v?.id &&
      (isWebpackBuild || String(v.id).split("?")[0].endsWith(".js"))
    ) {
      registerModuleMapEntry(v.id, fileUrl, expName);
    }
  }

  if (linkChunkId) {
    const linkCompIndex = clientComponents.findIndex((c) => candidateLinkPaths.has(path.resolve(c)));
    if (linkCompIndex !== -1) {
      const fileUrl = pathToFileURL(clientComponents[linkCompIndex]).href;
      registerModuleMapEntry(linkChunkId, fileUrl, "Link");
      registerModuleMapEntry(linkChunkId, fileUrl, "default");
    }
  }

  if (redirectChunkId) {
    const redirectCompIndex = clientComponents.findIndex((c) => candidateRedirectPaths.has(path.resolve(c)));
    if (redirectCompIndex !== -1) {
      const fileUrl = pathToFileURL(clientComponents[redirectCompIndex]).href;
      registerModuleMapEntry(redirectChunkId, fileUrl, "ClientRedirect");
      registerModuleMapEntry(redirectChunkId, fileUrl, "default");
    }
  }

  if (slotChunkId) {
    const slotCompIndex = clientComponents.findIndex((c) => candidateSlotPaths.has(path.resolve(c)));
    if (slotCompIndex !== -1) {
      const fileUrl = pathToFileURL(clientComponents[slotCompIndex]).href;
      registerModuleMapEntry(slotChunkId, fileUrl, "DinouPageSlot");
      registerModuleMapEntry(slotChunkId, fileUrl, "DinouCacheSlotBoundary");
      registerModuleMapEntry(slotChunkId, fileUrl, "DinouErrorResetWrapper");
      registerModuleMapEntry(slotChunkId, fileUrl, "default");
    }
  }

  globalThis.__DINOU_DYNAMIC_SSR_MODULE_MAP__ = dynamicSsrModuleMap;
  globalThis.__DINOU_SSR_CHUNK_TO_FILE__ = chunkToFile;

  return { linkChunkId, redirectChunkId, slotChunkId, componentsChanged };
}

// Initial manifest scan
await updateManifestsState({ forceRescan: true });

// Generate route modules and entry files
function generateEntryFiles() {
  try {
    generateRouteTypes(projectRoot);
  } catch (e) {}
  const routeModulesCode = generateRouteModulesCode(projectRoot, "../..");
  fs.writeFileSync(path.join(devDir, "route-modules.mjs"), routeModulesCode, "utf8");

  const discoveredLayouts = discoverLayoutsFromFs(srcDir, fs);
  globalThis.__DINOU_LAYOUTS__ = discoveredLayouts;

  const envSetupContent = `// Auto-generated Dev Environment Setup
if (typeof globalThis.__webpack_require__ === 'undefined') {
  globalThis.__webpack_require__ = function(id) {
    if (globalThis.__webpack_modules__ && globalThis.__webpack_modules__[id]) {
      return globalThis.__webpack_modules__[id];
    }
    return {};
  };
}
if (typeof globalThis.__webpack_require__.u === 'undefined') {
  globalThis.__webpack_require__.u = function(chunkId) { return '' + chunkId + '.js'; };
}
if (typeof globalThis.__webpack_chunk_load__ === 'undefined') {
  globalThis.__webpack_chunk_load__ = () => Promise.resolve();
}
globalThis.__DINOU_LAYOUTS__ = ${JSON.stringify(discoveredLayouts)};
`;
  fs.writeFileSync(path.join(devDir, "env-setup.mjs"), envSetupContent, "utf8");

  // SSR Client Manifest
  let ssrManifestCode = `// Auto-generated client modules registry for Dev SSR\n`;
  clientComponents.forEach((compPath, index) => {
    const normPath = compPath.replace(/\\/g, "/");
    ssrManifestCode += `import * as mod_${index} from ${JSON.stringify(normPath)};\n`;
  });

  const serverFunctionFiles = Object.keys(parsedServerFunctionsManifest);
  ssrManifestCode += generateSsrServerManifestStubs(parsedServerFunctionsManifest);

  ssrManifestCode += `\nexport const clientModules = {\n`;
  const emittedClientModules = new Set();
  function addClientModule(key, valueExpr) {
    if (!emittedClientModules.has(key)) {
      emittedClientModules.add(key);
      ssrManifestCode += `  ${JSON.stringify(key)}: ${valueExpr},\n`;
    }
  }

  clientComponents.forEach((compPath, index) => {
    for (const u of generateAllUrlVariants(compPath)) {
      addClientModule(u, `mod_${index}`);
    }
  });

  for (const [k, v] of Object.entries(parsedClientManifest)) {
    const fileUrl = k.split("#")[0];
    const compIndex = clientComponents.findIndex(
      (c) => pathToFileURL(c).href === fileUrl || pathToFileURL(c).href.toLowerCase() === fileUrl.toLowerCase()
    );
    if (compIndex !== -1) {
      if (v?.id) {
        addClientModule(v.id, `mod_${compIndex}`);
        if (v.id.startsWith("/")) addClientModule(v.id.slice(1), `mod_${compIndex}`);
        else addClientModule("/" + v.id, `mod_${compIndex}`);
      }
      addClientModule(fileUrl, `mod_${compIndex}`);
      if (fileUrl.startsWith("file://") && !fileUrl.startsWith("file:///")) {
        addClientModule("file:///" + fileUrl.slice(7), `mod_${compIndex}`);
      } else if (fileUrl.startsWith("file:///")) {
        addClientModule("file://" + fileUrl.slice(8), `mod_${compIndex}`);
      }
    }
  }

  if (linkChunkId) {
    const linkCompIndex = clientComponents.findIndex((c) => candidateLinkPaths.has(path.resolve(c)));
    if (linkCompIndex !== -1) {
      addClientModule(linkChunkId, `mod_${linkCompIndex}`);
      for (const lp of candidateLinkPaths) {
        for (const u of generateAllUrlVariants(lp)) addClientModule(u, `mod_${linkCompIndex}`);
      }
    }
  }

  if (redirectChunkId) {
    const redirectCompIndex = clientComponents.findIndex((c) => candidateRedirectPaths.has(path.resolve(c)));
    if (redirectCompIndex !== -1) {
      addClientModule(redirectChunkId, `mod_${redirectCompIndex}`);
      for (const rp of candidateRedirectPaths) {
        for (const u of generateAllUrlVariants(rp)) addClientModule(u, `mod_${redirectCompIndex}`);
      }
    }
  }

  if (slotChunkId) {
    const slotCompIndex = clientComponents.findIndex((c) => candidateSlotPaths.has(path.resolve(c)));
    if (slotCompIndex !== -1) {
      addClientModule(slotChunkId, `mod_${slotCompIndex}`);
      for (const sp of candidateSlotPaths) {
        for (const u of generateAllUrlVariants(sp)) addClientModule(u, `mod_${slotCompIndex}`);
      }
    }
  }

  serverFunctionFiles.forEach((relPath, index) => {
    const normRel = relPath.replace(/\\/g, "/");
    const relFileUrl = "file:///" + normRel;
    const absPath = path.resolve(projectRoot, relPath);
    const fullFileUrl = pathToFileURL(absPath).href;
    const altFullFileUrl = fullFileUrl.replace(/file:\/\/\/([a-zA-Z]):/, (m, d) => 'file:///' + (d === d.toLowerCase() ? d.toUpperCase() : d.toLowerCase()) + ':');
    addClientModule(relFileUrl, `sf_${index}`);
    addClientModule(fullFileUrl, `sf_${index}`);
    if (altFullFileUrl !== fullFileUrl) addClientModule(altFullFileUrl, `sf_${index}`);
  });
  ssrManifestCode += `};\n\n`;

  ssrManifestCode += `export const ssrConsumerManifest = {\n  moduleMap: {\n`;
  const emittedModuleMap = new Set();
  function addModuleMap(key, valueObjStr) {
    if (!emittedModuleMap.has(key)) {
      emittedModuleMap.add(key);
      ssrManifestCode += `    ${JSON.stringify(key)}: ${valueObjStr},\n`;
    }
  }

  clientComponents.forEach((compPath) => {
    const fileUrl = pathToFileURL(compPath).href;
    for (const u of generateAllUrlVariants(compPath)) {
      addModuleMap(u, `{ "*": { id: ${JSON.stringify(fileUrl)}, chunks: [], name: "*" } }`);
    }
  });

  for (const [k, v] of Object.entries(parsedClientManifest)) {
    const fileUrl = k.split("#")[0];
    if (v?.id) {
      addModuleMap(v.id, `{ "*": { id: ${JSON.stringify(fileUrl)}, chunks: [], name: "*" } }`);
      if (v.id.startsWith("/")) {
        addModuleMap(v.id.slice(1), `{ "*": { id: ${JSON.stringify(fileUrl)}, chunks: [], name: "*" } }`);
      } else {
        addModuleMap("/" + v.id, `{ "*": { id: ${JSON.stringify(fileUrl)}, chunks: [], name: "*" } }`);
      }
    }
  }

  if (linkChunkId) {
    const linkCompIndex = clientComponents.findIndex((c) => candidateLinkPaths.has(path.resolve(c)));
    if (linkCompIndex !== -1) {
      const fileUrl = pathToFileURL(clientComponents[linkCompIndex]).href;
      addModuleMap(linkChunkId, `{ "*": { id: ${JSON.stringify(fileUrl)}, chunks: [], name: "*" } }`);
      for (const lp of candidateLinkPaths) {
        for (const u of generateAllUrlVariants(lp)) addModuleMap(u, `{ "*": { id: ${JSON.stringify(fileUrl)}, chunks: [], name: "*" } }`);
      }
    }
  }

  if (redirectChunkId) {
    const redirectCompIndex = clientComponents.findIndex((c) => candidateRedirectPaths.has(path.resolve(c)));
    if (redirectCompIndex !== -1) {
      const fileUrl = pathToFileURL(clientComponents[redirectCompIndex]).href;
      addModuleMap(redirectChunkId, `{ "*": { id: ${JSON.stringify(fileUrl)}, chunks: [], name: "*" } }`);
      for (const rp of candidateRedirectPaths) {
        for (const u of generateAllUrlVariants(rp)) addModuleMap(u, `{ "*": { id: ${JSON.stringify(fileUrl)}, chunks: [], name: "*" } }`);
      }
    }
  }

  if (slotChunkId) {
    const slotCompIndex = clientComponents.findIndex((c) => candidateSlotPaths.has(path.resolve(c)));
    if (slotCompIndex !== -1) {
      const fileUrl = pathToFileURL(clientComponents[slotCompIndex]).href;
      addModuleMap(slotChunkId, `{ "*": { id: ${JSON.stringify(fileUrl)}, chunks: [], name: "*" } }`);
      for (const sp of candidateSlotPaths) {
        for (const u of generateAllUrlVariants(sp)) addModuleMap(u, `{ "*": { id: ${JSON.stringify(fileUrl)}, chunks: [], name: "*" } }`);
      }
    }
  }
  ssrManifestCode += `  },\n  serverModuleMap: {\n`;

  const emittedServerModuleMap = new Set();
  function addServerModuleMap(key, valueObjStr) {
    if (!emittedServerModuleMap.has(key)) {
      emittedServerModuleMap.add(key);
      ssrManifestCode += `    ${JSON.stringify(key)}: ${valueObjStr},\n`;
    }
  }

  serverFunctionFiles.forEach((relPath) => {
    const normRel = relPath.replace(/\\/g, "/");
    const relFileUrl = "file:///" + normRel;
    const absPath = path.resolve(projectRoot, relPath);
    const fullFileUrl = pathToFileURL(absPath).href;
    const altFullFileUrl = fullFileUrl.replace(/file:\/\/\/([a-zA-Z]):/, (m, d) => 'file:///' + (d === d.toLowerCase() ? d.toUpperCase() : d.toLowerCase()) + ':');
    addServerModuleMap(relFileUrl, `{ id: ${JSON.stringify(relFileUrl)}, chunks: [], name: "*" }`);
    addServerModuleMap(fullFileUrl, `{ id: ${JSON.stringify(relFileUrl)}, chunks: [], name: "*" }`);
    if (altFullFileUrl !== fullFileUrl) addServerModuleMap(altFullFileUrl, `{ id: ${JSON.stringify(relFileUrl)}, chunks: [], name: "*" }`);

    const fns = parsedServerFunctionsManifest[relPath] || [];
    for (const fn of fns) {
      addServerModuleMap(relFileUrl + "#" + fn, `{ id: ${JSON.stringify(relFileUrl)}, chunks: [], name: ${JSON.stringify(fn)} }`);
      addServerModuleMap(fullFileUrl + "#" + fn, `{ id: ${JSON.stringify(relFileUrl)}, chunks: [], name: ${JSON.stringify(fn)} }`);
      if (altFullFileUrl !== fullFileUrl) addServerModuleMap(altFullFileUrl + "#" + fn, `{ id: ${JSON.stringify(relFileUrl)}, chunks: [], name: ${JSON.stringify(fn)} }`);
    }
  });
  ssrManifestCode += `  },\n  moduleLoading: null,\n};\n`;
  fs.writeFileSync(path.join(devDir, "ssr-client-manifest.mjs"), ssrManifestCode, "utf8");

  // RSC Engine Entry
  const rscEntryContent = `// Auto-generated RSC Engine entry for Dev (Dual-Bundle)
import "./env-setup.mjs";
import "./route-modules.mjs";
import React from "react";
import * as edgeRenderer from "react-server-dom-webpack/server.edge";
const reactServerInternals =
  React?.__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE || null;
if (
  !globalThis.__DINOU_EDGE_RENDERER__ ||
  (reactServerInternals &&
    globalThis.__DINOU_EDGE_RENDERER_REACT_INTERNALS__ !== reactServerInternals)
) {
  globalThis.__DINOU_EDGE_RENDERER__ = edgeRenderer;
  globalThis.__DINOU_EDGE_RENDERER_REACT_INTERNALS__ = reactServerInternals;
}
export { handleRequest } from "${dinouDirSlash}/core/handler.js";
`;
  fs.writeFileSync(path.join(devDir, "rsc-entry.mjs"), rscEntryContent, "utf8");

  // SSR Engine Entry
  const ssrEntryContent = `// Auto-generated SSR Engine entry for Dev (Dual-Bundle)
import { renderRscStreamToHtmlStream } from "${dinouDirSlash}/core/edge-ssr.js";
import { clientModules, ssrConsumerManifest } from "./ssr-client-manifest.mjs";

const wrapModule = (mod) => {
  if (!mod || typeof mod !== "object") return mod;
  if (mod.__esModule) return mod;
  return new Proxy(mod, {
    get(target, prop, receiver) {
      if (prop === "__esModule") return true;
      return Reflect.get(target, prop, receiver);
    }
  });
};

const lowerMap = new Map();
globalThis.__webpack_require__ = (id) => {
  let mod = clientModules[id];
  if (!mod && typeof id === "string") {
    if (lowerMap.size === 0) {
      for (const k of Object.keys(clientModules)) {
        lowerMap.set(k.toLowerCase(), clientModules[k]);
        if (k.startsWith("file:///")) {
          lowerMap.set(("file://" + k.slice(8)).toLowerCase(), clientModules[k]);
        } else if (k.startsWith("file://")) {
          lowerMap.set(("file:///" + k.slice(7)).toLowerCase(), clientModules[k]);
        }
      }
    }
    mod = lowerMap.get(id.toLowerCase());
    if (!mod) {
      if (id.startsWith("file://") && !id.startsWith("file:///")) {
        const threeSlash = "file:///" + id.slice(7);
        mod = clientModules[threeSlash] || lowerMap.get(threeSlash.toLowerCase());
      } else if (id.startsWith("file:///")) {
        const twoSlash = "file://" + id.slice(8);
        mod = clientModules[twoSlash] || lowerMap.get(twoSlash.toLowerCase());
      }
    }
  }
  if (!mod && typeof id === "string") {
    const chunkMap = globalThis.__DINOU_SSR_CHUNK_TO_FILE__;
    let fileUrl = chunkMap?.[id] || chunkMap?.[id.startsWith("/") ? id.slice(1) : "/" + id];
    if (!fileUrl && id.startsWith("file://")) {
      const altId = id.startsWith("file:///") ? "file://" + id.slice(8) : "file:///" + id.slice(7);
      fileUrl = chunkMap?.[altId];
    }
    if (!fileUrl) {
      const clientManifest = globalThis.__DINOU_CLIENT_MANIFEST__ || globalThis.__DINOU_RAW_CLIENT_MANIFEST__;
      if (clientManifest) {
        const cleanId = id.startsWith("/") ? id.slice(1) : id;
        for (const [k, v] of Object.entries(clientManifest)) {
          if (!v?.id) continue;
          const cleanVId = v.id.startsWith("/") ? v.id.slice(1) : v.id;
          if (v.id === id || cleanVId === cleanId || ("/" + cleanVId) === id) {
            fileUrl = k.split("#")[0];
            break;
          }
        }
      }
    }
    if (fileUrl) {
      mod = clientModules[fileUrl] || lowerMap.get(fileUrl.toLowerCase());
      if (!mod) {
        if (fileUrl.startsWith("file://") && !fileUrl.startsWith("file:///")) {
          const threeSlash = "file:///" + fileUrl.slice(7);
          mod = clientModules[threeSlash] || lowerMap.get(threeSlash.toLowerCase());
        } else if (fileUrl.startsWith("file:///")) {
          const twoSlash = "file://" + fileUrl.slice(8);
          mod = clientModules[twoSlash] || lowerMap.get(twoSlash.toLowerCase());
        }
      }
    }
  }
  if (mod) return wrapModule(mod);
  console.error("[SSR Engine Dev] Module not found in __webpack_require__:", id);
  return {};
};
globalThis.__webpack_require__.u = (chunkId) => "" + chunkId + ".js";
globalThis.__webpack_chunk_load__ = () => Promise.resolve();

const dynamicModuleMap = new Proxy(ssrConsumerManifest.moduleMap || {}, {
  get(target, prop) {
    if (typeof prop !== "string") return target[prop];
    if (prop === "__isDinouProxy") return true;
    if (prop in target) return target[prop];

    const dynamicMap = globalThis.__DINOU_DYNAMIC_SSR_MODULE_MAP__;
    if (dynamicMap) {
      if (prop in dynamicMap) {
        target[prop] = dynamicMap[prop];
        return dynamicMap[prop];
      }
      const altProp = prop.startsWith("/") ? prop.slice(1) : "/" + prop;
      if (altProp in dynamicMap) {
        target[prop] = dynamicMap[altProp];
        return dynamicMap[altProp];
      }
      if (prop.startsWith("file://")) {
        const slashAlt = prop.startsWith("file:///") ? "file://" + prop.slice(8) : "file:///" + prop.slice(7);
        if (slashAlt in dynamicMap) {
          target[prop] = dynamicMap[slashAlt];
          return dynamicMap[slashAlt];
        }
      }
    }

    const clientManifest = globalThis.__DINOU_CLIENT_MANIFEST__ || globalThis.__DINOU_RAW_CLIENT_MANIFEST__;
    if (clientManifest) {
      const cleanProp = prop.startsWith("/") ? prop.slice(1) : prop;
      for (const [k, v] of Object.entries(clientManifest)) {
        if (!v?.id) continue;
        const cleanVId = v.id.startsWith("/") ? v.id.slice(1) : v.id;
        if (v.id === prop || cleanVId === cleanProp || ("/" + cleanVId) === prop) {
          const fileUrl = k.split("#")[0];
          const canonicalUrl = fileUrl.startsWith("file://") && !fileUrl.startsWith("file:///") ? "file:///" + fileUrl.slice(7) : fileUrl;
          const entry = { "*": { id: canonicalUrl, chunks: [], name: "*" } };
          target[prop] = entry;
          return entry;
        }
      }
    }

    if (prop.startsWith("file://")) {
      const canonicalProp = prop.startsWith("file:///") ? prop : "file:///" + prop.slice(7);
      const entry = { "*": { id: canonicalProp, chunks: [], name: "*" } };
      target[prop] = entry;
      return entry;
    }

    return target[prop];
  },
  has(target, prop) {
    if (prop === "__isDinouProxy") return true;
    if (prop in target) return true;
    const dynamicMap = globalThis.__DINOU_DYNAMIC_SSR_MODULE_MAP__;
    if (dynamicMap && (prop in dynamicMap || (prop.startsWith("/") ? prop.slice(1) : "/" + prop) in dynamicMap)) return true;
    return false;
  }
});

export async function renderHtml(rscStream, options = {}) {
  const manifest = {
    ...ssrConsumerManifest,
    moduleMap: dynamicModuleMap,
  };
  return renderRscStreamToHtmlStream(rscStream, manifest, options);
}
`;
  fs.writeFileSync(path.join(devDir, "ssr-entry.mjs"), ssrEntryContent, "utf8");
}

generateEntryFiles();
await yieldToEventLoop();

// Exports Cache for fast parsing
const exportsCache = new Map();
function getCachedExports(filePath, code) {
  let entry = exportsCache.get(filePath);
  if (!entry || entry.code !== code) {
    entry = { code, exports: parseExports(code) };
    exportsCache.set(filePath, entry);
  }
  return entry.exports;
}

// Transform & File Content Cache for Server Plugins (mtimeMs based)
const fileTransformCache = new Map();

function getCachedFileTransform(filePath, type, transformFn) {
  try {
    const stats = fs.statSync(filePath);
    const key = `${filePath}::${type}`;
    const cached = fileTransformCache.get(key);
    if (cached && cached.mtime === stats.mtimeMs) {
      return cached.result;
    }
    const result = transformFn();
    fileTransformCache.set(key, { mtime: stats.mtimeMs, result });
    return result;
  } catch (e) {
    return transformFn();
  }
}

function toEsbuildPluginError(err, filePath, sourceCode) {
  const rawMsg = err?.message ? String(err.message) : String(err);
  const cleanText = rawMsg.replace(/\s*\(\d+:\d+\)\s*$/, "").trim() || rawMsg;
  const line = Number(err?.loc?.line) || 0;
  const col = typeof err?.loc?.column === "number" ? err.loc.column : 0;
  if (line > 0) {
    const lines =
      typeof sourceCode === "string"
        ? sourceCode.replace(/\r\n/g, "\n").split("\n")
        : [];
    return {
      errors: [
        {
          text: cleanText,
          location: {
            file: filePath,
            line,
            column: col,
            length: 1,
            lineText: lines[line - 1] ?? "",
          },
        },
      ],
    };
  }
  return {
    errors: [
      {
        text: rawMsg,
        location: { file: filePath, line: 1, column: 0, length: 1, lineText: "" },
      },
    ],
  };
}

// Plugins
const clientReferencesPlugin = {
  name: "dinou-client-references",
  setup(build) {
    build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
      if (args.path.includes("node_modules")) {
        if (
          args.path.includes("react-server-dom") ||
          args.path.includes("@roggc/react-server-dom-esm") ||
          args.path.includes("node_modules/react/") ||
          args.path.includes("node_modules\\react\\") ||
          args.path.includes("node_modules/react-dom/") ||
          args.path.includes("node_modules\\react-dom\\")
        ) {
          return null;
        }
      }
      const normalizedPath = args.path.replace(/\\/g, "/");
      if (normalizedPath.includes("dinou/core/navigation")) return null;

      let loadedCode = "";
      try {
        return getCachedFileTransform(args.path, "client-proxy", () => {
          let code;
          try { code = fs.readFileSync(args.path, "utf8"); } catch (e) { return null; }
          loadedCode = code;
          if (!isSupportedClientModule(args.path, code)) return null;
          if (!useClientRegex.test(code.trim())) return null;

          const exports = getCachedExports(args.path, code);
          const absPath = path.resolve(args.path);
          const fileUrl = pathToFileURL(absPath).href;

          let proxyCode = `import { createClientModuleProxy } from "react-server-dom-webpack/server.edge";\n`;
          proxyCode += `const proxy = createClientModuleProxy(${JSON.stringify(fileUrl)});\n`;
          for (const name of exports) {
            if (name === "default") {
              proxyCode += `export default proxy.default;\n`;
            } else {
              proxyCode += `export const ${name} = proxy[${JSON.stringify(name)}];\n`;
            }
          }
          if (!exports.includes("default")) {
            proxyCode += `export default proxy.default;\n`;
          }
          return { contents: proxyCode, loader: "js" };
        });
      } catch (err) {
        return toEsbuildPluginError(err, args.path, loadedCode);
      }
    });
  },
};

const serverReferencesPlugin = {
  name: "dinou-server-references",
  setup(build) {
    build.onLoad({ filter: /\.[jt]sx?$/ }, async (args) => {
      if (args.path.includes("node_modules")) return null;

      let loadedCode = "";
      try {
        return getCachedFileTransform(args.path, "server-ref-rsc", () => {
          let code;
          try { code = fs.readFileSync(args.path, "utf8"); } catch (e) { return null; }
          loadedCode = code;
          if (!hasServerFunctions(code)) return null;

          const sfResult = transformServerFunctions(code, args.path);
          if (!sfResult.actions || sfResult.actions.length === 0) return null;

          const transformedCode = sfResult.code;
          const exports = sfResult.actions;
          const absPath = path.resolve(args.path);
          const relPath = path.relative(projectRoot, absPath).replace(/\\/g, "/");
          const relativeFileUrl = "file:///" + relPath;

          let transformed = transformedCode + "\n\n";
          transformed += `import { registerServerReference } from "react-server-dom-webpack/server.edge";\n`;
          for (const name of exports) {
            const localIdent = name === "default" ? sfResult.defaultExportIdentifier : name;
            if (localIdent) {
              transformed += `registerServerReference(${localIdent}, ${JSON.stringify(relativeFileUrl)}, ${JSON.stringify(name)});\n`;
            }
          }
          const ext = path.extname(args.path);
          return { contents: transformed, loader: ext === ".ts" ? "ts" : ext === ".tsx" ? "tsx" : ext === ".jsx" ? "jsx" : "js" };
        });
      } catch (err) {
        return toEsbuildPluginError(err, args.path, loadedCode);
      }
    });
  },
};

const serverReferencesPluginSsr = {
  name: "dinou-server-references-ssr",
  setup(build) {
    build.onLoad({ filter: /\.[jt]sx?$/ }, async (args) => {
      if (args.path.includes("node_modules")) return null;

      let loadedCode = "";
      try {
        return getCachedFileTransform(args.path, "server-ref-ssr", () => {
          let code;
          try { code = fs.readFileSync(args.path, "utf8"); } catch (e) { return null; }
          loadedCode = code;
          if (!hasServerFunctions(code)) return null;

          const absPath = path.resolve(args.path);
          const relPath = path.relative(projectRoot, absPath).replace(/\\/g, "/");
          const relativeFileUrl = "file:///" + relPath;
          const stubModule = buildSsrServerReferenceModule(code, args.path, relativeFileUrl);
          if (!stubModule) return null;

          return { contents: stubModule, loader: "js" };
        });
      } catch (err) {
        return toEsbuildPluginError(err, args.path, loadedCode);
      }
    });
  },
};

const nodeBuiltins = [
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console",
  "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain",
  "events", "fs", "fs/promises", "http", "http2", "https", "inspector",
  "module", "net", "os", "path", "path/posix", "path/win32", "perf_hooks",
  "process", "punycode", "querystring", "readline", "repl", "stream",
  "stream/consumers", "stream/promises", "stream/web", "string_decoder",
  "timers", "timers/promises", "tls", "trace_events", "tty", "url",
  "util", "util/types", "v8", "vm", "wasi", "worker_threads", "zlib"
];
const externalList = [...nodeBuiltins, ...nodeBuiltins.map((b) => "node:" + b)];

const commonAlias = {
  "dinou/config": path.resolve(dinouDir, "core/config.js"),
  "dinou/server": path.resolve(dinouDir, "server.js"),
  dinou: dinouDir,
};
const commonLoader = {
  ".js": "jsx", ".jsx": "jsx", ".ts": "ts", ".tsx": "tsx",
  ".json": "json", ".css": "empty",
};

const serverAssetPlugin = createServerAssetPlugin({
  projectRoot,
  dinouConfig,
  emitToDevMemory: true,
});

const serverTsconfigAliasesPlugin = esbuildTsconfigAliasesPlugin({
  projectRoot,
  getAssetRegex: () => getAssetExtensionsInfo(dinouConfig, projectRoot).regex,
});

const resolvePkgCache = new Map();
const pkgDirLookupCache = new Map();
const pkgReactUsageCache = new Map();
const builtinModuleSet = new Set(builtinModules);

function extractBarePackageName(specifier) {
  if (!specifier || typeof specifier !== "string") return null;
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  }
  return specifier.split("/")[0] || null;
}

function findNodeModulePackageDir(pkgName, startDir) {
  if (!pkgName) return null;
  const start = path.resolve(startDir || projectRoot);
  const cacheKey = `${pkgName}::${start}`;
  if (pkgDirLookupCache.has(cacheKey)) {
    return pkgDirLookupCache.get(cacheKey);
  }
  let dir = start;
  while (true) {
    const candidate = path.join(dir, "node_modules", pkgName);
    try {
      if (fs.existsSync(path.join(candidate, "package.json"))) {
        const resolved = path.resolve(candidate);
        pkgDirLookupCache.set(cacheKey, resolved);
        return resolved;
      }
    } catch (e) {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  pkgDirLookupCache.set(cacheKey, null);
  return null;
}

function hasReactServerCondition(exportsField) {
  if (!exportsField || typeof exportsField !== "object") return false;
  if ("react-server" in exportsField) return true;
  for (const val of Object.values(exportsField)) {
    if (hasReactServerCondition(val)) return true;
  }
  return false;
}

function packageNeedsRscBundling(pkgDir) {
  if (!pkgDir) return false;
  // 1. Package contains any known "use client" module (including internal submodules
  //    in hybrid RSC+RCC packages whose top-level entry is not a client module).
  if (knownClientFiles && knownClientFiles.size > 0) {
    const prefix =
      process.platform === "win32"
        ? (pkgDir + path.sep).toLowerCase()
        : pkgDir + path.sep;
    for (const cf of knownClientFiles) {
      const cmp = process.platform === "win32" ? cf.toLowerCase() : cf;
      if (cmp.startsWith(prefix)) {
        return true;
      }
    }
  }
  // 2. Package uses React or exposes a "react-server" condition: must be bundled into
  //    ctxA so its `react` imports bind to ctxA's bundled react-server runtime instead
  //    of Node's external client `react`.
  if (pkgReactUsageCache.has(pkgDir)) {
    return pkgReactUsageCache.get(pkgDir);
  }
  let usesReact = false;
  try {
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")
    );
    usesReact = Boolean(
      pkgJson.dependencies?.react ||
        pkgJson.dependencies?.["react-dom"] ||
        pkgJson.peerDependencies?.react ||
        pkgJson.peerDependencies?.["react-dom"] ||
        pkgJson.optionalDependencies?.react ||
        pkgJson.optionalDependencies?.["react-dom"] ||
        hasReactServerCondition(pkgJson.exports)
    );
  } catch (e) {}
  pkgReactUsageCache.set(pkgDir, usesReact);
  return usesReact;
}

function createDevExternalPackagesPlugin(isRsc = true) {
  return {
    name: `dinou-dev-external-packages-${isRsc ? "rsc" : "ssr"}`,
    setup(build) {
      build.onResolve({ filter: /^[^.\/]|^\.[^.\/]/ }, async (args) => {
        // 1. Windows or Unix absolute paths
        if (path.isAbsolute(args.path) || /^[a-zA-Z]:[\\\/]/.test(args.path)) {
          return null;
        }
        // 2. Relative paths or leading slashes
        if (args.path.startsWith(".") || args.path.startsWith("/") || args.path.startsWith("\\")) {
          return null;
        }
        // 3. Virtual modules
        if (args.path.startsWith("\0") || args.path.startsWith("virtual:")) {
          return null;
        }
        // 4. Framework & tsconfig/jsconfig path aliases
        if (args.path === "dinou" || args.path.startsWith("dinou/")) {
          return null;
        }
        if (matchesExplicitUserAlias(args.path, projectRoot)) {
          let pkgExists = false;
          try {
            const cacheKey = `${args.path}::${args.resolveDir || projectRoot}`;
            let resolved = resolvePkgCache.get(cacheKey);
            if (resolved === undefined) {
              try {
                resolved = require.resolve(args.path, {
                  paths: [args.resolveDir || projectRoot],
                });
              } catch (e) {
                resolved = null;
              }
              resolvePkgCache.set(cacheKey, resolved);
            }
            pkgExists = Boolean(resolved);
          } catch (e) {}
          if (!pkgExists) {
            return null;
          }
        }
        // 5. In RSC (ctxA), React packages must remain bundled to preserve react-server condition.
        // In SSR (ctxB), React packages MUST be external so client components and the renderer share the same React singleton!
        if (isRsc) {
          if (
            args.path === "react" ||
            args.path.startsWith("react/") ||
            args.path === "react-dom" ||
            args.path.startsWith("react-dom/") ||
            args.path === "react-server-dom-webpack" ||
            args.path.startsWith("react-server-dom-webpack/") ||
            args.path === "@roggc/react-server-dom-esm" ||
            args.path.startsWith("@roggc/react-server-dom-esm/")
          ) {
            return null;
          }
        }
        // 6. CSS / Stylesheets (handled by server CSS modules plugin / esbuild empty loader)
        if (/\.(css|scss|sass|less)$/i.test(args.path)) {
          return null;
        }
        if (
          resolveStyleImportFromCode(
            args.path,
            args.importer || path.join(args.resolveDir || projectRoot, "__dinou_dev__.js")
          )
        ) {
          return null;
        }
        // 7. React-dependent & client-boundary packages from node_modules:
        // In RSC (ctxA), packages that contain "use client" modules (even internal submodules)
        // or depend on React must stay bundled so clientReferencesPlugin creates proxies and
        // React imports resolve under the "react-server" condition.
        if (isRsc) {
          if (
            args.path.startsWith("node:") ||
            builtinModuleSet.has(args.path)
          ) {
            return { path: args.path, external: true };
          }
          const pkgName = extractBarePackageName(args.path);
          if (pkgName) {
            const pkgDir = findNodeModulePackageDir(
              pkgName,
              args.resolveDir || projectRoot
            );
            if (pkgDir && packageNeedsRscBundling(pkgDir)) {
              return null;
            }
          }
          try {
            const cacheKey = `${args.path}::${args.resolveDir || projectRoot}`;
            let resolved = resolvePkgCache.get(cacheKey);
            if (resolved === undefined) {
              try {
                resolved = require.resolve(args.path, { paths: [args.resolveDir || projectRoot] });
              } catch (e) {
                resolved = null;
              }
              resolvePkgCache.set(cacheKey, resolved);
            }
            if (resolved && knownClientFiles && knownClientFiles.has(path.resolve(resolved))) {
              return null;
            }
          } catch (e) {}
        }

        return { path: args.path, external: true };
      });
    },
  };
}

const banner = {
  js: `import { createRequire as ___createRequire } from 'node:module';
import { AsyncLocalStorage as ___AsyncLocalStorage } from 'node:async_hooks';
const require = ___createRequire(import.meta.url || 'file:///server.js');
const __dirname = '';
const __filename = '';
globalThis.__dinou_require__ = require;
globalThis.__DINOU_DEV__ = true;
if (typeof globalThis.AsyncLocalStorage === 'undefined' && typeof ___AsyncLocalStorage !== 'undefined') {
  globalThis.AsyncLocalStorage = ___AsyncLocalStorage;
}
if (typeof globalThis.__webpack_require__ === 'undefined') {
  globalThis.__webpack_require__ = function(id) {
    if (globalThis.__webpack_modules__ && globalThis.__webpack_modules__[id]) {
      return globalThis.__webpack_modules__[id];
    }
    return {};
  };
}
if (typeof globalThis.__webpack_require__.u === 'undefined') {
  globalThis.__webpack_require__.u = function(chunkId) { return '' + chunkId + '.js'; };
}
if (typeof globalThis.__webpack_chunk_load__ === 'undefined') {
  globalThis.__webpack_chunk_load__ = () => Promise.resolve();
}
var __webpack_require__ = function(id) {
  return globalThis.__webpack_require__ ? globalThis.__webpack_require__(id) : {};
};
__webpack_require__.u = function(chunkId) {
  return (globalThis.__webpack_require__ && globalThis.__webpack_require__.u)
    ? globalThis.__webpack_require__.u(chunkId)
    : '' + chunkId + '.js';
};
var __webpack_chunk_load__ = function(chunkId) {
  return globalThis.__webpack_chunk_load__ ? globalThis.__webpack_chunk_load__(chunkId) : Promise.resolve();
};
`,
};

// Create esbuild contexts
devTimings.discovery = Date.now() - devStartTime;
updateSpinner("Initializing Incremental Dual-Bundle Engine (No fork)...");
const rscOutfile = path.join(devDir, "rsc-engine.mjs");
const ssrOutfile = path.join(devDir, "ssr-engine.mjs");

const serverCssModulesPlugin = createServerCssModulesPlugin({ projectRoot });

async function createRscContext() {
  return esbuild.context({
    entryPoints: { "rsc-engine": path.join(devDir, "rsc-entry.mjs") },
    outdir: devDir,
    write: false,
    splitting: true,
    outExtension: { ".js": ".mjs" },
    chunkNames: "chunks/rsc/[name]-[hash]",
    bundle: true,
    format: "esm",
    target: "node20",
    platform: "node",
    mainFields: ["module", "main"],
    conditions: ["node", "worker", "react-server", "style"],
    external: externalList,
    banner,
    plugins: [
      esbuildContextualDinouPlugin({ projectRoot }),
      serverTsconfigAliasesPlugin,
      clientReferencesPlugin,
      serverReferencesPlugin,
      serverCssModulesPlugin,
      serverAssetPlugin,
      createDevExternalPackagesPlugin(true),
    ],
    alias: commonAlias,
    loader: commonLoader,
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"development"',
      "process.env.DINOU_DEV": '"true"',
      "process.env.DINOU_RUNTIME": '"node-bundle"',
      "process.env.DINOU_BUILD_TOOL": JSON.stringify(
        isWebpackBuild ? "webpack" : process.env.DINOU_BUILD_TOOL || "esbuild"
      ),
    },
    logLevel: "warning",
  });
}

let ctxA = await createRscContext();

async function createSsrContext() {
  return esbuild.context({
    entryPoints: { "ssr-engine": path.join(devDir, "ssr-entry.mjs") },
    outdir: devDir,
    absWorkingDir: projectRoot,
    write: false,
    metafile: true,
    splitting: true,
    outExtension: { ".js": ".mjs" },
    chunkNames: "chunks/ssr/[name]-[hash]",
    bundle: true,
    format: "esm",
    target: "node20",
    platform: "node",
    mainFields: ["module", "main"],
    conditions: ["node", "worker", "browser", "style"],
    external: externalList,
    banner,
    plugins: [
      esbuildContextualDinouPlugin({ projectRoot }),
      serverTsconfigAliasesPlugin,
      serverReferencesPluginSsr,
      serverCssModulesPlugin,
      serverAssetPlugin,
      createDevExternalPackagesPlugin(false),
    ],
    alias: commonAlias,
    loader: commonLoader,
    jsx: "automatic",
    define: getEsbuildPublicEnvDefines({
      mode: "development",
      defineProcessEnvObject: true,
      extra: {
        DINOU_DEV: "true",
        DINOU_RUNTIME: "node-bundle",
        DINOU_BUILD_TOOL: isWebpackBuild
          ? "webpack"
          : process.env.DINOU_BUILD_TOOL || "esbuild",
        ...(process.env.DINOU_DEBUG
          ? { DINOU_DEBUG: process.env.DINOU_DEBUG }
          : {}),
      },
    }),
    logLevel: "warning",
  });
}

let ctxB = await createSsrContext();

let rscModule = null;
let ssrModule = null;
let ssrModulePromise = null;
let engineVersion = 1;
let activeRebuildPromise = null;
let activeSsrSyncPromise = null;
let initialEngineBuildPromise = null;
let ssrSyncTimeout = null;
let rscNeedsRecovery = false;
let ssrNeedsRecovery = false;
let ssrInputFiles = new Set();

const isWinPlatform = process.platform === "win32";
function normalizeSsrInputKey(filePath) {
  const resolved = path.resolve(filePath);
  return isWinPlatform ? resolved.toLowerCase() : resolved;
}

function updateSsrInputFiles(metafile) {
  const nextSet = new Set();
  if (!metafile || !metafile.inputs) {
    ssrInputFiles = nextSet;
    return;
  }
  for (const rawKey of Object.keys(metafile.inputs)) {
    if (!rawKey || typeof rawKey !== "string") continue;
    // Strip plugin namespaces (e.g. "ns:path") while preserving Windows drive letters ("C:/...")
    const colonIdx = rawKey.indexOf(":");
    const cleanKey = colonIdx > 1 ? rawKey.slice(colonIdx + 1) : rawKey;
    const noQuery = cleanKey.split("?")[0].split("#")[0];
    if (!noQuery) continue;
    const absPath = path.resolve(projectRoot, noQuery);
    if (/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(absPath)) continue;
    nextSet.add(normalizeSsrInputKey(absPath));
  }
  ssrInputFiles = nextSet;
}

function isSsrTrackedFile(absFilePath) {
  if (!absFilePath) return false;
  return ssrInputFiles.has(normalizeSsrInputKey(absFilePath));
}

const devChunksDirPrefix = path.join(devDir, "chunks") + path.sep;

function writeEsbuildOutputs(result) {
  if (!result || !Array.isArray(result.outputFiles)) return;
  const createdDirs = new Set();
  for (const outFile of result.outputFiles) {
    const outPath = outFile.path;
    const isHashedChunk = outPath.startsWith(devChunksDirPrefix);
    if (isHashedChunk) {
      try {
        const st = fs.statSync(outPath);
        if (st.size === outFile.contents.byteLength) {
          continue;
        }
      } catch (e) {}
    }
    const dir = path.dirname(outPath);
    if (!createdDirs.has(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      createdDirs.add(dir);
    }
    fs.writeFileSync(outPath, outFile.contents);
  }
}

// Client bundler handle & dev build error overlay state (declared before initial builds to avoid TDZ)
let clientBundlerHandle = null;
let clientBundlerPromise = null;
const devBuildErrors = new Map();
globalThis.__DINOU_DEV_BUILD_ERROR__ = null;
globalThis.__DINOU_DEV_BUILD_ERRORS__ = [];

function getActiveDevBuildErrors() {
  const flattened = [];
  const entries = Array.from(devBuildErrors.values());
  for (let i = entries.length - 1; i >= 0; i--) {
    const list = entries[i];
    if (Array.isArray(list)) {
      flattened.push(...list);
    }
  }
  return dedupeDevBuildErrors(flattened);
}

function getErrorListLocationSignature(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return "";
  return errors.map((e) => getDevBuildErrorLocationKey(e)).join("|");
}

function isDevOverlayDisabled() {
  const val = process.env.DINOU_DEV_OVERLAY;
  return val === "false" || val === "0";
}

function reportDevBuildError(source, err) {
  if (isDevOverlayDisabled()) {
    devBuildErrors.clear();
    globalThis.__DINOU_DEV_BUILD_ERRORS__ = [];
    globalThis.__DINOU_DEV_BUILD_ERROR__ = null;
    return [];
  }
  const formattedList = formatDevBuildErrors(err, { source, projectRoot });
  const prevSig = getErrorListLocationSignature(globalThis.__DINOU_DEV_BUILD_ERRORS__);

  const otherLocations = new Set();
  for (const [k, list] of devBuildErrors.entries()) {
    if (k === source || !Array.isArray(list)) continue;
    for (const item of list) {
      const key = getDevBuildErrorLocationKey(item);
      if (key) otherLocations.add(key);
    }
  }

  const allAlreadyCoveredByOtherSources =
    otherLocations.size > 0 &&
    formattedList.length > 0 &&
    formattedList.every((e) => {
      const key = getDevBuildErrorLocationKey(e);
      return Boolean(key && otherLocations.has(key));
    });

  if (allAlreadyCoveredByOtherSources) {
    // Another compiler pass (e.g. SSR right after Client) hit the exact same location(s).
    // Keep this source behind the existing sources so the active slide stays stable,
    // while still tracking it until every pass compiles cleanly.
    const nextMap = new Map();
    nextMap.set(source, formattedList);
    for (const [k, v] of devBuildErrors.entries()) {
      if (k !== source) nextMap.set(k, v);
    }
    devBuildErrors.clear();
    for (const [k, v] of nextMap.entries()) {
      devBuildErrors.set(k, v);
    }
    const activeErrors = getActiveDevBuildErrors();
    globalThis.__DINOU_DEV_BUILD_ERRORS__ = activeErrors;
    globalThis.__DINOU_DEV_BUILD_ERROR__ = activeErrors[0] || null;
    if (
      activeErrors.length > 0 &&
      getErrorListLocationSignature(activeErrors) !== prevSig
    ) {
      try {
        clientBundlerHandle?.broadcast?.({
          type: "build-error",
          error: activeErrors[0],
          errors: activeErrors,
        });
      } catch (e) {}
    }
    return formattedList;
  }

  devBuildErrors.delete(source);
  devBuildErrors.set(source, formattedList);
  const activeErrors = getActiveDevBuildErrors();
  globalThis.__DINOU_DEV_BUILD_ERRORS__ = activeErrors;
  globalThis.__DINOU_DEV_BUILD_ERROR__ = activeErrors[0] || null;
  try {
    if (activeErrors.length > 0) {
      clientBundlerHandle?.broadcast?.({
        type: "build-error",
        error: activeErrors[0],
        errors: activeErrors,
      });
    }
  } catch (e) {}
  return formattedList;
}

function clearDevBuildError(source) {
  if (isDevOverlayDisabled()) {
    devBuildErrors.clear();
    globalThis.__DINOU_DEV_BUILD_ERRORS__ = [];
    globalThis.__DINOU_DEV_BUILD_ERROR__ = null;
    return;
  }
  if (!devBuildErrors.delete(source)) return;
  const prevSig = getErrorListLocationSignature(globalThis.__DINOU_DEV_BUILD_ERRORS__);
  const remaining = getActiveDevBuildErrors();
  globalThis.__DINOU_DEV_BUILD_ERRORS__ = remaining;
  globalThis.__DINOU_DEV_BUILD_ERROR__ = remaining[0] || null;
  try {
    if (remaining.length > 0) {
      if (getErrorListLocationSignature(remaining) !== prevSig) {
        clientBundlerHandle?.broadcast?.({
          type: "build-error",
          error: remaining[0],
          errors: remaining,
        });
      }
    } else {
      clientBundlerHandle?.broadcast?.({ type: "build-ok" });
    }
  } catch (e) {}
}

async function rebuildRscEngine() {
  try {
    const result = await ctxA.rebuild();
    writeEsbuildOutputs(result);
    rscNeedsRecovery = false;
    clearDevBuildError("rsc");
    return result;
  } catch (err) {
    rscNeedsRecovery = true;
    if (err && typeof err === "object") {
      err.__dinouBuildErrorReported = true;
    }
    reportDevBuildError("rsc", err);
    throw err;
  }
}

async function rebuildSsrEngine() {
  try {
    const result = await ctxB.rebuild();
    writeEsbuildOutputs(result);
    updateSsrInputFiles(result?.metafile);
    ssrNeedsRecovery = false;
    clearDevBuildError("ssr");
    return result;
  } catch (err) {
    ssrNeedsRecovery = true;
    if (err && typeof err === "object") {
      err.__dinouBuildErrorReported = true;
    }
    reportDevBuildError("ssr", err);
    throw err;
  }
}

function syncSsrEngine() {
  if (ssrSyncTimeout) {
    clearTimeout(ssrSyncTimeout);
    ssrSyncTimeout = null;
  }
  const v = "?v=" + Date.now();
  let promise;
  promise = (async () => {
    try {
      const tB = Date.now();
      await rebuildSsrEngine();
      logTimeline(`ctxB (SSR Engine) rebuilt in ${Date.now() - tB}ms`);
      const mod = await dynamicImportWithRetry(pathToFileURL(ssrOutfile).href + v);
      ssrModule = mod;
      logTimeline(`SSR module imported into V8 runtime`);
      return mod;
    } catch (err) {
      ssrNeedsRecovery = true;
      console.error("❌ [SSR Engine Rebuild Error]:", err);
      throw err;
    }
  })().finally(() => {
    if (activeSsrSyncPromise === promise) activeSsrSyncPromise = null;
    if (ssrModulePromise === promise) ssrModulePromise = null;
  });
  activeSsrSyncPromise = promise;
  ssrModulePromise = promise;
  return promise;
}

function scheduleSsrSync(delay = 50) {
  if (ssrSyncTimeout) clearTimeout(ssrSyncTimeout);
  ssrSyncTimeout = setTimeout(() => {
    ssrSyncTimeout = null;
    syncSsrEngine().catch(() => {});
  }, delay);
}

async function getSsrModule() {
  if (ssrSyncTimeout) {
    clearTimeout(ssrSyncTimeout);
    ssrSyncTimeout = null;
    return await syncSsrEngine();
  }
  if (activeSsrSyncPromise) {
    return await activeSsrSyncPromise;
  }
  if (ssrModulePromise) {
    return await ssrModulePromise;
  }
  if (ssrModule) return ssrModule;
  const v = "?v=" + engineVersion;
  ssrModulePromise = dynamicImportWithRetry(pathToFileURL(ssrOutfile).href + v).then((mod) => {
    ssrModule = mod;
    ssrModulePromise = null;
    return mod;
  });
  return await ssrModulePromise;
}

async function doInitialBuild() {
  const tBuild0 = Date.now();
  await Promise.all([rebuildRscEngine(), rebuildSsrEngine()]);
  devTimings.engineBuild = Date.now() - tBuild0;
  await yieldToEventLoop();

  const tImport0 = Date.now();
  const v = "?v=" + engineVersion;
  rscModule = await dynamicImportWithRetry(pathToFileURL(rscOutfile).href + v);
  await yieldToEventLoop();
  devTimings.engineImport = Date.now() - tImport0;

  if (process.env.DINOU_STANDALONE_SERVER === "true") {
    ssrModule = await dynamicImportWithRetry(pathToFileURL(ssrOutfile).href + v);
    ssrModulePromise = Promise.resolve(ssrModule);
    updateSpinner("Dual-Bundle engine compiled. Starting server...");
  }
}

if (process.env.DINOU_BUILD_DEV_ONLY === "true") {
  await Promise.all([rebuildRscEngine(), rebuildSsrEngine()]);
  await ctxA.dispose();
  await ctxB.dispose();
  stopSpinner();
  process.exit(0);
}

if (process.env.DINOU_STANDALONE_SERVER === "true") {
  await doInitialBuild();
} else {
  // Launch Dual-Bundle engine compilation and import concurrently in the background while client bundler runs
  initialEngineBuildPromise = doInitialBuild().catch((err) => {
    console.error("❌ [Dinou Dev] Initial Dual-Bundle engine build error:", err);
  });
  updateSpinner("Starting in-process client bundler...");
}

const isDebug =
  process.env.DINOU_DEBUG === "true" ||
  process.env.DINOU_DEBUG === "1" ||
  process.env.DEBUG === "true" ||
  process.env.DEBUG === "1";

globalThis.__TIMELINE_T0__ = 0;
const timelineTime = () => new Date().toTimeString().slice(0, 8) + "." + String(Date.now() % 1000).padStart(3, "0");
const timelineRel = () => globalThis.__TIMELINE_T0__ ? `[+${Date.now() - globalThis.__TIMELINE_T0__}ms]` : `[+0ms]`;
const logTimeline = (msg) => {
  if (isDebug) {
    console.log(`⏱️ [TIMELINE ${timelineTime()}] ${timelineRel()} ${msg}`);
  }
};

// Client build timing & broadcast helper
let activeClientBuildPromise = null;
let activeClientBuildResolve = null;
let clientBuildStartTime = 0;

function notifyClientBuildStart() {
  clientBuildStartTime = Date.now();
  logTimeline(`Client Bundler build started...`);
  if (!activeClientBuildPromise) {
    activeClientBuildPromise = new Promise((resolve) => {
      activeClientBuildResolve = resolve;
    });
  }
}

let lastClientBuildDetails = "";

function notifyClientBuildEnd() {
  const elapsed = Date.now() - clientBuildStartTime;
  const tool = (isWebpackBuild ? "webpack" : (process.env.DINOU_BUILD_TOOL || "esbuild")).toLowerCase();

  if (tool === "esbuild") {
    const core = globalThis.__ESBUILD_CORE_TIME__ || 0;
    const swc = globalThis.__DINOU_SWC_TIME__ || 0;
    const swcCount = globalThis.__DINOU_SWC_COUNT__ || 0;
    const assetsTime = globalThis.__DINOU_ASSETS_TIME__ || 0;
    const stable = globalThis.__DINOU_STABLE_TIME__ || 0;
    const wrap = globalThis.__DINOU_WRAP_TIME__ || 0;
    const writeTotal = globalThis.__DINOU_WRITE_TOTAL__ || 0;
    const broadcast = globalThis.__DINOU_BROADCAST_TIME__ || 0;
    const rcm = globalThis.__DINOU_RCM_TIME__ || 0;
    const details = [];
    if (core > 0) details.push(`core: ${core}ms`);
    if (swcCount > 0) details.push(`SWC: ${swc}ms (${swcCount} files)`);
    if (assetsTime > 0) details.push(`Assets: ${assetsTime}ms`);
    if (stable > 0) details.push(`Stable: ${stable}ms`);
    if (wrap > 0) details.push(`Wrap: ${wrap}ms`);
    if (writeTotal > 0) details.push(`Write: ${writeTotal}ms`);
    if (broadcast > 0) details.push(`Bcast: ${broadcast}ms`);
    if (rcm > 0) details.push(`RCM: ${rcm}ms`);
    const detailsStr = details.length > 0 ? ` [${details.join(" | ")}]` : "";
    lastClientBuildDetails = isDebug ? detailsStr : "";
    delete globalThis.__DINOU_SWC_TIME__;
    delete globalThis.__DINOU_SWC_COUNT__;
    logTimeline(`Client Bundler (esbuild) build finished in ${elapsed}ms${detailsStr}`);
  } else if (tool === "rollup") {
    const manifestTime = globalThis.__DINOU_ROLLUP_MANIFEST_TIME__ || 0;
    const details = [];
    if (manifestTime > 0) details.push(`Manifest AST: ${manifestTime}ms`);
    if (globalThis.__DINOU_ROLLUP_TIMINGS__) {
      for (const t of globalThis.__DINOU_ROLLUP_TIMINGS__.slice(0, 5)) {
        const cleanName = t.name
          .replace(/^[#-]+\s*/, "")
          .replace(/plugin\s+\d+\s*\((.+?)\)/, "$1");
        details.push(`${cleanName}: ${t.ms}ms`);
      }
    }
    const detailsStr = details.length > 0 ? ` [${details.join(" | ")}]` : "";
    logTimeline(`Client Bundler (Rollup) build finished in ${elapsed}ms${detailsStr}`);
  } else {
    logTimeline(`Client Bundler (${tool}) build finished in ${elapsed}ms`);
  }

  if (activeClientBuildResolve) {
    activeClientBuildResolve();
    activeClientBuildResolve = null;
  }
  activeClientBuildPromise = null;
}

async function broadcastToClients(msg) {
  try {
    const handle = clientBundlerHandle || (await clientBundlerPromise);
    handle?.broadcast?.(msg);
  } catch (e) {}
}

// Trigger an incremental rebuild with batching and queueing
let isRebuilding = false;
const queuedChanges = new Map();
let pendingBroadcastReload = false;
let pendingBroadcastStyleUpdate = false;
const pendingBroadcastRscPaths = new Set();
const deferredRscUpdatePaths = new Set();

async function flushPendingBroadcasts() {
  if (queuedChanges.size > 0 || pendingSrcChanges.size > 0) {
    return;
  }
  if (devBuildErrors.size > 0) {
    for (const p of pendingBroadcastRscPaths) {
      deferredRscUpdatePaths.add(p);
    }
    pendingBroadcastReload = false;
    pendingBroadcastStyleUpdate = false;
    pendingBroadcastRscPaths.clear();
    return;
  }
  const shouldReload = pendingBroadcastReload;
  const shouldStyleUpdate = pendingBroadcastStyleUpdate;
  const rscPaths = Array.from(pendingBroadcastRscPaths);
  pendingBroadcastReload = false;
  pendingBroadcastStyleUpdate = false;
  pendingBroadcastRscPaths.clear();

  if (shouldReload) {
    deferredRscUpdatePaths.clear();
    await broadcastToClients({ type: "reload" });
    return;
  }
  if (deferredRscUpdatePaths.size > 0) {
    for (const p of deferredRscUpdatePaths) {
      if (!rscPaths.includes(p)) {
        rscPaths.push(p);
      }
    }
    deferredRscUpdatePaths.clear();
  }
  if (shouldStyleUpdate) {
    await broadcastToClients({ type: "style-update", url: "/styles.css" });
  }
  for (const absFilePath of rscPaths) {
    await broadcastToClients({ type: "rsc-update", path: absFilePath });
  }
}

async function doRebuildBatch(changesMap) {
  const t0 = Date.now();
  const batchServerRscPaths = [];
  try {
    const fileCount = changesMap.size;
    const firstPath = changesMap.keys().next().value || "";
    const baseName = fileCount === 1 ? path.basename(firstPath) : `${fileCount} files`;
    logTimeline(`doRebuildBatch executing for ${baseName}`);
    startSpinner(`Recompiling changes in ${baseName}...`);

    let needsStructureRebuild = false;
    let needsClientBundlerRestart = false;
    let hasClientChanges = false;
    let hasServerChanges = false;
    let hasCssChanges = false;
    let hasNonCssChanges = false;
    const clientRebuildPromises = [];
    const clientFilesToNotify = [];
    let needsStyleRefresh = false;

    for (const [absFilePath, eventType] of changesMap) {
      if (eventType === "addDir") {
        continue;
      }
      if (eventType === "unlinkDir") {
        needsStructureRebuild = true;
        hasNonCssChanges = true;
        const dirPrefix = (absFilePath.endsWith(path.sep) ? absFilePath : absFilePath + path.sep).toLowerCase();
        for (const cf of Array.from(knownClientFiles)) {
          if (cf.toLowerCase().startsWith(dirPrefix)) {
            knownClientFiles.delete(cf);
            needsClientBundlerRestart = true;
          }
        }
        for (const sf of Array.from(knownServerFiles)) {
          if (sf.toLowerCase().startsWith(dirPrefix)) {
            knownServerFiles.delete(sf);
            needsClientBundlerRestart = true;
          }
        }
        continue;
      }
      const isStructureChange = eventType === "add" || eventType === "unlink";
      if (isStructureChange) {
        needsStructureRebuild = true;
      }

      const normLower = absFilePath.toLowerCase();
      const activeAssetRegex = getAssetExtensionsInfo(dinouConfig, projectRoot).regex;
      const isAssetFile = activeAssetRegex.test(absFilePath);
      const isCssFile = normLower.endsWith(".css") || normLower.endsWith(".scss") || normLower.endsWith(".less");
      const isCssModuleFile = normLower.endsWith(".module.css");
      let cssModuleClassesChanged = false;
      if (isCssFile) {
        hasCssChanges = true;
        if (isCssModuleFile) {
          try {
            cssModuleClassesChanged = await didCssModuleExportsChange(absFilePath);
          } catch (e) {
            cssModuleClassesChanged = true;
          }
        }
      }
      if (!isCssFile || cssModuleClassesChanged) {
        hasNonCssChanges = true;
      }

      let isClientFile = false;
      let isServerFile = false;
      let currentServerActions = [];

      if (!isAssetFile && !isCssFile && fs.existsSync(absFilePath)) {
        try {
          const content = fs.readFileSync(absFilePath, "utf8");
          const trimmed = content.trim();
          isClientFile = useClientRegex.test(trimmed);
          if (!isClientFile) {
            if (useServerRegex.test(trimmed)) {
              currentServerActions = parseExports(content) || [];
              isServerFile = currentServerActions.length > 0;
            } else if (hasServerFunctions(content)) {
              try {
                const sfRes = transformServerFunctions(content, absFilePath);
                currentServerActions = sfRes?.actions || [];
                isServerFile = currentServerActions.length > 0;
              } catch (e) {
                isServerFile = false;
              }
            }
          }
        } catch (e) {}
      }

      const relServerPath = path.relative(projectRoot, absFilePath).replace(/\\/g, "/");
      const prevServerActionsRaw = parsedServerFunctionsManifest[relServerPath];
      const prevServerActions = prevServerActionsRaw
        ? (Array.isArray(prevServerActionsRaw) ? prevServerActionsRaw : Array.from(prevServerActionsRaw))
        : [];
      const serverActionsChanged =
        prevServerActions.length !== currentServerActions.length ||
        prevServerActions.some((act, idx) => act !== currentServerActions[idx]);

      if (isServerFile) {
        liveServerFunctionsMap.set(relServerPath, currentServerActions);
        parsedServerFunctionsManifest[relServerPath] = currentServerActions;
        if (typeof globalThis !== "undefined") {
          if (globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__) {
            globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__[relServerPath] = currentServerActions;
          }
          if (globalThis.__DINOU_SERVER_FUNCTIONS_MANIFEST__) {
            globalThis.__DINOU_SERVER_FUNCTIONS_MANIFEST__[relServerPath] = currentServerActions;
          }
        }
      } else if (prevServerActions.length > 0 || liveServerFunctionsMap.has(relServerPath)) {
        liveServerFunctionsMap.set(relServerPath, null);
        delete parsedServerFunctionsManifest[relServerPath];
        if (typeof globalThis !== "undefined") {
          if (globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__) {
            delete globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__[relServerPath];
          }
          if (globalThis.__DINOU_SERVER_FUNCTIONS_MANIFEST__) {
            delete globalThis.__DINOU_SERVER_FUNCTIONS_MANIFEST__[relServerPath];
          }
        }
      }

      const wasClientFile = knownClientFiles.has(absFilePath);
      const clientDirectiveChanged = isClientFile !== wasClientFile;

      const wasServerFile = knownServerFiles.has(absFilePath);
      const serverDirectiveChanged = isServerFile !== wasServerFile;

      if (isClientFile) {
        knownClientFiles.add(absFilePath);
      } else {
        knownClientFiles.delete(absFilePath);
      }

      if (isServerFile) {
        knownServerFiles.add(absFilePath);
      } else {
        knownServerFiles.delete(absFilePath);
      }

      const isJsTsSource =
        normLower.endsWith(".tsx") ||
        normLower.endsWith(".jsx") ||
        normLower.endsWith(".ts") ||
        normLower.endsWith(".js");

      const isPageRoute = /(?:^|[\\/])(page|layout)\.[jt]sx?$/i.test(absFilePath);

      const isClientRelevant =
        isClientFile ||
        wasClientFile ||
        clientDirectiveChanged ||
        isCssFile ||
        isAssetFile ||
        (isJsTsSource && !isPageRoute);

      if (isClientFile) {
        getCachedFileExports(absFilePath);
        const cached = compExportsCache.get(absFilePath);
        if (cached?.exportsChanged) {
          needsStructureRebuild = true;
          needsClientBundlerRestart = true;
        }
      }

      if (clientDirectiveChanged || serverDirectiveChanged || serverActionsChanged) {
        needsStructureRebuild = true;
      }
      if (
        clientDirectiveChanged ||
        (serverDirectiveChanged && !isPageRoute) ||
        (isStructureChange && (isClientRelevant || isCssFile))
      ) {
        needsClientBundlerRestart = true;
      }

      if (isClientRelevant) {
        clientFilesToNotify.push(absFilePath);
      } else if (isJsTsSource && isPageRoute) {
        if (clientBundlerHandle?.refreshStyles) {
          needsStyleRefresh = true;
        } else {
          clientFilesToNotify.push(absFilePath);
        }
      }
      if (isAssetFile && clientBundlerHandle?.refreshStyles) {
        needsStyleRefresh = true;
      }

      const isSsrSharedDep =
        !isServerFile &&
        !isCssFile &&
        !isAssetFile &&
        isSsrTrackedFile(absFilePath);

      if (isClientFile || isSsrSharedDep || cssModuleClassesChanged || isAssetFile) {
        hasClientChanges = true;
      }
      if (isServerFile || cssModuleClassesChanged || isAssetFile || (!isClientFile && !isCssFile)) {
        hasServerChanges = true;
      }
    }

    if (hasServerChanges) {
      for (const [absFilePath] of changesMap) {
        const lowerPath = absFilePath.toLowerCase();
        const isPureNonModuleCss =
          (lowerPath.endsWith(".css") ||
            lowerPath.endsWith(".scss") ||
            lowerPath.endsWith(".less")) &&
          !lowerPath.endsWith(".module.css");
        if (!isPureNonModuleCss) {
          batchServerRscPaths.push(absFilePath);
        }
      }
    }

    if (needsStructureRebuild) {
      try {
        const layoutsSync = syncGeneratedLayoutsModule(projectRoot, fs);
        if (layoutsSync.changed && layoutsSync.filePath) {
          clientFilesToNotify.push(layoutsSync.filePath);
        }
      } catch (e) {}
    }

    // For Esbuild/Rollup, `restart()` recreates the bundler and compiles all files
    // fresh from disk, so firing incremental notifications before `restart()` would
    // just race against context disposal. Webpack's `restart()` awaits its watch
    // compiler, so Webpack still needs the per-file invalidation notifications.
    const willRecreateClientBundler =
      needsClientBundlerRestart && Boolean(clientBundlerHandle?.restart) && !isWebpackBuild;
    if (!willRecreateClientBundler) {
      if (clientFilesToNotify.length > 0) {
        if (clientBundlerHandle?.notifyFilesChanged) {
          clientRebuildPromises.push(
            clientBundlerHandle.notifyFilesChanged(clientFilesToNotify)
          );
        } else if (clientBundlerHandle?.notifyFileChanged) {
          for (const fp of clientFilesToNotify) {
            clientRebuildPromises.push(clientBundlerHandle.notifyFileChanged(fp));
          }
        }
      }
      if (needsStyleRefresh && clientBundlerHandle?.refreshStyles) {
        clientRebuildPromises.push(clientBundlerHandle.refreshStyles());
      }
    }

    if (needsClientBundlerRestart && clientBundlerHandle?.restart) {
      updateSpinner(`Directive or structure change detected. Recreating client bundle...`);
      await clientBundlerHandle.restart();
      pendingBroadcastReload = true;
      if (!needsStructureRebuild) {
        if (rscNeedsRecovery || !fs.existsSync(rscOutfile)) {
          await rebuildRscEngine();
          engineVersion = Date.now();
          rscModule = await dynamicImportWithRetry(
            pathToFileURL(rscOutfile).href + "?v=" + engineVersion
          );
        }
        if (ssrNeedsRecovery || !fs.existsSync(ssrOutfile)) {
          await syncSsrEngine();
        }
        await flushPendingBroadcasts();
        logSuccess(`Recreated bundle for ${baseName} in ${Date.now() - t0}ms`);
        return;
      }
    }

    if (needsStructureRebuild) {
      if (clientRebuildPromises.length > 0) {
        await Promise.all(clientRebuildPromises);
      }
      if (activeClientBuildPromise) {
        await activeClientBuildPromise;
      }
      await updateManifestsState({ forceRescan: true });
      generateEntryFiles();
      await Promise.all([rebuildRscEngine(), rebuildSsrEngine()]);
      engineVersion = Date.now();
      const v = "?v=" + engineVersion;
      rscModule = await dynamicImportWithRetry(pathToFileURL(rscOutfile).href + v);
      ssrModule = await dynamicImportWithRetry(pathToFileURL(ssrOutfile).href + v);
      logTimeline(`SSR module imported into V8 runtime`);
      logSuccess(`Rebuilt in ${Date.now() - t0}ms (${baseName})`);
      if (clientRebuildPromises.length > 0) {
        await Promise.all(clientRebuildPromises);
      }
      if (activeClientBuildPromise) {
        await activeClientBuildPromise;
      }
      if (hasNonCssChanges || !hasCssChanges || isWebpackBuild) {
        pendingBroadcastReload = true;
      }
      await flushPendingBroadcasts();
    } else {
      if (clientRebuildPromises.length > 0) {
        await Promise.all(clientRebuildPromises);
      }
      if (activeClientBuildPromise) {
        await activeClientBuildPromise;
      }

      const shouldRebuildRsc =
        hasServerChanges || rscNeedsRecovery || !fs.existsSync(rscOutfile);
      const shouldRebuildSsr =
        hasClientChanges || ssrNeedsRecovery || !fs.existsSync(ssrOutfile);

      const rebuildTasks = [];
      if (shouldRebuildRsc) {
        rebuildTasks.push((async () => {
          await rebuildRscEngine();
          engineVersion = Date.now();
          const v = "?v=" + engineVersion;
          rscModule = await dynamicImportWithRetry(pathToFileURL(rscOutfile).href + v);
          logTimeline(`RSC engine rebuilt`);
        })());
      }
      if (shouldRebuildSsr) {
        rebuildTasks.push(syncSsrEngine());
      }

      await Promise.all(rebuildTasks);

      const buildDetails = isDebug && lastClientBuildDetails ? lastClientBuildDetails : "";
      lastClientBuildDetails = "";
      logSuccess(`Rebuilt in ${Date.now() - t0}ms (${baseName})${buildDetails}`);

      if (isWebpackBuild) {
        if (hasClientChanges) {
          pendingBroadcastReload = true;
        } else {
          if (hasCssChanges) {
            pendingBroadcastStyleUpdate = true;
          }
          if (hasServerChanges) {
            for (const [absFilePath] of changesMap) {
              pendingBroadcastRscPaths.add(absFilePath);
            }
          }
        }
      } else if (hasServerChanges) {
        for (const [absFilePath] of changesMap) {
          const lowerPath = absFilePath.toLowerCase();
          const isPureNonModuleCss =
            (lowerPath.endsWith(".css") ||
              lowerPath.endsWith(".scss") ||
              lowerPath.endsWith(".less")) &&
            !lowerPath.endsWith(".module.css");
          if (!isPureNonModuleCss) {
            pendingBroadcastRscPaths.add(absFilePath);
          }
        }
      }
      await flushPendingBroadcasts();
    }
  } catch (err) {
    for (const p of batchServerRscPaths) {
      deferredRscUpdatePaths.add(p);
    }
    pendingBroadcastReload = false;
    pendingBroadcastStyleUpdate = false;
    pendingBroadcastRscPaths.clear();
    stopSpinner();
    console.error("❌ [Dinou Dev] Rebuild error:", err);
    if (!err?.__dinouBuildErrorReported) {
      reportDevBuildError("rsc", err);
    }
    showIdleStatus();
  }
}

async function triggerRebuildBatch(changesMap) {
  for (const [p, evt] of changesMap) {
    queuedChanges.set(p, evt);
  }

  if (isRebuilding) {
    return activeRebuildPromise;
  }

  isRebuilding = true;
  activeRebuildPromise = (async () => {
    try {
      while (queuedChanges.size > 0 || pendingSrcChanges.size > 0) {
        if (pendingSrcChanges.size > 0) {
          if (srcDebounce) {
            clearTimeout(srcDebounce);
            srcDebounce = null;
          }
          for (const [p, evt] of pendingSrcChanges) {
            queuedChanges.set(p, evt);
          }
          pendingSrcChanges.clear();
        }
        const currentBatch = new Map(queuedChanges);
        queuedChanges.clear();
        await doRebuildBatch(currentBatch);
      }
      await flushPendingBroadcasts();
    } finally {
      isRebuilding = false;
      activeRebuildPromise = null;
    }
  })();

  return activeRebuildPromise;
}

async function triggerRebuild(filePath = "", eventType = "change") {
  const map = new Map();
  if (filePath) map.set(path.resolve(filePath), eventType);
  return triggerRebuildBatch(map);
}

// Watch src/ (and ejected dinou/core/ if present) with chokidar
let srcDebounce = null;
const pendingSrcChanges = new Map();
const watchTargets = [srcDir];
const ejectedCoreDir = path.resolve(projectRoot, "dinou/core");
if (fs.existsSync(ejectedCoreDir)) {
  watchTargets.push(ejectedCoreDir);
}

const srcWatcher = chokidar.watch(watchTargets, {
  ignoreInitial: true,
  ignored: [/node_modules/, /\.git/],
  awaitWriteFinish: {
    stabilityThreshold: 20,
    pollInterval: 10,
  },
});

srcWatcher.on("all", (event, fullPath) => {
  globalThis.__TIMELINE_T0__ = Date.now();
  logTimeline(`File change detected: ${event} ${path.basename(fullPath)}`);
  const isDirEvt = event === "addDir" || event === "unlinkDir";
  const isEscapedPath = isUnderscoreEscapedSrcPath(fullPath, projectRoot, { isDirectory: isDirEvt });
  if (!isDirEvt) {
    const isConfigDep = isTrackedDinouConfigDependency(fullPath, projectRoot);
    const shouldRecoverFailedConfig =
      lastDinouConfigLoadFailed && getDinouConfigTrackedDepsCount(projectRoot) === 0;
    if (isConfigDep || shouldRecoverFailedConfig) {
      scheduleDinouConfigReload(fullPath);
      if (pendingSrcChanges.size === 0) return;
    }
  }
  if (!isEscapedPath && event !== "addDir") {
    pendingSrcChanges.set(path.resolve(fullPath), event);
  }
  if (
    isDirEvt ||
    ((event === "add" || event === "unlink") &&
      /(?:^|[\\/])(?:page|page_functions|layout|layout_functions|layout\.functions|error|not_found|dinou)\.(?:[jt]sx?|mjs)$/i.test(fullPath))
  ) {
    try {
      generateRouteTypes(projectRoot);
    } catch (e) {}
  }
  if (pendingSrcChanges.size === 0) return;
  if (srcDebounce) clearTimeout(srcDebounce);
  srcDebounce = setTimeout(() => {
    srcDebounce = null;
    logTimeline(`Debounce timer fired, triggering rebuild...`);
    const batch = new Map(pendingSrcChanges);
    pendingSrcChanges.clear();
    triggerRebuildBatch(batch);
  }, 50);
});

// Watch root .env* files for live environment hot-reloading in dev
let envDebounce = null;
let pendingEnvChangedPath = null;
let activeEnvReloadPromise = null;

async function triggerEnvReload(fullPath) {
  const prev = activeEnvReloadPromise;
  let runPromise;
  runPromise = (async () => {
    if (prev) {
      try {
        await prev;
      } catch (e) {}
    }
    try {
      const envName = fullPath ? path.basename(fullPath) : ".env";
      const reloadRes = loadEnvFiles(projectRoot, {
        mode: "development",
        reload: true,
      });
      try {
        generateRouteTypes(projectRoot);
      } catch (e) {}

      if (!reloadRes.changed && !reloadRes.publicEnvChanged) {
        return;
      }

      try {
        const dist2Dir = path.resolve(projectRoot, ".dinou/dist2");
        if (fs.existsSync(dist2Dir)) {
          fs.rmSync(dist2Dir, { recursive: true, force: true });
        }
      } catch (e) {}

      if (reloadRes.publicEnvChanged) {
        logInfo(`Reloaded ${envName} (DINOU_PUBLIC_* updated). Rebuilding client & SSR...`);
        globalThis.__DINOU_DEV_BUNDLE_EPOCH__ =
          Number(globalThis.__DINOU_DEV_BUNDLE_EPOCH__ || 0) + 1;
        fileTransformCache.clear();
        if (clientBundlerHandle?.refreshPublicEnv) {
          await clientBundlerHandle.refreshPublicEnv();
        } else if (clientBundlerHandle?.restart) {
          await clientBundlerHandle.restart();
        }
        await updateManifestsState({ forceRescan: false });
        await ctxB.dispose();
        ctxB = await createSsrContext();
        await syncSsrEngine();
      } else {
        logSuccess(`Reloaded server environment from ${envName}`);
      }

      clientBundlerHandle?.broadcast?.({ type: "reload" });
    } catch (err) {
      console.error("❌ [Dinou Dev] Failed to hot-reload .env file:", err);
    }
  })().finally(() => {
    if (activeEnvReloadPromise === runPromise) {
      activeEnvReloadPromise = null;
    }
  });
  activeEnvReloadPromise = runPromise;
  return runPromise;
}

let tsconfigDebounce = null;
let pendingTsconfigChangedPath = null;
let activeTsconfigReloadPromise = null;
const watchedExternalTsconfigs = new Set();

function isRootTsconfigOrJsconfig(filePath) {
  if (!filePath) return false;
  const resolved = path.resolve(filePath);
  if (path.dirname(resolved).toLowerCase() !== path.resolve(projectRoot).toLowerCase()) {
    return false;
  }
  const base = path.basename(resolved).toLowerCase();
  return base === "tsconfig.json" || base === "jsconfig.json";
}

const tsconfigExtendsWatcher = chokidar.watch([], {
  ignoreInitial: true,
  awaitWriteFinish: {
    stabilityThreshold: 20,
    pollInterval: 10,
  },
});

function syncWatchedExternalTsconfigs() {
  try {
    const nextExternal = new Set();
    for (const cfgPath of getWatchedTsconfigFiles(projectRoot)) {
      const absCfg = path.resolve(cfgPath);
      if (absCfg.includes("node_modules")) continue;
      if (isRootTsconfigOrJsconfig(absCfg)) continue;
      nextExternal.add(absCfg);
    }
    for (const oldPath of Array.from(watchedExternalTsconfigs)) {
      if (!nextExternal.has(oldPath)) {
        watchedExternalTsconfigs.delete(oldPath);
        try {
          tsconfigExtendsWatcher.unwatch(oldPath);
        } catch (e) {}
      }
    }
    for (const newPath of nextExternal) {
      if (!watchedExternalTsconfigs.has(newPath)) {
        watchedExternalTsconfigs.add(newPath);
        try {
          tsconfigExtendsWatcher.add(newPath);
        } catch (e) {}
      }
    }
  } catch (e) {}
}

syncWatchedExternalTsconfigs();

async function triggerTsconfigReload(fullPath) {
  const prev = activeTsconfigReloadPromise;
  let runPromise;
  runPromise = (async () => {
    if (prev) {
      try {
        await prev;
      } catch (e) {}
    }
    try {
      const cfgName = fullPath ? path.basename(fullPath) : "tsconfig.json";
      clearTsconfigAliasCache(projectRoot);
      clearServerCssModulesCache();
      resolvePkgCache.clear();
      fileTransformCache.clear();
      syncWatchedExternalTsconfigs();

      try {
        generateRouteTypes(projectRoot);
      } catch (e) {}

      try {
        const dist2Dir = path.resolve(projectRoot, ".dinou/dist2");
        if (fs.existsSync(dist2Dir)) {
          fs.rmSync(dist2Dir, { recursive: true, force: true });
        }
      } catch (e) {}

      logInfo(`Reloading path aliases from ${cfgName}...`);
      globalThis.__DINOU_DEV_BUNDLE_EPOCH__ =
        Number(globalThis.__DINOU_DEV_BUNDLE_EPOCH__ || 0) + 1;

      if (clientBundlerHandle?.refreshAliases) {
        await clientBundlerHandle.refreshAliases();
      } else if (clientBundlerHandle?.restart) {
        await clientBundlerHandle.restart();
      }

      await updateManifestsState({ forceRescan: true });
      generateEntryFiles();

      await ctxA.dispose();
      ctxA = await createRscContext();
      await rebuildRscEngine();
      engineVersion++;
      rscModule = await dynamicImportWithRetry(
        pathToFileURL(rscOutfile).href + "?v=" + engineVersion
      );

      await ctxB.dispose();
      ctxB = await createSsrContext();
      await syncSsrEngine();

      clearDevBuildError("tsconfig");
      logSuccess(`Reloaded path aliases from ${cfgName}`);
      clientBundlerHandle?.broadcast?.({ type: "reload" });
    } catch (err) {
      console.error("❌ [Dinou Dev] Failed to hot-reload path aliases:", err);
      reportDevBuildError("tsconfig", err);
    }
  })().finally(() => {
    if (activeTsconfigReloadPromise === runPromise) {
      activeTsconfigReloadPromise = null;
    }
  });
  activeTsconfigReloadPromise = runPromise;
  return runPromise;
}

function scheduleTsconfigReload(fullPath) {
  pendingTsconfigChangedPath = fullPath;
  if (tsconfigDebounce) clearTimeout(tsconfigDebounce);
  tsconfigDebounce = setTimeout(() => {
    tsconfigDebounce = null;
    const changedPath = pendingTsconfigChangedPath;
    pendingTsconfigChangedPath = null;
    triggerTsconfigReload(changedPath);
  }, 50);
}

tsconfigExtendsWatcher.on("all", (event, fullPath) => {
  if (event === "addDir" || event === "unlinkDir") return;
  scheduleTsconfigReload(fullPath);
});

const envWatcher = chokidar.watch(projectRoot, {
  ignoreInitial: true,
  depth: 0,
  awaitWriteFinish: {
    stabilityThreshold: 20,
    pollInterval: 10,
  },
});

let configDebounce = null;
let pendingConfigChangedPath = null;
let activeConfigReloadPromise = null;

async function triggerDinouConfigReload(fullPath) {
  const prev = activeConfigReloadPromise;
  let runPromise;
  runPromise = (async () => {
    if (prev) {
      try {
        await prev;
      } catch (e) {}
    }
    try {
      const cfgName = fullPath ? path.basename(fullPath) : "dinou.config";
      clearDinouConfigCache(projectRoot);
      const nextConfig = await getDinouConfig(projectRoot);
      lastDinouConfigLoadFailed = isDinouConfigLoadFailed(nextConfig);
      for (const k of Object.keys(dinouConfig)) {
        delete dinouConfig[k];
      }
      if (nextConfig && typeof nextConfig === "object") {
        Object.assign(dinouConfig, nextConfig);
      }

      const nextSetupFiles = resolveSetupFiles(projectRoot, dinouConfig);
      setupFiles.length = 0;
      setupFiles.push(...nextSetupFiles);
      globalThis.__DINOU_CONFIG_RELOAD_SEQ__ =
        Number(globalThis.__DINOU_CONFIG_RELOAD_SEQ__ || 0) + 1;
      if (setupFiles.length > 0) {
        await executeSetupFilesInDevProcess(setupFiles);
      }

      if (dinouConfig.storage) {
        setStorageAdapter(dinouConfig.storage);
      }

      await applyServerPlugins(server);

      try {
        generateRouteTypes(projectRoot);
      } catch (e) {}

      try {
        const dist2Dir = path.resolve(projectRoot, ".dinou/dist2");
        if (fs.existsSync(dist2Dir)) {
          fs.rmSync(dist2Dir, { recursive: true, force: true });
        }
      } catch (e) {}

      logInfo(`Reloading configuration from ${cfgName}...`);
      globalThis.__DINOU_DEV_BUNDLE_EPOCH__ =
        Number(globalThis.__DINOU_DEV_BUNDLE_EPOCH__ || 0) + 1;
      fileTransformCache.clear();

      if (clientBundlerHandle?.refreshAliases) {
        await clientBundlerHandle.refreshAliases();
      } else if (clientBundlerHandle?.restart) {
        await clientBundlerHandle.restart();
      }

      await updateManifestsState({ forceRescan: true });
      generateEntryFiles();

      await ctxA.dispose();
      ctxA = await createRscContext();
      await rebuildRscEngine();
      engineVersion++;
      rscModule = await dynamicImportWithRetry(
        pathToFileURL(rscOutfile).href + "?v=" + engineVersion
      );

      await ctxB.dispose();
      ctxB = await createSsrContext();
      await syncSsrEngine();

      clearDevBuildError("config");
      logSuccess(`Reloaded configuration from ${cfgName}`);
      clientBundlerHandle?.broadcast?.({ type: "reload" });
    } catch (err) {
      console.error("❌ [Dinou Dev] Failed to hot-reload dinou.config:", err);
      reportDevBuildError("config", err);
    }
  })().finally(() => {
    if (activeConfigReloadPromise === runPromise) {
      activeConfigReloadPromise = null;
    }
  });
  activeConfigReloadPromise = runPromise;
  return runPromise;
}

function scheduleDinouConfigReload(fullPath) {
  pendingConfigChangedPath = fullPath;
  if (configDebounce) clearTimeout(configDebounce);
  configDebounce = setTimeout(() => {
    configDebounce = null;
    const changedPath = pendingConfigChangedPath;
    pendingConfigChangedPath = null;
    triggerDinouConfigReload(changedPath);
  }, 50);
}

envWatcher.on("all", (event, fullPath) => {
  if (event === "addDir" || event === "unlinkDir") return;
  if (isRootTsconfigOrJsconfig(fullPath)) {
    scheduleTsconfigReload(fullPath);
    return;
  }
  if (isWatchedDinouConfigOrSetupFile(fullPath, projectRoot)) {
    scheduleDinouConfigReload(fullPath);
    return;
  }
  if (!isWatchedDotEnvFile(fullPath, projectRoot)) return;
  pendingEnvChangedPath = fullPath;
  if (envDebounce) clearTimeout(envDebounce);
  envDebounce = setTimeout(() => {
    envDebounce = null;
    const changedPath = pendingEnvChangedPath;
    pendingEnvChangedPath = null;
    triggerEnvReload(changedPath);
  }, 50);
});

let clientManifestReady = false;

function checkClientFilesPresent() {
  if (globalThis.__DINOU_MEM_FILES__ && globalThis.__DINOU_MEM_FILES__.has("main.js")) {
    return true;
  }
  const cPath = findManifest("react-client-manifest.json", "node-dev");
  if (!globalThis.__DINOU_RAW_CLIENT_MANIFEST__ && !readJsonSafe(cPath)) return false;
  if (isWebpackBuild) {
    if (globalThis.__DINOU_RAW_ASSET_MANIFEST__) return true;
    const mPath = path.resolve(projectRoot, ".dinou/node-dev/manifest.json");
    return fs.existsSync(mPath);
  }
  const mainPath = path.resolve(projectRoot, ".dinou/public/main.js");
  return fs.existsSync(mainPath);
}

// Initial readiness check
if (checkClientFilesPresent()) {
  clientManifestReady = true;
}

let manifestSyncPromise = null;
let pendingManifestSync = false;

async function onManifestUpdated() {
  if (manifestSyncPromise) {
    pendingManifestSync = true;
    return manifestSyncPromise;
  }

  manifestSyncPromise = (async () => {
    try {
      do {
        pendingManifestSync = false;

        // If initial background build of Dual-Bundle engine is still in flight, wait for it
        if (initialEngineBuildPromise) {
          updateSpinner("Finalizing Dual-Bundle engine...");
          await initialEngineBuildPromise;
          initialEngineBuildPromise = null;
        }

        const { componentsChanged } = await updateManifestsState({ forceRescan: false });

        // If engines were already compiled and client component list hasn't changed,
        // we take the instant in-memory fast path (<1ms) with zero rebuild or V8 re-eval!
        if (rscModule && !componentsChanged) {
          clientManifestReady = true;
          break;
        }

        updateSpinner("Synchronizing Dual-Bundle engine with client build...");
        generateEntryFiles();
        await yieldToEventLoop();

        const tEngine0 = Date.now();
        await Promise.all([rebuildRscEngine(), rebuildSsrEngine()]);
        if (devTimings.engineBuild == null) {
          devTimings.engineBuild = Date.now() - tEngine0;
        }
        engineVersion = Date.now();
        const v = "?v=" + engineVersion;
        await yieldToEventLoop();

        const tImport0 = Date.now();
        rscModule = await dynamicImportWithRetry(pathToFileURL(rscOutfile).href + v);
        await yieldToEventLoop();
        ssrModule = null;
        ssrModulePromise = null;
        getSsrModule().catch(() => {});

        if (devTimings.engineImport == null) {
          devTimings.engineImport = Date.now() - tImport0;
        }
        clientManifestReady = true;
      } while (pendingManifestSync);
    } catch (err) {
      console.error("❌ [Dinou Dev] Error synchronizing with client manifest:", err);
    } finally {
      manifestSyncPromise = null;
      showIdleStatus();
    }
  })();

  return manifestSyncPromise;
}

const dotDinouDir = path.resolve(projectRoot, ".dinou");
if (!fs.existsSync(dotDinouDir)) {
  fs.mkdirSync(dotDinouDir, { recursive: true });
}

const candidateStaticDirs = [
  path.resolve(projectRoot, "public"),
  path.resolve(projectRoot, ".dinou/public"),
];

function isManifestReady() {
  return (
    clientManifestReady &&
    !manifestSyncPromise &&
    !initialEngineBuildPromise &&
    !!rscModule &&
    checkClientFilesPresent()
  );
}

async function startClientBundler(tool) {
  const normTool = (tool || "esbuild").toLowerCase();
  updateSpinner(`Starting in-process client bundler (${normTool})...`);

  if (normTool === "esbuild") {
    const { startEsbuildDev } = await import(
      pathToFileURL(path.resolve(dinouDir, "esbuild/dev.js")).href
    );
    return await startEsbuildDev({
      onRebuilt: () => onManifestUpdated(),
      onBuildStart: notifyClientBuildStart,
      onBuildEnd: notifyClientBuildEnd,
      onBuildError: (err, stage) => {
        reportDevBuildError(stage === "css" ? "css" : "client", err);
      },
      onBuildSuccess: (stage) => {
        if (stage === "css") {
          clearDevBuildError("css");
        } else {
          clearDevBuildError("client");
          clearDevBuildError("css");
        }
      },
    });
  }

  if (normTool === "rollup") {
    const { watch } = require("rollup");
    const rollupConfigMod = await import(pathToFileURL(path.resolve(dinouDir, "rollup/rollup.config.js")).href);
    const getRollupConfig = rollupConfigMod.default || rollupConfigMod;
    const hmrMod = await import(pathToFileURL(path.resolve(dinouDir, "rollup/react-refresh/rollup-plugin-esm-hmr.js")).href);
    const { getHmrEngine, closeHmrServer, notifyFileChanged } = hmrMod;
    const rcmpMod = await import(pathToFileURL(path.resolve(dinouDir, "rollup/rollup-plugins/rollup-plugin-react-client-manifest.js")).href);
    const reactClientManifestPlugin = rcmpMod.default || rcmpMod;
    reactClientManifestPlugin.setOnManifestUpdated?.(() => onManifestUpdated());

    let currentWatcher = null;
    let nextRollupBuildPromise = null;
    let nextRollupBuildResolve = null;
    let rollupBuildSafetyTimeout = null;

    function getOrCreateNextRollupBuildPromise() {
      if (!nextRollupBuildPromise) {
        nextRollupBuildPromise = new Promise((resolve) => {
          nextRollupBuildResolve = resolve;
        });
        // Safety timeout: if Rollup does not trigger or finish within 6000ms (e.g. unchanged or ignored file), resolve
        if (!activeClientBuildPromise) {
          rollupBuildSafetyTimeout = setTimeout(() => {
            if (!activeClientBuildPromise && nextRollupBuildResolve) {
              const r = nextRollupBuildResolve;
              nextRollupBuildResolve = null;
              nextRollupBuildPromise = null;
              r();
            }
          }, 6000);
        }
      }
      return nextRollupBuildPromise;
    }

    async function startRollupWatcher() {
      if (currentWatcher) {
        try { await currentWatcher.close(); } catch (e) {}
        currentWatcher = null;
      }
      if (typeof globalThis !== "undefined") {
        if (globalThis.__DINOU_MEM_FILES__) {
          globalThis.__DINOU_MEM_FILES__.clear();
        }
        delete globalThis.__DINOU_RAW_CLIENT_MANIFEST__;
        delete globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__;
        delete globalThis.__DINOU_RAW_ASSET_MANIFEST__;
      }
      const rollupConfig = await getRollupConfig();
      currentWatcher = watch(rollupConfig);

      currentWatcher.on("change", (id, change) => {
        if (process.env.DINOU_DEBUG) {
          logTimeline(`[Rollup Watcher] File changed: ${id} (${change?.event || "change"})`);
        }
      });

      return new Promise((resolve) => {
        let initialResolved = false;
        currentWatcher.on("event", async (event) => {
          if (event.code === "BUNDLE_START") {
            if (rollupBuildSafetyTimeout) {
              clearTimeout(rollupBuildSafetyTimeout);
              rollupBuildSafetyTimeout = null;
            }
            updateSpinner("Bundling client with Rollup...");
            notifyClientBuildStart();
            getOrCreateNextRollupBuildPromise();
          } else if (event.code === "BUNDLE_END") {
            if (rollupBuildSafetyTimeout) {
              clearTimeout(rollupBuildSafetyTimeout);
              rollupBuildSafetyTimeout = null;
            }
            logSuccess(`Client bundle completed in ${event.duration}ms`);
            clearDevBuildError("client");
            if (event.result?.getTimings) {
              const rawTimings = event.result.getTimings();
              const pluginTimes = [];
              for (const [key, val] of Object.entries(rawTimings)) {
                if (Array.isArray(val) && val[0] > 100) {
                  pluginTimes.push({ name: key, ms: Math.round(val[0]) });
                }
              }
              pluginTimes.sort((a, b) => b.ms - a.ms);
              globalThis.__DINOU_ROLLUP_TIMINGS__ = pluginTimes;
            }
            await onManifestUpdated();
            notifyClientBuildEnd();
            if (nextRollupBuildResolve) {
              const r = nextRollupBuildResolve;
              nextRollupBuildResolve = null;
              nextRollupBuildPromise = null;
              r();
            }
            if (!initialResolved) {
              initialResolved = true;
              resolve();
            }
          } else if (event.code === "ERROR") {
            if (rollupBuildSafetyTimeout) {
              clearTimeout(rollupBuildSafetyTimeout);
              rollupBuildSafetyTimeout = null;
            }
            console.error("❌ [Rollup Dev Error]:", event.error);
            reportDevBuildError("client", event.error);
            notifyClientBuildEnd();
            if (nextRollupBuildResolve) {
              const r = nextRollupBuildResolve;
              nextRollupBuildResolve = null;
              nextRollupBuildPromise = null;
              r();
            }
            if (!initialResolved) {
              initialResolved = true;
              resolve();
            }
          }
        });
      });
    }

    await startRollupWatcher();

    return {
      notifyFileChanged: (filePath) => {
        notifyFileChanged?.(filePath);
        return getOrCreateNextRollupBuildPromise();
      },
      broadcast: (msg) => {
        getHmrEngine()?.broadcastMessage?.(msg);
      },
      restart: async () => {
        console.log("⚡ [Rollup Dev] Recreating client bundle due to directive change...");
        await startRollupWatcher();
        await onManifestUpdated();
      },
      close: async () => {
        try {
          if (currentWatcher) await currentWatcher.close();
          closeHmrServer?.();
        } catch (e) {}
      },
    };
  }

  if (normTool === "webpack") {
    if (typeof globalThis !== "undefined") {
      if (globalThis.__DINOU_MEM_FILES__) {
        globalThis.__DINOU_MEM_FILES__.clear();
      }
      delete globalThis.__DINOU_RAW_CLIENT_MANIFEST__;
      delete globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__;
      delete globalThis.__DINOU_RAW_ASSET_MANIFEST__;
    }
    const webpack = require("webpack");
    const WebpackDevServer = require("webpack-dev-server");
    const webpackConfigMod = await import(pathToFileURL(path.resolve(dinouDir, "webpack/webpack.config.js")).href);
    const getWebpackConfig = webpackConfigMod.default || webpackConfigMod;
    const webpackConfig = await getWebpackConfig();
    const definePlugin = Array.isArray(webpackConfig.plugins)
      ? webpackConfig.plugins.find(
          (p) => p && p.constructor && p.constructor.name === "DefinePlugin"
        )
      : null;
    const compiler = webpack(webpackConfig);

    let devServer = null;
    let buildWaitPromise = null;
    let buildWaitResolve = null;
    let isWebpackCompiling = false;
    let webpackInvalidateTimer = null;
    let webpackSafetyTimer = null;
    const pendingWebpackReinvalidatePaths = new Set();
    const queuedWebpackTimerPaths = new Set();

    function invalidateWebpackCompiler(modifiedPaths = null) {
      try {
        if (modifiedPaths && modifiedPaths.size > 0) {
          for (const p of modifiedPaths) {
            compiler.inputFileSystem?.purge?.(p);
          }
          compiler.fileSystemInfo?.clearCaches?.();
          if (typeof compiler.watching?.invalidateWithChangesAndRemovals === "function") {
            compiler.watching.invalidateWithChangesAndRemovals(new Set(modifiedPaths));
            return;
          }
        }
        if (devServer?.middleware?.invalidate) {
          devServer.middleware.invalidate();
        } else if (compiler.watching?.invalidate) {
          compiler.watching.invalidate();
        }
      } catch (e) {}
    }

    function startBuildWait() {
      notifyClientBuildStart();
      if (!buildWaitPromise) {
        buildWaitPromise = new Promise((resolve) => {
          buildWaitResolve = resolve;
        });
        if (webpackSafetyTimer) clearTimeout(webpackSafetyTimer);
        webpackSafetyTimer = setTimeout(() => {
          webpackSafetyTimer = null;
          if (!isWebpackCompiling && buildWaitResolve) {
            endBuildWait();
          }
        }, 6000);
      }
      return buildWaitPromise;
    }

    function endBuildWait() {
      if (webpackSafetyTimer) {
        clearTimeout(webpackSafetyTimer);
        webpackSafetyTimer = null;
      }
      notifyClientBuildEnd();
      if (buildWaitResolve) {
        const resolve = buildWaitResolve;
        buildWaitResolve = null;
        buildWaitPromise = null;
        resolve();
      }
    }

    compiler.hooks.invalid.tap("DinouBuildStart", () => {
      if (webpackInvalidateTimer) {
        clearTimeout(webpackInvalidateTimer);
        webpackInvalidateTimer = null;
      }
      startBuildWait();
    });

    compiler.hooks.watchRun.tap("DinouBuildStart", () => {
      isWebpackCompiling = true;
      if (webpackInvalidateTimer) {
        clearTimeout(webpackInvalidateTimer);
        webpackInvalidateTimer = null;
      }
      if (webpackSafetyTimer) {
        clearTimeout(webpackSafetyTimer);
        webpackSafetyTimer = null;
      }
      startBuildWait();
    });

    return new Promise((resolve, reject) => {
      let initialResolved = false;

      compiler.hooks.done.tapPromise("DinouClientSync", async (stats) => {
        isWebpackCompiling = false;
        if (webpackInvalidateTimer) {
          clearTimeout(webpackInvalidateTimer);
          webpackInvalidateTimer = null;
        }
        if (pendingWebpackReinvalidatePaths.size > 0) {
          const toReplay = new Set(pendingWebpackReinvalidatePaths);
          pendingWebpackReinvalidatePaths.clear();
          invalidateWebpackCompiler(toReplay);
          return;
        }
        globalThis.__DINOU_WEBPACK_MODIFIED_FILES__?.clear();
        if (stats?.hasErrors?.()) {
          const statsJson = stats.toJson({ all: false, errors: true });
          const wpErrors =
            Array.isArray(statsJson?.errors) && statsJson.errors.length > 0
              ? statsJson.errors
              : [new Error("Webpack compilation failed")];
          reportDevBuildError("client", wpErrors);
        } else {
          clearDevBuildError("client");
        }
        try {
          await onManifestUpdated();
        } finally {
          endBuildWait();
        }
        if (!initialResolved) {
          initialResolved = true;
          resolve({
            notifyFileChanged: (filePath) => {
              let absModified = null;
              if (filePath) {
                absModified = path.resolve(filePath);
                try {
                  compiler.inputFileSystem?.purge?.(absModified);
                  compiler.fileSystemInfo?.clearCaches?.();
                } catch (e) {}
                if (!globalThis.__DINOU_WEBPACK_MODIFIED_FILES__) {
                  globalThis.__DINOU_WEBPACK_MODIFIED_FILES__ = new Set();
                }
                globalThis.__DINOU_WEBPACK_MODIFIED_FILES__.add(
                  absModified.replace(/\\/g, "/").toLowerCase()
                );
                if (isWebpackCompiling) {
                  pendingWebpackReinvalidatePaths.add(absModified);
                } else {
                  queuedWebpackTimerPaths.add(absModified);
                }
              }
              const p = startBuildWait();
              if (!isWebpackCompiling && !webpackInvalidateTimer) {
                webpackInvalidateTimer = setTimeout(() => {
                  webpackInvalidateTimer = null;
                  if (!isWebpackCompiling && buildWaitPromise) {
                    const mods =
                      queuedWebpackTimerPaths.size > 0
                        ? new Set(queuedWebpackTimerPaths)
                        : null;
                    queuedWebpackTimerPaths.clear();
                    invalidateWebpackCompiler(mods);
                  }
                }, 50);
              }
              return p;
            },
            broadcast: (msg) => {
              const clients = devServer?.webSocketServer?.clients || devServer?.sockets;
              if (devServer?.sendMessage && clients) {
                devServer.sendMessage(clients, "dinou-hmr", msg || { type: "reload" });
                if (process.env.DINOU_STANDALONE_SERVER === "true" && (!msg || msg.type === "reload")) {
                  devServer.sendMessage(clients, "static-changed");
                }
              }
            },
            restart: async () => {
              console.log("⚡ [Webpack Dev] Waiting for client bundle compilation due to directive change...");
              for (let i = 0; i < 10 && !buildWaitPromise && !activeClientBuildPromise; i++) {
                await new Promise((r) => setTimeout(r, 25));
              }
              if (buildWaitPromise) {
                await buildWaitPromise;
              } else if (activeClientBuildPromise) {
                await activeClientBuildPromise;
              }
              await onManifestUpdated();
            },
            refreshPublicEnv: async () => {
              if (definePlugin) {
                definePlugin.definitions = getWebpackPublicEnvDefines({
                  mode: "development",
                  extra: {
                    DINOU_HMR_PORT: String(
                      process.env.HMR_PORT || Number(process.env.PORT || 3000) + 1
                    ),
                  },
                });
              }
              if (!globalThis.__DINOU_WEBPACK_MODIFIED_FILES__) {
                globalThis.__DINOU_WEBPACK_MODIFIED_FILES__ = new Set();
              }
              for (const cf of knownClientFiles) {
                globalThis.__DINOU_WEBPACK_MODIFIED_FILES__.add(
                  path.resolve(cf).replace(/\\/g, "/").toLowerCase()
                );
              }
              const waitP = startBuildWait();
              try {
                if (devServer?.middleware?.invalidate) {
                  devServer.middleware.invalidate();
                } else if (compiler.watching?.invalidate) {
                  compiler.watching.invalidate();
                }
              } catch (e) {}
              await waitP;
              await onManifestUpdated();
            },
            refreshAliases: async () => {
              clearTsconfigAliasCache(projectRoot);
              try {
                compiler.inputFileSystem?.purge?.();
              } catch (e) {}
              if (!globalThis.__DINOU_WEBPACK_MODIFIED_FILES__) {
                globalThis.__DINOU_WEBPACK_MODIFIED_FILES__ = new Set();
              }
              for (const cf of knownClientFiles) {
                globalThis.__DINOU_WEBPACK_MODIFIED_FILES__.add(
                  path.resolve(cf).replace(/\\/g, "/").toLowerCase()
                );
              }
              const waitP = startBuildWait();
              try {
                if (devServer?.middleware?.invalidate) {
                  devServer.middleware.invalidate();
                } else if (compiler.watching?.invalidate) {
                  compiler.watching.invalidate();
                }
              } catch (e) {}
              await waitP;
              await onManifestUpdated();
            },
            close: async () => {
              if (devServer) {
                try {
                  await devServer.stop();
                } catch (e) {}
              }
            },
          });
        }
      });

      devServer = new WebpackDevServer(webpackConfig.devServer, compiler);
      devServer
        .start()
        .then(() => {
          try {
            const wsImpl = devServer?.webSocketServer?.implementation;
            if (wsImpl && typeof wsImpl.on === "function") {
              wsImpl.on("connection", (wsClient) => {
                if (isDevOverlayDisabled()) {
                  try {
                    devServer.sendMessage([wsClient], "dinou-hmr", {
                      type: "overlay-disabled",
                    });
                  } catch (e) {}
                  return;
                }
                const activeErrors =
                  Array.isArray(globalThis.__DINOU_DEV_BUILD_ERRORS__) &&
                  globalThis.__DINOU_DEV_BUILD_ERRORS__.length > 0
                    ? globalThis.__DINOU_DEV_BUILD_ERRORS__
                    : globalThis.__DINOU_DEV_BUILD_ERROR__
                      ? [globalThis.__DINOU_DEV_BUILD_ERROR__]
                      : null;
                if (activeErrors) {
                  try {
                    devServer.sendMessage([wsClient], "dinou-hmr", {
                      type: "build-error",
                      error: activeErrors[0],
                      errors: activeErrors,
                    });
                  } catch (e) {}
                }
              });
            }
          } catch (e) {}
        })
        .catch((err) => {
          console.error("❌ [Webpack Dev Server Error]:", err);
          if (!initialResolved) {
            initialResolved = true;
            reject(err);
          }
        });
    });
  }

  throw new Error(`Unsupported DINOU_BUILD_TOOL: ${tool}`);
}

// Node.js Middlewares registered by plugins via configureServer
const nodeMiddlewares = [];
let baselineServerListeners = null;

async function applyServerPlugins(serverInstance) {
  try {
    if (!baselineServerListeners) {
      baselineServerListeners = new Map();
      for (const evt of serverInstance.eventNames()) {
        baselineServerListeners.set(evt, new Set(serverInstance.listeners(evt)));
      }
    } else {
      for (const evt of serverInstance.eventNames()) {
        const baseSet = baselineServerListeners.get(evt);
        for (const fn of serverInstance.listeners(evt)) {
          if (!baseSet || !baseSet.has(fn)) {
            serverInstance.removeListener(evt, fn);
          }
        }
      }
    }
    nodeMiddlewares.length = 0;
    const config = await getDinouConfig(projectRoot);
    if (config.plugins && Array.isArray(config.plugins)) {
      await applyConfigureServerPlugins({
        plugins: config.plugins,
        server: serverInstance,
        isDev: true,
        middlewares: nodeMiddlewares,
      });
    }
  } catch (err) {
    console.error("❌ [Dinou Dev] Error applying plugin configureServer hooks:", err);
  }
}

// HTTP Server
const server = http.createServer(async (req, res) => {
  try {
    if (res.writableEnded || res.headersSent || res.destroyed) {
      return;
    }

    if (configDebounce) {
      clearTimeout(configDebounce);
      configDebounce = null;
      const changedCfgPath = pendingConfigChangedPath;
      pendingConfigChangedPath = null;
      await triggerDinouConfigReload(changedCfgPath);
    }
    if (activeConfigReloadPromise) {
      await activeConfigReloadPromise;
    }

    if (nodeMiddlewares.length > 0) {
      const shouldContinue = await runNodeMiddlewares(nodeMiddlewares, req, res);
      if (!shouldContinue || res.writableEnded || res.headersSent) {
        return;
      }
    }
    if (clientBundlerPromise) {
      await clientBundlerPromise;
    }
    if (initialEngineBuildPromise) {
      await initialEngineBuildPromise;
    }
    if (activeClientBuildPromise) {
      await activeClientBuildPromise;
    }
    // If source changes are pending debounce, process them immediately
    if (srcDebounce) {
      clearTimeout(srcDebounce);
      srcDebounce = null;
      const batch = new Map(pendingSrcChanges);
      pendingSrcChanges.clear();
      await triggerRebuildBatch(batch);
    }
    if (envDebounce) {
      clearTimeout(envDebounce);
      envDebounce = null;
      const changedPath = pendingEnvChangedPath;
      pendingEnvChangedPath = null;
      await triggerEnvReload(changedPath);
    }
    if (activeEnvReloadPromise) {
      await activeEnvReloadPromise;
    }
    if (activeRebuildPromise) {
      await activeRebuildPromise;
    }
    if (activeClientBuildPromise) {
      await activeClientBuildPromise;
    }
    if (manifestSyncPromise) {
      await manifestSyncPromise;
    }

    const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
    const protocol = req.headers["x-forwarded-proto"] || "http";
    const fullUrl = new URL(req.url, `${protocol}://${host}`);
    const pathname = fullUrl.pathname;

    // 1. Playwright readiness check
    if (pathname === "/__DINOU_STATUS_PLAYWRIGHT__") {
      if (!clientManifestReady && checkClientFilesPresent()) {
        await onManifestUpdated();
      }
      const ready = isManifestReady();
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        status: "ok",
        isReady: ready,
        mode: "development",
      }));
      return;
    }

    // 2. Static files delivery from memory, public/, or .dinou/public
    const cleanPath =
      req.method === "GET" || req.method === "HEAD"
        ? normalizePublicRequestPath(pathname)
        : null;
    if (cleanPath) {
      const rawMapped = (parsedAssetManifest && parsedAssetManifest[cleanPath]) || cleanPath;
      const mappedPath =
        rawMapped === cleanPath
          ? cleanPath
          : normalizePublicRequestPath("/" + String(rawMapped).replace(/^\/+/, "")) || cleanPath;

      // 2.a In-memory fast path for client bundles and assets generated in dev
      if (globalThis.__DINOU_MEM_FILES__) {
        let memBuf =
          globalThis.__DINOU_MEM_FILES__.get(cleanPath) ||
          globalThis.__DINOU_MEM_FILES__.get(mappedPath) ||
          globalThis.__DINOU_MEM_FILES__.get("/" + cleanPath);

        // Active Route Bundling: On-demand compilation of requested client bundle
        if (!memBuf && cleanPath.endsWith(".js") && clientBundlerHandle?.ensureActiveRoute) {
          const base = path.basename(cleanPath, ".js");
          const activated = await clientBundlerHandle.ensureActiveRoute(base);
          if (activated) {
            memBuf =
              globalThis.__DINOU_MEM_FILES__.get(cleanPath) ||
              globalThis.__DINOU_MEM_FILES__.get(mappedPath) ||
              globalThis.__DINOU_MEM_FILES__.get("/" + cleanPath);
          }
        }

        if (memBuf) {
          const contentType = getStaticContentType(cleanPath);
          const rangeHeader =
            req.method === "GET" ? req.headers["range"] : undefined;
          const range = rangeHeader
            ? parseHttpByteRange(String(rangeHeader), memBuf.length)
            : null;
          if (range && range.unsatisfiable) {
            res.statusCode = 416;
            res.setHeader("content-range", range.contentRange);
            res.setHeader("accept-ranges", "bytes");
            res.end();
            return;
          }
          if (range) {
            const slice = memBuf.subarray(range.start, range.end + 1);
            res.statusCode = 206;
            res.setHeader("content-type", contentType);
            res.setHeader("content-length", String(slice.length));
            res.setHeader("content-range", range.contentRange);
            res.setHeader("accept-ranges", "bytes");
            res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
            res.end(slice);
            return;
          }
          res.statusCode = 200;
          res.setHeader("content-type", contentType);
          res.setHeader("content-length", String(memBuf.length));
          res.setHeader("accept-ranges", "bytes");
          res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
          res.end(req.method === "HEAD" ? undefined : memBuf);
          return;
        }
      }

      let foundFilePath = null;
      for (const baseDir of candidateStaticDirs) {
        for (const targetName of [mappedPath, cleanPath]) {
          const filePath = resolveConfinedStaticFile(baseDir, targetName);
          if (filePath && fs.existsSync(filePath)) {
            try {
              if (fs.statSync(filePath).isFile()) {
                foundFilePath = filePath;
                break;
              }
            } catch (e) {}
          }
        }
        if (foundFilePath) break;
      }

      // If it's a client bundle file that is currently being written or created by the bundler
      const isClientBundleFile =
        cleanPath.endsWith(".js") ||
        cleanPath.endsWith(".mjs") ||
        cleanPath.endsWith(".css") ||
        cleanPath.endsWith(".map") ||
        cleanPath.startsWith("assets/");
      if (!foundFilePath && isClientBundleFile) {
        for (let attempt = 0; attempt < 20; attempt++) {
          await new Promise((r) => setTimeout(r, 25));
          for (const baseDir of candidateStaticDirs) {
            for (const targetName of [mappedPath, cleanPath]) {
              const filePath = resolveConfinedStaticFile(baseDir, targetName);
              if (filePath && fs.existsSync(filePath)) {
                try {
                  if (fs.statSync(filePath).isFile()) {
                    foundFilePath = filePath;
                    break;
                  }
                } catch (e) {}
              }
            }
            if (foundFilePath) break;
          }
          if (foundFilePath) break;
        }

        if (!foundFilePath) {
          res.statusCode = 404;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end("Not Found");
          return;
        }
      }

      if (foundFilePath) {
        try {
          const fileExt = path.extname(foundFilePath).toLowerCase();
          const contentType = getStaticContentType(foundFilePath);
          const isCodeAsset = fileExt === ".js" || fileExt === ".mjs" || fileExt === ".css";

          if (!isCodeAsset) {
            const stat = fs.statSync(foundFilePath);
            const rangeHeader =
              req.method === "GET" ? req.headers["range"] : undefined;
            const range = rangeHeader
              ? parseHttpByteRange(String(rangeHeader), stat.size)
              : null;

            if (range && range.unsatisfiable) {
              res.statusCode = 416;
              res.setHeader("content-range", range.contentRange);
              res.setHeader("accept-ranges", "bytes");
              res.end();
              return;
            }

            if (range) {
              res.statusCode = 206;
              res.setHeader("content-type", contentType);
              res.setHeader("content-length", String(range.length));
              res.setHeader("content-range", range.contentRange);
              res.setHeader("accept-ranges", "bytes");
              res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
              const stream = fs.createReadStream(foundFilePath, {
                start: range.start,
                end: range.end,
              });
              stream.on("error", () => {
                if (!res.writableEnded) res.end();
              });
              stream.pipe(res);
              return;
            }

            res.statusCode = 200;
            res.setHeader("content-type", contentType);
            res.setHeader("content-length", String(stat.size));
            res.setHeader("accept-ranges", "bytes");
            res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
            if (req.method === "HEAD") {
              res.end();
              return;
            }
            const stream = fs.createReadStream(foundFilePath);
            stream.on("error", () => {
              if (!res.writableEnded) res.end();
            });
            stream.pipe(res);
            return;
          }

          // Safely read JS/CSS buffer into memory, retrying briefly if the bundler currently has it truncated or locked
          let buf = null;
          for (let attempt = 0; attempt < 10; attempt++) {
            try {
              buf = fs.readFileSync(foundFilePath);
              if (buf.length > 0) {
                break;
              }
            } catch (readErr) {
              // File might be momentarily locked on Windows during write
            }
            await new Promise((r) => setTimeout(r, 25));
          }

          if (buf !== null) {
            res.statusCode = 200;
            res.setHeader("content-type", contentType);
            res.setHeader("content-length", String(buf.length));
            res.setHeader("accept-ranges", "bytes");
            res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
            res.end(req.method === "HEAD" ? undefined : buf);
            return;
          }
        } catch (e) {}
      }
    }

    // 3. Dynamic RSC + Native SSR Streaming
    if (envDebounce) {
      clearTimeout(envDebounce);
      envDebounce = null;
      const changedPath = pendingEnvChangedPath;
      pendingEnvChangedPath = null;
      await triggerEnvReload(changedPath);
    }
    if (activeEnvReloadPromise) {
      await activeEnvReloadPromise;
    }
    if (activeRebuildPromise) {
      await activeRebuildPromise;
    }
    if (manifestSyncPromise) {
      await manifestSyncPromise;
    }
    if (activeSsrSyncPromise) {
      await activeSsrSyncPromise;
    }

    // Active Route Bundling: Proactively activate requested route in dev
    const routePath = pathname.replace(/^\/____rsc_(?:payload|page|layout|payload_static|payload_old|page_static|layout_static)____/, "");
    if (clientBundlerHandle?.ensureActiveRoute && routePath && routePath !== "/") {
      try {
        await clientBundlerHandle.ensureActiveRoute(routePath);
      } catch (e) {}
    }

    if (
      (!rscModule || !fs.existsSync(rscOutfile) || (!ssrModule && !fs.existsSync(ssrOutfile))) &&
      globalThis.__DINOU_DEV_BUILD_ERROR__ &&
      !pathname.startsWith("/____rsc_")
    ) {
      const hmrPort = process.env.HMR_PORT || Number(PORT) + 1;
      res.statusCode = 500;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
      res.end(
        renderStartupBuildErrorHtml(
          globalThis.__DINOU_DEV_BUILD_ERRORS__?.length > 0
            ? globalThis.__DINOU_DEV_BUILD_ERRORS__
            : globalThis.__DINOU_DEV_BUILD_ERROR__,
          {
            hmrPort,
            isWebpack: isWebpackBuild,
          },
        ),
      );
      return;
    }

    const webReq = nodeToWebRequest(req, res);
    const ssr = await getSsrModule();
    const webRes = await rscModule.handleRequest(webReq, {
      runtime: "node-bundle",
      renderHtmlStream: ssr.renderHtml,
    });

    if (webRes.status === 404) {
      console.log(`[DEV 404] ${req.method} ${pathname}`);
    }

    if (!res.writableEnded && !res.headersSent && !res.destroyed) {
      await sendWebResponseToNode(webRes, res);
    } else if (webRes?.body && typeof webRes.body.cancel === "function") {
      try {
        const cancelRes = webRes.body.cancel();
        if (cancelRes && typeof cancelRes.catch === "function") {
          cancelRes.catch(() => {});
        }
      } catch (_) {}
    }
  } catch (err) {
    console.error("[Dinou Dev Server] Request error:", err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "text/html; charset=utf-8");
      const errMsg = (err?.message || String(err)).replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const errStack = (err?.stack || "").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      res.end(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dinou Dev Error</title></head><body style="margin:0;background:#fff1f2;padding:20px;"><div style="font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:32px;max-width:960px;margin:40px auto;background-color:#fff1f2;border:1px solid #fecdd3;border-radius:12px;color:#9f1239;box-shadow:0 10px 25px -5px rgba(0,0,0,0.1);"><div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;"><span style="background:#e11d48;color:white;padding:2px 8px;border-radius:9999px;font-size:12px;font-weight:bold;">Dinou Dev Error</span><h2 style="margin:0;font-size:1.25rem;font-weight:700;color:#881337;">${errMsg}</h2></div><p style="margin:0 0 16px 0;font-size:0.875rem;color:#9f1239;line-height:1.5;">An unhandled error occurred in the dev server request handler.</p>${errStack ? `<pre style="background:#0f172a;color:#f8fafc;padding:16px;border-radius:8px;overflow-x:auto;font-size:0.8125rem;line-height:1.6;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">${errStack}</pre>` : ""}</div></body></html>`);
    } else if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`\n❌ FATAL ERROR: Port ${PORT} is already in use!`);
  } else {
    console.error("❌ [Dinou Dev Server Error]:", err);
  }
  process.exit(1);
});

await applyServerPlugins(server);

server.listen(PORT, async () => {
  const buildTool = isWebpackBuild ? "webpack" : (process.env.DINOU_BUILD_TOOL || "esbuild");

  if (process.env.DINOU_STANDALONE_SERVER !== "true") {
    try {
      syncGeneratedLayoutsModule(projectRoot, fs);
    } catch (e) {}
    updateSpinner(`Bundling client with ${buildTool}...`);
    try {
      const tClient0 = Date.now();
      clientBundlerPromise = startClientBundler(buildTool);
      clientBundlerHandle = await clientBundlerPromise;
      devTimings.clientBundlerTotal = Date.now() - tClient0;
      if (clientBundlerHandle?.timings) {
        devTimings.clientEntriesBabel = clientBundlerHandle.timings.clientEntriesBabel;
        devTimings.clientBuild = clientBundlerHandle.timings.clientBuild;
        devTimings.postCss = clientBundlerHandle.timings.postCss;
        devTimings.postCssCount = clientBundlerHandle.timings.postCssCount;
        devTimings.swc = clientBundlerHandle.timings.swc;
        devTimings.swcCount = clientBundlerHandle.timings.swcCount;
        devTimings.sf = clientBundlerHandle.timings.sf;
        devTimings.sfCount = clientBundlerHandle.timings.sfCount;
        devTimings.rcm = clientBundlerHandle.timings.rcm;
        devTimings.stable = clientBundlerHandle.timings.stable;
        devTimings.writeDisk = clientBundlerHandle.timings.writeDisk;
      }
      if (manifestSyncPromise) {
        await manifestSyncPromise;
      }
      if (initialEngineBuildPromise) {
        await initialEngineBuildPromise;
      }
      printReadyBanner({
        port: PORT,
        tool: isWebpackBuild ? "Webpack" : buildTool,
        durationMs: Date.now() - devStartTime,
        timings: devTimings,
      });
      getSsrModule().catch(() => {});
    } catch (err) {
      stopSpinner();
      console.error("❌ [Dinou Dev] Failed to start client bundler:", err);
    } finally {
      clientBundlerPromise = null;
    }
  } else {
    printReadyBanner({
      port: PORT,
      tool: isWebpackBuild ? "Webpack" : (process.env.DINOU_BUILD_TOOL || "esbuild"),
      durationMs: Date.now() - devStartTime,
      timings: devTimings,
    });
    getSsrModule().catch(() => {});
  }
});

// Clean exit on termination
let isCleaningUp = false;
async function cleanup() {
  if (isCleaningUp) return;
  isCleaningUp = true;
  stopSpinner();
  try {
    srcWatcher.close();
    envWatcher.close();
    tsconfigExtendsWatcher.close();
    if (clientBundlerHandle?.close) {
      await clientBundlerHandle.close();
    }
    server.close();
    await ctxA.dispose();
    await ctxB.dispose();
  } catch (e) {}
  process.exit(0);
}
process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);
