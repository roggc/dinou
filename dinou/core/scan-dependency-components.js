// dinou/core/scan-dependency-components.js
// Scans dependencies for React "use client" directives without recursively walking massive trees.

import fs from "node:fs";
import path from "node:path";

function isSupportedClientModule(filePath, content) {
  const norm = filePath.replace(/\\/g, "/");
  if (!norm.includes("node_modules")) return true;
  if (content === undefined && fs.existsSync(filePath)) {
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch (e) {
      return false;
    }
  }
  if (typeof content !== "string") return false;
  if (content.includes("System.register(") || content.includes("System.registerDynamic(")) return false;
  if (content.includes("define.amd") && !content.includes("export ") && !content.includes("module.exports")) return false;
  return true;
}

const CLIENT_MODULE_EXT_RE = /\.[cm]?[jt]sx?$/;
const DTS_EXT_RE = /\.d\.[cm]?ts$/;
const LOCKFILE_CANDIDATES = [
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];
const MAX_WILDCARD_DEPTH = 3;
const MAX_WILDCARD_FILES_PER_PATTERN = 500;

function isClientCandidateFileName(fileName) {
  return CLIENT_MODULE_EXT_RE.test(fileName) && !DTS_EXT_RE.test(fileName);
}

function addWildcardExportCandidates(depDir, expPattern, candidateFiles) {
  const starIdx = expPattern.indexOf("*");
  if (starIdx === -1) return;
  const prefix = expPattern.slice(0, starIdx);
  const suffix = expPattern.slice(starIdx + 1);
  // Skip wildcards with a second wildcard or non-JS/TS extension (e.g. *.css, *.json, *.d.ts)
  if (suffix.includes("*")) return;
  if (suffix.includes(".") && !isClientCandidateFileName(`x${suffix}`)) return;

  const endsWithSlash = prefix.endsWith("/") || prefix.endsWith("\\");
  const scanDir = path.resolve(depDir, endsWithSlash ? prefix : path.dirname(prefix));
  const filePrefix = endsWithSlash ? "" : path.basename(prefix);

  // Confine wildcard traversal strictly within depDir
  const resolvedDepDir = path.resolve(depDir);
  if (
    scanDir !== resolvedDepDir &&
    !scanDir.startsWith(resolvedDepDir + path.sep)
  ) {
    return;
  }

  let stat;
  try {
    stat = fs.statSync(scanDir);
  } catch (e) {
    return;
  }
  if (!stat.isDirectory()) return;

  let added = 0;
  function walk(dir, depth) {
    if (depth > MAX_WILDCARD_DEPTH || added >= MAX_WILDCARD_FILES_PER_PATTERN) {
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const entry of entries) {
      if (added >= MAX_WILDCARD_FILES_PER_PATTERN) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name === "node_modules" ||
          entry.name === ".git" ||
          entry.name === "__tests__"
        ) {
          continue;
        }
        walk(full, depth + 1);
      } else if (entry.isFile() && isClientCandidateFileName(entry.name)) {
        if (suffix && !entry.name.endsWith(suffix)) continue;
        if (filePrefix) {
          const rel = path.relative(scanDir, full).replace(/\\/g, "/");
          if (!rel.startsWith(filePrefix)) continue;
        }
        candidateFiles.add(full);
        added++;
      }
    }
  }
  walk(scanDir, 0);
}

function computeDepsCacheSignature(projectRoot) {
  const parts = ["v3"];
  for (const name of LOCKFILE_CANDIDATES) {
    const filePath = path.resolve(projectRoot, name);
    try {
      const st = fs.statSync(filePath);
      if (st.isFile()) {
        parts.push(`${name}:${st.size}-${Math.round(st.mtimeMs)}`);
      }
    } catch (e) {}
  }
  return parts.length > 1 ? parts.join("|") : null;
}

function isDinouInternalModulePath(filePath) {
  const norm = String(filePath || "").replace(/\\/g, "/");
  return /(?:^|\/)node_modules\/dinou(?:\/|$)/.test(norm);
}

function scanDependencyForClientComponents(depDir, clientFiles, useClientRegex) {
  const pkgJsonPath = path.join(depDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) return;
  let depPkg;
  try {
    depPkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  } catch (e) {
    return;
  }

  const depName = depPkg.name || "";
  const hasReact =
    depPkg.dependencies?.react ||
    depPkg.peerDependencies?.react ||
    depPkg.devDependencies?.react ||
    (Array.isArray(depPkg.keywords) && depPkg.keywords.includes("react")) ||
    depName.toLowerCase().includes("react");
  if (!hasReact) return;

  const candidateFiles = new Set();
  if (typeof depPkg.main === "string") candidateFiles.add(path.resolve(depDir, depPkg.main));
  if (typeof depPkg.module === "string") candidateFiles.add(path.resolve(depDir, depPkg.module));
  if (depPkg.exports) {
    function addExport(exp) {
      if (typeof exp === "string") {
        if (exp.includes("*")) {
          addWildcardExportCandidates(depDir, exp, candidateFiles);
        } else if (isClientCandidateFileName(exp)) {
          candidateFiles.add(path.resolve(depDir, exp));
        }
      } else if (typeof exp === "object" && exp !== null) {
        for (const v of Object.values(exp)) addExport(v);
      }
    }
    addExport(depPkg.exports);
  }

  try {
    const rootEntries = fs.readdirSync(depDir, { withFileTypes: true });
    for (const entry of rootEntries) {
      if (!entry.isDirectory() && isClientCandidateFileName(entry.name)) {
        candidateFiles.add(path.join(depDir, entry.name));
      }
    }
  } catch (e) {}

  for (const filePath of candidateFiles) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const content = fs.readFileSync(filePath, "utf8");
      if (useClientRegex.test(content.trim()) && isSupportedClientModule(filePath, content)) {
        clientFiles.add(path.resolve(filePath));
      }
    } catch (e) {}
  }
}

function scanProjectDependenciesForClientComponents(projectRoot, clientFiles, useClientRegex) {
  try {
    const pkgPath = path.resolve(projectRoot, "package.json");
    if (!fs.existsSync(pkgPath)) return;

    // Cache check based on package.json + any present lockfile (npm, pnpm, yarn, bun)
    const cacheDir = path.resolve(projectRoot, ".dinou");
    const cacheFile = path.join(cacheDir, "deps-client-cache.json");
    const signature = computeDepsCacheSignature(projectRoot);

    if (signature && fs.existsSync(cacheFile)) {
      try {
        const cache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
        if (cache.signature === signature && Array.isArray(cache.clientFiles)) {
          let allExist = true;
          for (const f of cache.clientFiles) {
            if (!fs.existsSync(f)) {
              allExist = false;
              break;
            }
          }
          if (allExist) {
            for (const f of cache.clientFiles) {
              if (!isDinouInternalModulePath(f)) {
                clientFiles.add(path.resolve(f));
              }
            }
            return;
          }
        }
      } catch (e) {}
    }

    const discoveredSet = new Set();
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const deps = Object.keys(pkg.dependencies || {});
    for (const dep of deps) {
      if (dep === "react" || dep === "react-dom" || dep === "dinou") continue;
      const depDir = path.resolve(projectRoot, "node_modules", dep);
      if (fs.existsSync(depDir)) {
        scanDependencyForClientComponents(depDir, discoveredSet, useClientRegex);
      }
    }

    const discovered = [];
    for (const f of discoveredSet) {
      if (isDinouInternalModulePath(f)) continue;
      const resolved = path.resolve(f);
      clientFiles.add(resolved);
      const norm = resolved.replace(/\\/g, "/");
      if (norm.includes("/node_modules/")) {
        discovered.push(resolved);
      }
    }

    // Save ONLY newly discovered third-party dependency files (never caller's pre-populated entries)
    if (signature) {
      try {
        if (!fs.existsSync(cacheDir)) {
          fs.mkdirSync(cacheDir, { recursive: true });
        }
        fs.writeFileSync(cacheFile, JSON.stringify({ signature, clientFiles: discovered }), "utf8");
      } catch (e) {}
    }
  } catch (e) {}
}

async function scanProjectDependenciesForClientComponentsAsync(projectRoot, clientFiles, useClientRegex) {
  try {
    const pkgPath = path.resolve(projectRoot, "package.json");
    if (!fs.existsSync(pkgPath)) return;

    // Cache check based on package.json + any present lockfile (npm, pnpm, yarn, bun)
    const cacheDir = path.resolve(projectRoot, ".dinou");
    const cacheFile = path.join(cacheDir, "deps-client-cache.json");
    const signature = computeDepsCacheSignature(projectRoot);

    if (signature && fs.existsSync(cacheFile)) {
      try {
        const cache = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
        if (cache.signature === signature && Array.isArray(cache.clientFiles)) {
          let allExist = true;
          for (const f of cache.clientFiles) {
            if (!fs.existsSync(f)) {
              allExist = false;
              break;
            }
          }
          if (allExist) {
            for (const f of cache.clientFiles) {
              if (!isDinouInternalModulePath(f)) {
                clientFiles.add(path.resolve(f));
              }
            }
            return;
          }
        }
      } catch (e) {}
    }

    const discoveredSet = new Set();
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const deps = Object.keys(pkg.dependencies || {});
    for (const dep of deps) {
      if (dep === "react" || dep === "react-dom" || dep === "dinou") continue;
      const depDir = path.resolve(projectRoot, "node_modules", dep);
      if (fs.existsSync(depDir)) {
        scanDependencyForClientComponents(depDir, discoveredSet, useClientRegex);
        await new Promise((resolve) => setImmediate(resolve));
      }
    }

    const discovered = [];
    for (const f of discoveredSet) {
      if (isDinouInternalModulePath(f)) continue;
      const resolved = path.resolve(f);
      clientFiles.add(resolved);
      const norm = resolved.replace(/\\/g, "/");
      if (norm.includes("/node_modules/")) {
        discovered.push(resolved);
      }
    }

    // Save ONLY newly discovered third-party dependency files (never caller's pre-populated entries)
    if (signature) {
      try {
        if (!fs.existsSync(cacheDir)) {
          fs.mkdirSync(cacheDir, { recursive: true });
        }
        fs.writeFileSync(cacheFile, JSON.stringify({ signature, clientFiles: discovered }), "utf8");
      } catch (e) {}
    }
  } catch (e) {}
}

export {
  isSupportedClientModule,
  scanDependencyForClientComponents,
  scanProjectDependenciesForClientComponents,
  scanProjectDependenciesForClientComponentsAsync,
};
export default {
  isSupportedClientModule,
  scanDependencyForClientComponents,
  scanProjectDependenciesForClientComponents,
  scanProjectDependenciesForClientComponentsAsync,
};
