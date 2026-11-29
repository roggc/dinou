import fs from "node:fs";
import path from "node:path";

function isDevMode() {
  return (
    process.env.DINOU_DEV === "true" ||
    (typeof globalThis !== "undefined" && Boolean(globalThis.__DINOU_DEV__)) ||
    process.env.NODE_ENV !== "production"
  );
}
const localVfs = {};
let localVfsSrcRoot = null;
let cachedCwd = null;
let cachedCwdSrcNorm = null;

export function getVfs() {
  if (typeof globalThis !== "undefined" && globalThis.__DINOU_VFS__) {
    return globalThis.__DINOU_VFS__;
  }
  return localVfs;
}

function normalizeKey(p) {
  if (!p) return "";
  let s = String(p).replace(/\\/g, "/");
  if (s.length > 2 && s[1] === ":") s = s.slice(2);
  return s;
}

function getRuntimeSrcRootNorm() {
  const cwd =
    typeof process !== "undefined" && typeof process.cwd === "function"
      ? process.cwd()
      : null;
  if (!cwd) return null;
  if (cwd !== cachedCwd) {
    cachedCwd = cwd;
    cachedCwdSrcNorm = normalizeKey(path.resolve(cwd, "src")).replace(/\/+$/, "");
  }
  return cachedCwdSrcNorm;
}

function isPathCoveredByRoot(normPath, rootNorm) {
  if (!normPath || !rootNorm) return false;
  return normPath === rootNorm || normPath.startsWith(rootNorm + "/");
}

function isAuthoritativeVfsPath(vfs, filePath) {
  if (!vfs || !filePath || isDevMode()) return false;
  const isGlobalVfs =
    typeof globalThis !== "undefined" &&
    globalThis.__DINOU_VFS__ &&
    vfs === globalThis.__DINOU_VFS__;
  if (isGlobalVfs) {
    if (!vfs["src"] && !vfs["/src"]) return false;
  } else if (!localVfsSrcRoot) {
    return false;
  }

  const norm = normalizeKey(filePath).replace(/\/+$/, "");
  if (!norm) return false;

  if (
    norm === "src" ||
    norm.startsWith("src/") ||
    norm === "/src" ||
    norm.startsWith("/src/")
  ) {
    if (isGlobalVfs) return true;
    const runtimeSrc = getRuntimeSrcRootNorm();
    return !runtimeSrc || runtimeSrc === localVfsSrcRoot;
  }

  if (isGlobalVfs) {
    const runtimeSrc = getRuntimeSrcRootNorm();
    if (isPathCoveredByRoot(norm, runtimeSrc)) {
      return true;
    }
    if (!norm.includes("/.dinou/")) {
      const srcIdx = norm.lastIndexOf("/src");
      if (
        srcIdx !== -1 &&
        (srcIdx + 4 === norm.length || norm[srcIdx + 4] === "/")
      ) {
        const candidateRoot = norm.slice(0, srcIdx + 4);
        if (vfs[candidateRoot]) return true;
      }
    }
    return false;
  }

  return isPathCoveredByRoot(norm, localVfsSrcRoot);
}

function sortByName(entries) {
  return [...entries].sort((a, b) => {
    const na = typeof a === "string" ? a : a.name;
    const nb = typeof b === "string" ? b : b.name;
    return na < nb ? -1 : na > nb ? 1 : 0;
  });
}

export function buildVfs(dir, baseDir = dir) {
  const vfs = getVfs();
  if (!fs.existsSync(dir)) return;
  const entries = sortByName(fs.readdirSync(dir, { withFileTypes: true }));
  const children = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const isDirectory = entry.isDirectory();
    if (isDirectory && entry.name.startsWith("_")) continue;
    children.push({
      name: entry.name,
      isDirectory
    });
    const slashPath = fullPath.replace(/\\/g, "/");
    const relFromSrc = path.relative(baseDir, fullPath).replace(/\\/g, "/");
    if (isDirectory) {
      buildVfs(fullPath, baseDir);
    } else {
      vfs[normalizeKey(fullPath)] = { type: "file" };
      vfs[slashPath] = { type: "file" };
      vfs["src/" + relFromSrc] = { type: "file" };
      vfs["/src/" + relFromSrc] = { type: "file" };
    }
  }

  const slashDir = dir.replace(/\\/g, "/");
  const relDir = path.relative(baseDir, dir).replace(/\\/g, "/");
  const entry = { type: "directory", children };
  vfs[normalizeKey(dir)] = entry;
  vfs[slashDir] = entry;
  vfs[relDir ? "src/" + relDir : "src"] = entry;
  vfs[relDir ? "/src/" + relDir : "/src"] = entry;
  if (dir === baseDir && vfs === localVfs) {
    localVfsSrcRoot = normalizeKey(baseDir).replace(/\/+$/, "");
  }
}

if (!isDevMode()) {
  try {
    const srcDir = path.resolve(process.cwd(), "src");
    if (Object.keys(getVfs()).length === 0 && fs.existsSync && fs.existsSync(srcDir)) {
      buildVfs(srcDir, srcDir);
    }
  } catch (e) {}
}

function lookupVfs(vfs, p) {
  if (!vfs || !p) return null;
  if (vfs[p]) return vfs[p];

  const s = String(p).split("\\").join("/");
  if (vfs[s]) return vfs[s];

  const norm = normalizeKey(s).replace(/\/+$/, "");
  const runtimeSrc = getRuntimeSrcRootNorm();
  if (runtimeSrc && isPathCoveredByRoot(norm, runtimeSrc)) {
    const rel = norm.slice(runtimeSrc.length);
    const canonical = "/src" + rel;
    return vfs[canonical] || vfs[canonical.slice(1)] || null;
  }

  if (s.length > 2 && s[1] === ":") {
    const noDrive = s.slice(2);
    if (vfs[noDrive]) return vfs[noDrive];
  }

  const idx = s.indexOf("/src");
  if (idx !== -1) {
    const fromSlash = s.slice(idx);
    if (vfs[fromSlash]) return vfs[fromSlash];
    const noSlash = fromSlash.slice(1);
    if (vfs[noSlash]) return vfs[noSlash];
    const lastIdx = s.lastIndexOf("/src");
    if (lastIdx !== idx) {
      const lastFromSlash = s.slice(lastIdx);
      if (vfs[lastFromSlash]) return vfs[lastFromSlash];
      const lastNoSlash = lastFromSlash.slice(1);
      if (vfs[lastNoSlash]) return vfs[lastNoSlash];
    }
  } else if (s.startsWith("src/") || s === "src") {
    if (vfs[s]) return vfs[s];
    if (vfs["/" + s]) return vfs["/" + s];
  }

  const trimmed = s.replace(/^\/+/, "");
  if (vfs[trimmed]) return vfs[trimmed];
  if (vfs["/" + trimmed]) return vfs["/" + trimmed];

  return null;
}

export function existsSync(filePath) {
  const vfs = getVfs();
  if (lookupVfs(vfs, filePath) !== null) {
    return true;
  }
  if (isAuthoritativeVfsPath(vfs, filePath)) {
    return false;
  }
  try {
    if (typeof fs.existsSync === "function" && fs.existsSync(filePath)) {
      return true;
    }
  } catch (e) {}
  return false;
}

export function readdirSync(dirPath, options) {
  const vfs = getVfs();
  const entry = lookupVfs(vfs, dirPath);

  if (entry && entry.type === "directory" && Array.isArray(entry.children)) {
    if (options && options.withFileTypes) {
      return entry.children.map(child => ({
        name: child.name,
        isDirectory: () => child.isDirectory,
        isFile: () => !child.isDirectory
      }));
    }
    return entry.children.map(child => child.name);
  }

  if (isAuthoritativeVfsPath(vfs, dirPath)) {
    return [];
  }

  try {
    if (typeof fs.readdirSync === "function") {
      const res = fs.readdirSync(dirPath, options);
      if (res) return Array.isArray(res) ? sortByName(res) : res;
    }
  } catch (e) {}
  return [];
}

export default {
  existsSync,
  readdirSync,
  buildVfs,
  getVfs,
};
