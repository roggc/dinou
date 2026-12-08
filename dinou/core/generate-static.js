// dinou/core/generate-static.js
// Unified Static Site Generation runner using the in-memory Dual-Bundle Engine.
// Guarantees 100% parity with runtime Incremental Static Generation (ISG).

import path from "node:path";
import { existsSync, rmSync, mkdirSync, renameSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { setStorageAdapter, FileSystemStorage } from "./storage-adapter.js";
import {
  generateStaticPageRSC,
  generateStaticLayoutRSC,
} from "./generate-static-rsc.js";
import { resolveLayoutFunctionsConfig } from "./layout-functions.js";

async function generateStatic() {
  const distFolder2 = path.resolve(process.cwd(), ".dinou/dist2");

  if (existsSync(distFolder2)) {
    rmSync(distFolder2, { recursive: true, force: true });
  }
  mkdirSync(distFolder2, { recursive: true });

  const { updateBuildProgress, clearBuildProgress, isTTY } = await import(
    "../node/terminal-status.js"
  );

  // 1. Compile or ensure Dual-Bundle engines (Pass A & Pass B) + Server/Netlify AOT Adapters
  updateBuildProgress("[SSG] Compiling Dual-Engine for static generation...");
  const {
    bundleDualEngine,
    bundleServerAndNetlifyAdapters,
  } = await import("../node/bundle-dual-engine.js");
  const engineResult = await bundleDualEngine({
    isDev: false,
    projectRoot: process.cwd(),
    outDir: ".dinou/node",
  });
  const { rscEnginePath, ssrEnginePath } = engineResult;
  await bundleServerAndNetlifyAdapters(engineResult);

  // 2. Initialize FileSystemStorage for writing .dinou/dist2
  // Guard against dinou.config.* `storage` (e.g. RedisStorage) overriding FileSystemStorage during SSG build
  globalThis.__DINOU_IS_SSG_BUILD__ = true;
  const storage = new FileSystemStorage(distFolder2);
  setStorageAdapter(storage);

  try {
  // 3. Load compiled engines
  const rscModule = await import(pathToFileURL(rscEnginePath).href);
  const ssrModule = await import(pathToFileURL(ssrEnginePath).href);
  setStorageAdapter(storage);

  // 4. Discover static routes and layouts
  updateBuildProgress("[SSG] Discovering static routes and layouts...");
  await rscModule.buildStaticPages((info) => {
    if (info.phase === "discovering") {
      updateBuildProgress(
        `[SSG] (${info.current}/${info.total}) Discovering: ${info.route}`
      );
    } else if (info.phase === "crawling") {
      updateBuildProgress(`[SSG] Crawling: ${info.route}`);
    }
  });

  const routes = rscModule.getStaticPaths();
  const layouts =
    typeof rscModule.getStaticLayouts === "function"
      ? rscModule.getStaticLayouts()
      : [];

  // 4b. Pre-render all static layout segments (layout.rsc) ancestor-first with monotonic timestamps
  let lastSsgLayoutGen = 0;
  if (layouts.length > 0) {
    if (!isTTY) {
      console.log(`⚡ [SSG] Pre-rendering ${layouts.length} static layout(s)...`);
    }
    const sortedLayouts = [...layouts].sort((a, b) => {
      const cleanA = String(a?.routePath || "/").replace(/^\/+/, "").replace(/\/+$/, "");
      const cleanB = String(b?.routePath || "/").replace(/^\/+/, "").replace(/\/+$/, "");
      const depthA = cleanA ? cleanA.split("/").filter(Boolean).length : 0;
      const depthB = cleanB ? cleanB.split("/").filter(Boolean).length : 0;
      if (depthA !== depthB) return depthA - depthB;
      return cleanA < cleanB ? -1 : cleanA > cleanB ? 1 : 0;
    });
    for (const layoutInfo of sortedLayouts) {
      const layoutReqPath = layoutInfo.routePath.startsWith("/")
        ? layoutInfo.routePath
        : "/" + layoutInfo.routePath;
      updateBuildProgress(`[SSG] Compiling layout: ${layoutReqPath}`);
      try {
        const layoutReq = new Request(`http://localhost/____rsc_layout____${layoutReqPath}`);
        const layoutRes = await rscModule.handleRequest(layoutReq, {
          runtime: "node-bundle",
          isSSG: true,
        });
        if (
          layoutRes.status === 200 &&
          !layoutRes.headers.has("x-rsc-redirect") &&
          !layoutRes.headers.has("location")
        ) {
          const layoutRscText = await layoutRes.text();
          if (layoutRscText && layoutRscText.trim().length > 0) {
            const cleanLayoutPath = layoutReqPath.replace(/^\/+/, "").replace(/\/+$/, "");
            const layoutRscKey = cleanLayoutPath ? `${cleanLayoutPath}/layout.rsc` : "layout.rsc";

            const ssgLayoutGen = Math.max(Date.now(), lastSsgLayoutGen + 1);
            lastSsgLayoutGen = ssgLayoutGen;
            let layoutMeta = {
              status: 200,
              generatedAt: ssgLayoutGen,
              layoutGeneratedAt: ssgLayoutGen,
              ownGeneratedAt: ssgLayoutGen,
              revalidate: undefined,
              tags: [],
            };
            try {
              const layoutConfig = await resolveLayoutFunctionsConfig(
                layoutInfo.layoutPath,
                layoutInfo.params || {}
              );
              layoutMeta.revalidate = layoutConfig.revalidate;
              layoutMeta.tags = layoutConfig.tags || [];
              if (layoutConfig.ppr !== null && layoutConfig.ppr !== undefined) {
                layoutMeta.ppr = Boolean(layoutConfig.ppr);
              }
            } catch (e) {}

            try {
              const slotTagsHeader = layoutRes.headers.get("x-dinou-slot-tags");
              if (slotTagsHeader) {
                const parsedSlotTags = JSON.parse(slotTagsHeader);
                if (Array.isArray(parsedSlotTags) && parsedSlotTags.length > 0) {
                  layoutMeta.slotTags = parsedSlotTags;
                }
              }
              const ownSlotTagsHeader = layoutRes.headers.get("x-dinou-own-slot-tags");
              if (ownSlotTagsHeader) {
                const parsedOwnSlotTags = JSON.parse(ownSlotTagsHeader);
                if (Array.isArray(parsedOwnSlotTags)) {
                  layoutMeta.ownSlotTags = parsedOwnSlotTags;
                }
              }
              const holesHeader = layoutRes.headers.get("x-dinou-ppr-holes");
              if (holesHeader) {
                const parsedHoles = JSON.parse(holesHeader);
                if (Array.isArray(parsedHoles) && parsedHoles.length > 0) {
                  layoutMeta.holes = parsedHoles;
                }
              }
              const ownHolesHeader = layoutRes.headers.get("x-dinou-own-ppr-holes");
              if (ownHolesHeader) {
                const parsedOwnHoles = JSON.parse(ownHolesHeader);
                if (Array.isArray(parsedOwnHoles)) {
                  layoutMeta.ownHoles = parsedOwnHoles;
                }
              }
              const suspenseCountHeader = layoutRes.headers.get("x-dinou-suspense-count");
              if (suspenseCountHeader !== null) {
                layoutMeta.suspenseCount = Number(suspenseCountHeader) || 0;
              }
              const ownSuspenseCountHeader = layoutRes.headers.get("x-dinou-own-suspense-count");
              if (ownSuspenseCountHeader !== null) {
                layoutMeta.ownSuspenseCount = Number(ownSuspenseCountHeader) || 0;
              }
              const ownPprHeader = layoutRes.headers.get("x-dinou-own-ppr");
              if (ownPprHeader !== null) {
                layoutMeta.ownPpr = ownPprHeader === "true";
              }
              if (layoutRes.headers.get("x-dinou-ppr") === "true") {
                layoutMeta.ppr = true;
              }
              const isOwnStatic = layoutRes.headers.get("x-dinou-own-static") === "true";
              const hasDynAncestor = layoutRes.headers.get("x-dinou-has-dynamic-ancestor") === "true";
              if (layoutRes.headers.get("x-dinou-dynamic") === "true" && !isOwnStatic) {
                layoutMeta.dynamic = true;
                layoutMeta.ppr = false;
                delete layoutMeta.holes;
                delete layoutMeta.ownHoles;
              } else if (hasDynAncestor && isOwnStatic) {
                layoutMeta.hasDynamicAncestor = true;
                delete layoutMeta.dynamic;
              }
            } catch (e) {}

            if (layoutMeta.hasDynamicAncestor || layoutMeta.dynamic) {
              const layoutMetaKey = cleanLayoutPath
                ? `${cleanLayoutPath}/layout.metadata.json`
                : "layout.metadata.json";
              await storage.set(layoutMetaKey, JSON.stringify(layoutMeta));
            } else {
              await storage.set(layoutRscKey, layoutRscText, layoutMeta);
            }
          }
        } else if (
          !layoutRes.headers.has("x-rsc-redirect") &&
          !layoutRes.headers.has("location")
        ) {
          const layoutResult = await generateStaticLayoutRSC(
            layoutReqPath,
            layoutInfo.layoutPath
          );
          if (
            layoutResult &&
            layoutResult.tempPath &&
            layoutResult.finalPath &&
            existsSync(layoutResult.tempPath)
          ) {
            mkdirSync(path.dirname(layoutResult.finalPath), { recursive: true });
            renameSync(layoutResult.tempPath, layoutResult.finalPath);
          }
        }
      } catch (layoutErr) {
        console.error(
          `❌ [SSG] Error compiling layout ${layoutReqPath}:`,
          layoutErr
        );
      }
    }
    while (lastSsgLayoutGen > 0 && Date.now() <= lastSsgLayoutGen) {
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  if (!isTTY) {
    console.log(
      `⚡ [SSG] Pre-rendering ${routes.length} static route(s) with in-memory Dual-Engine...`
    );
  }

  // 5. Pre-render all routes using Dual-Bundle engine (index.html + page.rsc)
  let renderedCount = 0;
  let currentIndex = 0;
  for (const route of routes) {
    currentIndex++;
    const reqPath = route.startsWith("/") ? route : "/" + route;
    updateBuildProgress(
      `[SSG] (${currentIndex}/${routes.length}) Pre-rendering: ${reqPath}`
    );
    try {
      const routeMeta = typeof rscModule.getStaticMetadata === "function" ? rscModule.getStaticMetadata(reqPath) : null;
      const isRoutePpr = Boolean(routeMeta?.ppr);
      const hasDynamicLayout = Boolean(routeMeta?.hasDynamicLayout);
      const cleanPagePath = reqPath.replace(/^\/+/, "").replace(/\/+$/, "");

      // A. Pre-render full HTML (index.html) and metadata (metadata.json)
      // Skip full HTML freezing when an ancestor layout is dynamic — Step 5B still
      // pre-renders the isolated static/PPR Page segment (`page.rsc`, `shell.page.json`).
      let res = { status: 0 };
      if (!hasDynamicLayout) {
        const webReq = new Request(`http://localhost${reqPath}`);
        res = await rscModule.handleRequest(webReq, {
          runtime: "node-bundle",
          renderHtmlStream: ssrModule.renderHtml,
          isSSG: true,
        });

        if (res.status === 200) {
          renderedCount++;
          if (isRoutePpr) {
            const indexHtmlKey = cleanPagePath ? `${cleanPagePath}/index.html` : "index.html";
            const shellHtmlKey = cleanPagePath ? `${cleanPagePath}/shell.html` : "shell.html";
            const metaKey = cleanPagePath ? `${cleanPagePath}/metadata.json` : "metadata.json";

            const htmlItem = await storage.get(indexHtmlKey);
            const effectiveHoles =
              Array.isArray(htmlItem?.metadata?.holes) && htmlItem.metadata.holes.length > 0
                ? htmlItem.metadata.holes
                : routeMeta.holes || [];
            if (htmlItem) {
              const shellMeta = {
                ...(htmlItem.metadata || {}),
                ppr: true,
                ...(routeMeta && typeof routeMeta.pagePpr === "boolean"
                  ? { pagePpr: routeMeta.pagePpr }
                  : {}),
                holes: effectiveHoles,
              };
              delete shellMeta.etag;
              await storage.set(shellHtmlKey, htmlItem.content, shellMeta);
            }
            const metaItem = await storage.get(metaKey);
            let metaObj = {};
            try {
              metaObj = metaItem ? JSON.parse(metaItem.content || "{}") : {};
            } catch (e) {}
            metaObj.ppr = true;
            delete metaObj.etag;
            if (routeMeta && typeof routeMeta.pagePpr === "boolean") {
              metaObj.pagePpr = routeMeta.pagePpr;
            }
            metaObj.holes =
              Array.isArray(metaObj.holes) && metaObj.holes.length > 0
                ? metaObj.holes
                : effectiveHoles;
            await storage.set(metaKey, JSON.stringify(metaObj));
          }
        } else {
          if (process.env.DINOU_DEBUG) {
            console.warn(`⚠️ [SSG] Route ${reqPath} returned status ${res.status}`);
          }
        }
      }

      // B. Pre-render isolated page RSC segment (page.rsc) if not already persisted in Step 5A
      const pageRscKey = cleanPagePath ? `${cleanPagePath}/page.rsc` : "page.rsc";
      const existingPageRsc = await storage.get(pageRscKey);
      if (!existingPageRsc || !existingPageRsc.content) {
        try {
          const pageReq = new Request(`http://localhost/____rsc_page____${reqPath}`);
          const pageRes = await rscModule.handleRequest(pageReq, {
            runtime: "node-bundle",
            isSSG: true,
          });
          if (
            pageRes.status === 200 &&
            !pageRes.headers.has("x-rsc-redirect") &&
            !pageRes.headers.has("location")
          ) {
            const isPageDyn = pageRes.headers.get("x-dinou-dynamic") === "true";
            const pageRscText = await pageRes.text();
            if (!isPageDyn && pageRscText && pageRscText.trim().length > 0) {
              if (hasDynamicLayout) {
                renderedCount++;
              }
              await storage.set(pageRscKey, pageRscText);
              if (hasDynamicLayout ? Boolean(routeMeta?.pagePpr) : isRoutePpr) {
                const shellRscKey = cleanPagePath ? `${cleanPagePath}/shell.rsc` : "shell.rsc";
                await storage.set(shellRscKey, pageRscText);
              }
              try {
                const metaKey = cleanPagePath ? `${cleanPagePath}/metadata.json` : "metadata.json";
                const existingMetaItem = await storage.get(metaKey);
                let metaObj = {};
                if (existingMetaItem?.content) {
                  try {
                    metaObj = JSON.parse(existingMetaItem.content);
                  } catch (e) {}
                }
                const nowPageMeta = Date.now();
                let metaChanged = !existingMetaItem;
                if (!metaObj.generatedAt) {
                  metaObj.generatedAt = nowPageMeta;
                  metaChanged = true;
                }
                if (!metaObj.pageGeneratedAt) {
                  metaObj.pageGeneratedAt = metaObj.generatedAt;
                  metaChanged = true;
                }
                if (metaObj.status === undefined) {
                  metaObj.status = 200;
                  metaChanged = true;
                }
                if (routeMeta) {
                  if (metaObj.ppr === undefined && typeof routeMeta.ppr === "boolean") {
                    metaObj.ppr = routeMeta.ppr;
                    metaChanged = true;
                  }
                  if (metaObj.pagePpr === undefined && typeof routeMeta.pagePpr === "boolean") {
                    metaObj.pagePpr = routeMeta.pagePpr;
                    metaChanged = true;
                  }
                  if (!Array.isArray(metaObj.tags) && Array.isArray(routeMeta.tags)) {
                    metaObj.tags = routeMeta.tags;
                    metaChanged = true;
                  }
                  if (metaObj.revalidate === undefined && routeMeta.revalidate !== undefined) {
                    metaObj.revalidate = routeMeta.revalidate;
                    metaChanged = true;
                  }
                  if (metaObj.pageRevalidate === undefined && routeMeta.pageRevalidate !== undefined) {
                    metaObj.pageRevalidate = routeMeta.pageRevalidate;
                    metaChanged = true;
                  }
                }
                const pageSlotTagsHeader = pageRes.headers.get("x-dinou-slot-tags");
                if (pageSlotTagsHeader) {
                  const parsedSlots = JSON.parse(pageSlotTagsHeader);
                  if (Array.isArray(parsedSlots) && parsedSlots.length > 0) {
                    const merged = Array.from(
                      new Set([
                        ...(Array.isArray(metaObj.slotTags) ? metaObj.slotTags : []),
                        ...parsedSlots,
                      ])
                    );
                    if (
                      !Array.isArray(metaObj.slotTags) ||
                      merged.length !== metaObj.slotTags.length
                    ) {
                      metaObj.slotTags = merged;
                      metaChanged = true;
                    }
                  }
                }
                const pageHolesHeader = pageRes.headers.get("x-dinou-ppr-holes");
                if (pageHolesHeader && (!Array.isArray(metaObj.holes) || metaObj.holes.length === 0)) {
                  const parsedHoles = JSON.parse(pageHolesHeader);
                  if (Array.isArray(parsedHoles) && parsedHoles.length > 0) {
                    metaObj.holes = parsedHoles;
                    metaChanged = true;
                  }
                }
                if (metaChanged) {
                  await storage.set(metaKey, JSON.stringify(metaObj));
                }
              } catch (e) {}
            }
          } else if (
            res.status === 200 &&
            !pageRes.headers.has("x-rsc-redirect") &&
            !pageRes.headers.has("location")
          ) {
            const pageResult = await generateStaticPageRSC(reqPath);
            if (
              pageResult &&
              pageResult.tempPath &&
              pageResult.finalPath &&
              existsSync(pageResult.tempPath)
            ) {
              mkdirSync(path.dirname(pageResult.finalPath), { recursive: true });
              renameSync(pageResult.tempPath, pageResult.finalPath);
            }
          }
        } catch (pageErr) {
          const pageResult = await generateStaticPageRSC(reqPath);
          if (
            pageResult &&
            pageResult.tempPath &&
            pageResult.finalPath &&
            existsSync(pageResult.tempPath)
          ) {
            mkdirSync(path.dirname(pageResult.finalPath), { recursive: true });
            renameSync(pageResult.tempPath, pageResult.finalPath);
          }
        }
      }
    } catch (err) {
      console.error(`❌ [SSG] Error pre-rendering ${reqPath}:`, err);
    }
  }

  // 6. Pre-render root src/not_found.{tsx,jsx,ts,js} into .dinou/dist2/404.html for static hosts
  try {
    const srcDir = path.resolve(process.cwd(), "src");
    const hasRootNotFound = ["tsx", "jsx", "ts", "js"].some((ext) =>
      existsSync(path.join(srcDir, `not_found.${ext}`))
    );
    if (hasRootNotFound) {
      updateBuildProgress("[SSG] Rendering 404.html...");
      const req404 = new Request("http://localhost/__dinou_static_404__");
      const res404 = await rscModule.handleRequest(req404, {
        runtime: "node-bundle",
        renderHtmlStream: ssrModule.renderHtml,
        isSSG: true,
      });
      const html404 = await res404.text();
      if (html404 && html404.trim().length > 0 && /<html|<body|<!doctype/i.test(html404)) {
        await storage.set("404.html", html404);
      }
    }
  } catch (nfErr) {
    if (process.env.DINOU_DEBUG) {
      console.warn("⚠️ [SSG] Could not pre-render 404.html:", nfErr?.message || nfErr);
    }
  }

  clearBuildProgress();
  console.log(
    `✓ [SSG] Pre-rendered ${renderedCount} page(s) and ${layouts.length} layout(s) to .dinou/dist2`
  );
  } finally {
    delete globalThis.__DINOU_IS_SSG_BUILD__;
  }
}

export { generateStatic };
export default generateStatic;
