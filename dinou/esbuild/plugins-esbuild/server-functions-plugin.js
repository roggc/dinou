import path from "path";
import fs from "node:fs/promises";
import parseExports from "../../core/parse-exports.js";
import { useServerRegex } from "../../constants.js";
import { extractServerFunctions, hasServerFunctions } from "../../core/transform-server-functions.js";

export default function serverFunctionsPlugin({
  manifestData = {},
  serverFiles = null,
} = {}) {
  const normalizeNormPath = (p) => {
    let s = path.resolve(p).replace(/\\/g, "/");
    if (process.platform === "win32") {
      s = s.replace(/^([a-zA-Z]):/, (_, d) => d.toLowerCase() + ":");
    }
    return s;
  };
  const serverFilesSet = serverFiles
    ? new Set(Array.from(serverFiles).map((f) => normalizeNormPath(f)))
    : null;

  return {
    name: "server-functions-proxy",
    setup(build) {
      if (serverFilesSet && serverFilesSet.size === 0) {
        return;
      }
      const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const sfFilter = serverFilesSet && serverFilesSet.size > 0
        ? new RegExp(Array.from(serverFilesSet).map((f) => escapeRegExp(path.basename(f))).join("|"))
        : /\.[jt]sx?$/;
      const root = process.cwd();
      const serverFunctions = new Map(); // Collect server functions here: Map<relativePath, Set<exports>>
      const sfCache = new Map(); // Cache by normalized path: { mtimeMs, size, isServer, relativePath, exportsSet, proxyCode }
      let sfTime = 0;
      let sfCount = 0;

      const buildProxyCode = (relativePath, exports) => {
        const fileUrl = `file:///${relativePath}`;
        let proxyCode = `
            import { createServerFunctionProxy } from "/__SERVER_FUNCTION_PROXY__";
          `;

        for (const exp of exports) {
          const key =
            exp === "default" ? `${fileUrl}#default` : `${fileUrl}#${exp}`;

          if (exp === "default") {
            proxyCode += `export default createServerFunctionProxy(${JSON.stringify(
              key
            )});\n`;
          } else {
            proxyCode += `export const ${exp} = createServerFunctionProxy(${JSON.stringify(
              key
            )});\n`;
          }
        }

        return proxyCode;
      };

      build.onStart(() => {
        sfTime = 0;
        sfCount = 0;
      });

      // 1. TRANSFORM FILES DURING BUILD
      build.onLoad({ filter: sfFilter }, async (args) => {
        const normPath = args.path.replace(/\\/g, "/");
        const relFromRoot = path.relative(root, args.path).replace(/\\/g, "/");
        if (normPath.includes("/node_modules/") || relFromRoot.startsWith(".dinou/")) return null;

        const cacheKey = normalizeNormPath(args.path);
        if (serverFilesSet && !serverFilesSet.has(cacheKey)) {
          return null;
        }

        const t0 = Date.now();
        try {
          let stat;
          try {
            stat = await fs.stat(args.path);
          } catch (e) {
            return null;
          }

          const cached = sfCache.get(cacheKey);
          if (
            cached &&
            cached.mtimeMs === stat.mtimeMs &&
            cached.size === stat.size &&
            (!cached.isServer || cached.proxyCode)
          ) {
            if (!cached.isServer) return null;
            serverFunctions.set(cached.relativePath, cached.exportsSet);
            return { contents: cached.proxyCode, loader: "js", watchFiles: [args.path] };
          }

          const code = await fs.readFile(args.path, "utf8");
          const isModuleLevel = useServerRegex.test(code.trim());

          if (!isModuleLevel && !hasServerFunctions(code)) {
            sfCache.set(cacheKey, {
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              isServer: false,
            });
            return null;
          }

          const exports = isModuleLevel
            ? parseExports(code)
            : extractServerFunctions(code, args.path);
          if (!exports || exports.length === 0) {
            sfCache.set(cacheKey, {
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              isServer: false,
            });
            return null;
          }

          const relativePath = path.relative(root, args.path).replace(/\\/g, "/");
          const exportsSet = new Set(exports);
          serverFunctions.set(relativePath, exportsSet); // Save exports as a Set to guarantee uniqueness

          const proxyCode = buildProxyCode(relativePath, exports);

          sfCache.set(cacheKey, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            isServer: true,
            relativePath,
            exportsSet,
            proxyCode,
          });

          return {
            contents: proxyCode,
            loader: "js",
            watchFiles: [args.path],
          };
        } finally {
          sfTime += Date.now() - t0;
          sfCount++;
          globalThis.__DINOU_SF_TIME__ = sfTime;
          globalThis.__DINOU_SF_COUNT__ = sfCount;
        }
      });

      // 2. REPLACE PLACEHOLDER AND GENERATE MANIFEST AFTER BUILD
      build.onEnd(async (result) => {
        const tEnd0 = Date.now();
        try {
          if (serverFilesSet && serverFilesSet.size > 0) {
            for (const filePath of serverFilesSet) {
              const rel = path.relative(root, filePath).replace(/\\/g, "/");
              try {
                const stat = await fs.stat(filePath);
                const cached = sfCache.get(filePath);
                if (
                  cached &&
                  cached.mtimeMs === stat.mtimeMs &&
                  cached.size === stat.size
                ) {
                  if (cached.isServer && cached.exportsSet) {
                    serverFunctions.set(rel, cached.exportsSet);
                  } else {
                    serverFunctions.delete(rel);
                  }
                  continue;
                }

                const code = await fs.readFile(filePath, "utf8");
                let exports = null;
                if (useServerRegex.test(code.trim())) {
                  exports = parseExports(code);
                } else if (hasServerFunctions(code)) {
                  exports = extractServerFunctions(code, filePath);
                }

                if (exports && exports.length > 0) {
                  const exportsSet = new Set(exports);
                  serverFunctions.set(rel, exportsSet);
                  sfCache.set(filePath, {
                    mtimeMs: stat.mtimeMs,
                    size: stat.size,
                    isServer: true,
                    relativePath: rel,
                    exportsSet,
                    proxyCode: buildProxyCode(rel, exports),
                  });
                } else {
                  serverFunctions.delete(rel);
                  sfCache.set(filePath, {
                    mtimeMs: stat.mtimeMs,
                    size: stat.size,
                    isServer: false,
                  });
                }
              } catch (e) {
                serverFunctions.delete(rel);
              }
            }
          }

          if (serverFunctions.size === 0) {
            if (typeof globalThis !== "undefined") {
              globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__ = {};
            }
            return;
          }
          const isProd = process.env.NODE_ENV === "production";
          const proxyName = manifestData["serverFunctionProxy.js"];
          if (isProd && !proxyName) {
            throw new Error(
              "[Dinou] serverFunctionsPlugin: could not find hashed 'serverFunctionProxy.js' in manifestData during production build."
            );
          }
          const hashedProxy = "/" + (proxyName || "serverFunctionProxy.js");

          const serverFnNormalized = new Set();
          for (const relPath of serverFunctions.keys()) {
            serverFnNormalized.add(path.resolve(root, relPath).replace(/\\/g, "/").toLowerCase());
          }

          let targetOutputFiles = Object.values(result.outputFiles || {});

          for (const outputFile of targetOutputFiles) {
            const fileCode = new TextDecoder().decode(outputFile.contents);

            if (!fileCode) continue;
            if (fileCode.includes("/__SERVER_FUNCTION_PROXY__") || (proxyName && fileCode.includes("/serverFunctionProxy.js"))) {
              let newCode = fileCode.replace(
                /\/__SERVER_FUNCTION_PROXY__/g,
                hashedProxy
              );
              if (proxyName && proxyName !== "serverFunctionProxy.js") {
                newCode = newCode.replace(
                  /\/serverFunctionProxy\.js/g,
                  hashedProxy
                );
              }
              outputFile.contents = new TextEncoder().encode(newCode);
            }
          }

          // Generate the final manifest by converting the Map to a plain object
          const manifestObj = {};
          for (const [path, exportsSet] of serverFunctions.entries()) {
            manifestObj[path] = Array.from(exportsSet);
          }

          if (typeof globalThis !== "undefined") {
            globalThis.__DINOU_RAW_SERVER_FUNCTIONS_MANIFEST__ = manifestObj;
          }

          const isDev = process.env.DINOU_DEV === "true" || process.env.NODE_ENV === "development";
          const shouldWriteToDisk = process.env.DINOU_WRITE_TO_DISK === "false" ? false : (process.env.DINOU_WRITE_TO_DISK === "true" || !isDev);

          if (shouldWriteToDisk) {
            // Write the server functions manifest JSON file outside public static webroot
            const manifestPath = path.join(
              isDev ? ".dinou/node-dev" : ".dinou/dist1",
              "server-functions-manifest.json"
            );
            await fs.mkdir(path.dirname(manifestPath), { recursive: true });
            await fs.writeFile(manifestPath, JSON.stringify(manifestObj, null, 2));
          }
        } finally {
          globalThis.__DINOU_SF_END_TIME__ = Date.now() - tEnd0;
        }
      });
    },
  };
}
