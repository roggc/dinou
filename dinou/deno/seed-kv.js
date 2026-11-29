// dinou/deno/seed-kv.js
// Pre-seeds Deno KV database (Local SQLite or Remote Deno Deploy KV) with static SSG pages.

import * as path from "node:path";
import * as fs from "node:fs";
import { loadEnvFiles } from "../core/env.js";

const cwd = typeof Deno !== "undefined" && typeof Deno.cwd === "function" ? Deno.cwd() : process.cwd();
try {
  loadEnvFiles(cwd, { mode: "production" });
} catch (e) {}
const kvUrl = typeof Deno !== "undefined" ? Deno.env.get("DENO_KV_URL") : process.env.DENO_KV_URL;
const dist2Dir = path.resolve(cwd, ".dinou/dist2");

if (!fs.existsSync(dist2Dir)) {
  console.log("ℹ️  [Deno KV Seed] No static files found at .dinou/dist2. Skipping KV pre-seed.");
  if (typeof Deno !== "undefined") Deno.exit(0);
}

let kv;
if (kvUrl) {
  console.log(`🌐 [Deno KV Seed] Connecting to remote Deno KV: ${kvUrl}...`);
  kv = await Deno.openKv(kvUrl);
} else {
  const defaultDbPath = path.resolve(cwd, ".dinou/kv.db");
  const kvPath = (typeof Deno !== "undefined" ? Deno.env.get("DENO_KV_PATH") : process.env.DENO_KV_PATH) || defaultDbPath;
  fs.mkdirSync(path.dirname(kvPath), { recursive: true });
  try {
    if (fs.existsSync(kvPath)) fs.unlinkSync(kvPath);
    if (fs.existsSync(kvPath + "-wal")) fs.unlinkSync(kvPath + "-wal");
    if (fs.existsSync(kvPath + "-shm")) fs.unlinkSync(kvPath + "-shm");
  } catch (e) { }
  console.log(`💾 [Deno KV Seed] Pre-seeding local Deno KV at ${kvPath}...`);
  kv = await Deno.openKv(kvPath);
}

const KV_CHUNK_SIZE = 16384;
// Keep each Deno KV atomic() commit safely below Deno KV's 800 KiB / 1000 ops limit
// even for multi-byte UTF-8 pages (12 * 16384 UTF-16 code units <= ~590 KiB worst-case UTF-8).
const KV_ATOMIC_CHUNK_BATCH = 12;

async function setKvCache(kvInstance, key, content, metadata = null) {
  if (typeof content === "string" && content.length > KV_CHUNK_SIZE) {
    const totalChunks = Math.ceil(content.length / KV_CHUNK_SIZE);
    if (totalChunks <= KV_ATOMIC_CHUNK_BATCH) {
      const atomic = kvInstance.atomic();
      atomic.set(["dinou_cache", key], {
        chunked: true,
        totalChunks,
        metadata,
      });
      for (let i = 0; i < totalChunks; i++) {
        const chunk = content.slice(i * KV_CHUNK_SIZE, (i + 1) * KV_CHUNK_SIZE);
        atomic.set(["dinou_cache_chunk", key, i], chunk);
      }
      await atomic.commit();
    } else {
      for (let start = 0; start < totalChunks; start += KV_ATOMIC_CHUNK_BATCH) {
        const batch = kvInstance.atomic();
        const end = Math.min(start + KV_ATOMIC_CHUNK_BATCH, totalChunks);
        for (let i = start; i < end; i++) {
          const chunk = content.slice(i * KV_CHUNK_SIZE, (i + 1) * KV_CHUNK_SIZE);
          batch.set(["dinou_cache_chunk", key, i], chunk);
        }
        await batch.commit();
      }
      await kvInstance.set(["dinou_cache", key], {
        chunked: true,
        totalChunks,
        metadata,
      });
    }
  } else {
    await kvInstance.set(["dinou_cache", key], {
      chunked: false,
      content,
      metadata,
    });
  }
}

let seededCount = 0;

async function processDir(dir, relPrefix = "") {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const cleanRelPath = relPath.replace(/\\/g, "/");

    if (entry.isDirectory()) {
      await processDir(fullPath, cleanRelPath);
    } else if (entry.name === "index.html" || entry.name === "shell.html") {
      const html = fs.readFileSync(fullPath, "utf8");
      let metadata = null;
      const metaPath = path.join(dir, "metadata.json");
      if (fs.existsSync(metaPath)) {
        try {
          metadata = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        } catch (e) { }
      }

      await setKvCache(kv, cleanRelPath, html, metadata);
      seededCount++;
      if (process.env.DINOU_DEBUG) {
        console.log(`   ✅ Cached HTML: ${cleanRelPath}`);
      }

      if (entry.name === "index.html") {
        if (cleanRelPath.endsWith("/index.html")) {
          const folderKey = cleanRelPath.slice(0, -11);
          await setKvCache(kv, folderKey, html, metadata);
        } else if (cleanRelPath === "index.html") {
          await setKvCache(kv, "", html, metadata);
        }
      }
    } else if (entry.name.endsWith("metadata.json")) {
      const metaContent = fs.readFileSync(fullPath, "utf8");
      let metadata = null;
      try {
        metadata = JSON.parse(metaContent);
      } catch (e) { }
      await setKvCache(kv, cleanRelPath, metaContent, metadata);
      seededCount++;
      if (process.env.DINOU_DEBUG) {
        console.log(`   ✅ Cached Meta: ${cleanRelPath}`);
      }
    } else if (entry.name === "slot.json") {
      const slotContent = fs.readFileSync(fullPath, "utf8");
      let metadata = null;
      const metaPath = path.join(dir, "slot.metadata.json");
      if (fs.existsSync(metaPath)) {
        try {
          metadata = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        } catch (e) { }
      }
      await setKvCache(kv, cleanRelPath, slotContent, metadata);
      seededCount++;
      if (process.env.DINOU_DEBUG) {
        console.log(`   ✅ Cached Slot: ${cleanRelPath}`);
      }
    } else if (
      entry.name.endsWith(".rsc") ||
      entry.name === "shell.page.json" ||
      entry.name === "shell.page._old.json" ||
      entry.name === "shell.layout.json" ||
      entry.name === "shell.layout.own.json" ||
      entry.name === "shell.layout._old.json"
    ) {
      const rsc = fs.readFileSync(fullPath, "utf8");
      if (entry.name.endsWith(".rsc") && rsc.trim().length === 0) {
        continue;
      }
      let metadata = null;
      if (
        entry.name === "layout.rsc" ||
        entry.name === "shell.layout.json" ||
        entry.name === "shell.layout.own.json"
      ) {
        const lMetaPath = path.join(dir, "layout.metadata.json");
        if (fs.existsSync(lMetaPath)) {
          try {
            metadata = JSON.parse(fs.readFileSync(lMetaPath, "utf8"));
          } catch (e) { }
        }
      } else if (
        entry.name === "page.rsc" ||
        entry.name === "shell.page.json"
      ) {
        const pMetaPath = path.join(dir, "metadata.json");
        if (fs.existsSync(pMetaPath)) {
          try {
            metadata = JSON.parse(fs.readFileSync(pMetaPath, "utf8"));
          } catch (e) { }
        }
      }
      await setKvCache(kv, cleanRelPath, rsc, metadata);
      seededCount++;
      if (process.env.DINOU_DEBUG) {
        console.log(`   ✅ Cached RSC:  ${cleanRelPath}`);
      }
    }
  }
}

await processDir(dist2Dir);
await kv.close();
console.log(`🎉 [Deno KV Seed] Finished successfully! ${seededCount} file(s) cached in KV.\n`);
