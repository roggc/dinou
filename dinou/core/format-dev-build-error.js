import fs from "node:fs";
import path from "node:path";

const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

const SOURCE_LABELS = {
  rsc: "RSC / Server",
  ssr: "SSR Engine",
  client: "Client Bundle",
  css: "CSS / Tailwind",
  tsconfig: "tsconfig.json",
  config: "dinou.config",
};

export function stripAnsi(value) {
  if (typeof value !== "string") return String(value ?? "");
  return value.replace(ANSI_REGEX, "");
}

function stripPluginNamespace(filePath) {
  if (!filePath || typeof filePath !== "string") return "";
  const colonIdx = filePath.indexOf(":");
  // Preserve Windows drive letters like "C:/..." or "c:\\..."
  if (colonIdx > 1 && !filePath.startsWith("file://")) {
    return filePath.slice(colonIdx + 1);
  }
  return filePath;
}

export function mapSwcMirrorToSource(absPath, projectRoot = process.cwd()) {
  if (!absPath) return { file: "", wasMirror: false };
  const resolved = path.resolve(absPath);
  const swcRoot = path.resolve(projectRoot, ".dinou", "swc");
  const normResolved = resolved.replace(/\\/g, "/");
  const normSwcRoot = swcRoot.replace(/\\/g, "/");
  const isWin = process.platform === "win32";
  const prefix = normSwcRoot + "/";
  const matches = isWin
    ? normResolved.toLowerCase().startsWith(prefix.toLowerCase())
    : normResolved.startsWith(prefix);

  if (!matches) {
    return { file: resolved, wasMirror: false };
  }

  const rel = normResolved.slice(prefix.length);
  const baseNoExt = path.resolve(projectRoot, rel.replace(/\.js$/i, ""));
  for (const ext of [".tsx", ".ts", ".jsx", ".js"]) {
    const candidate = baseNoExt + ext;
    if (fs.existsSync(candidate)) {
      return { file: candidate, wasMirror: true };
    }
  }
  return { file: baseNoExt + ".tsx", wasMirror: true };
}

export function toDisplayPath(filePath, projectRoot = process.cwd()) {
  if (!filePath) return "";
  const cleaned = stripPluginNamespace(String(filePath)).split("?")[0].split("#")[0];
  if (!cleaned) return "";
  const abs = path.isAbsolute(cleaned)
    ? cleaned
    : path.resolve(projectRoot, cleaned);
  const rel = path.relative(projectRoot, abs);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, "/");
  }
  return abs.replace(/\\/g, "/");
}

function expandTabs(str) {
  return String(str ?? "").replace(/\t/g, "  ");
}

function caretColumnForLine(rawLine, oneBasedCol) {
  const safeCol = Math.max(1, Number(oneBasedCol) || 1);
  const before = String(rawLine ?? "").slice(0, safeCol - 1);
  return expandTabs(before).length;
}

export function buildSingleLineFrame(lineText, line, column = 1, length = 1) {
  if (typeof lineText !== "string") return "";
  const lineNumStr = String(Math.max(1, Number(line) || 1));
  const gutterWidth = Math.max(lineNumStr.length, 2);
  const paddedNum = lineNumStr.padStart(gutterWidth, " ");
  const expanded = expandTabs(lineText);
  const caretOffset = caretColumnForLine(lineText, column);
  const caretLen = Math.max(1, Math.min(Number(length) || 1, Math.max(1, expanded.length - caretOffset)));
  const blankGutter = " ".repeat(gutterWidth);
  return [
    `> ${paddedNum} | ${expanded}`,
    `  ${blankGutter} | ${" ".repeat(caretOffset)}${"^".repeat(caretLen)}`,
  ].join("\n");
}

function isSensitiveOrOutsideProject(absPath, projectRoot) {
  if (!absPath) return true;
  const base = path.basename(absPath).toLowerCase();
  if (/^\.env(?:\.|$)/i.test(base)) {
    return true;
  }
  if (!projectRoot) return false;
  try {
    const resolvedFile = path.resolve(absPath);
    const resolvedRoot = path.resolve(projectRoot);
    const isWin = process.platform === "win32";
    const norm = (p) => (isWin ? p.toLowerCase() : p);
    const rootPrefix = norm(resolvedRoot).endsWith(path.sep)
      ? norm(resolvedRoot)
      : norm(resolvedRoot) + path.sep;
    if (!norm(resolvedFile).startsWith(rootPrefix)) {
      return true;
    }
    if (fs.existsSync(resolvedFile)) {
      const realFile = fs.realpathSync(resolvedFile);
      const realRoot = fs.realpathSync(resolvedRoot);
      const realPrefix = norm(realRoot).endsWith(path.sep)
        ? norm(realRoot)
        : norm(realRoot) + path.sep;
      if (!norm(realFile).startsWith(realPrefix)) {
        return true;
      }
    }
  } catch (e) {
    return true;
  }
  return false;
}

export function buildCodeFrame(
  absPath,
  line,
  column = 1,
  length = 1,
  contextLines = 2,
  projectRoot = null,
) {
  if (!absPath || !line || line < 1) return "";
  if (isSensitiveOrOutsideProject(absPath, projectRoot)) return "";
  try {
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return "";
    const raw = fs.readFileSync(absPath, "utf8");
    const lines = raw.replace(/\r\n/g, "\n").split("\n");
    if (line > lines.length) return "";
    const start = Math.max(1, line - contextLines);
    const end = Math.min(lines.length, line + contextLines);
    const gutterWidth = Math.max(String(end).length, 2);
    const blankGutter = " ".repeat(gutterWidth);
    const out = [];

    for (let ln = start; ln <= end; ln++) {
      const rawLine = lines[ln - 1] ?? "";
      const expanded = expandTabs(rawLine);
      const numStr = String(ln).padStart(gutterWidth, " ");
      if (ln === line) {
        out.push(`> ${numStr} | ${expanded}`);
        if (column && column >= 1) {
          const caretOffset = caretColumnForLine(rawLine, column);
          const caretLen = Math.max(
            1,
            Math.min(Number(length) || 1, Math.max(1, expanded.length - caretOffset)),
          );
          out.push(`  ${blankGutter} | ${" ".repeat(caretOffset)}${"^".repeat(caretLen)}`);
        }
      } else {
        out.push(`  ${numStr} | ${expanded}`);
      }
    }
    return out.join("\n");
  } catch (e) {
    return "";
  }
}

function tryBuildMirrorSafeFrame(mappedFile, wasMirror, line, column, length, lineText, projectRoot) {
  if (!line || line < 1) return "";
  if (isSensitiveOrOutsideProject(mappedFile, projectRoot)) return "";
  if (!wasMirror) {
    const diskFrame = buildCodeFrame(mappedFile, line, column, length, 2, projectRoot);
    if (diskFrame) return diskFrame;
  } else if (mappedFile && fs.existsSync(mappedFile)) {
    try {
      const raw = fs.readFileSync(mappedFile, "utf8");
      const lines = raw.replace(/\r\n/g, "\n").split("\n");
      const target = lines[line - 1];
      if (
        typeof target === "string" &&
        (!lineText || target.trim() === String(lineText).trim() || target.includes(String(lineText).trim()))
      ) {
        const diskFrame = buildCodeFrame(mappedFile, line, column, length, 2, projectRoot);
        if (diskFrame) return diskFrame;
      }
    } catch (e) {}
  }
  if (typeof lineText === "string" && lineText.length > 0) {
    return buildSingleLineFrame(lineText, line, column, length);
  }
  return "";
}

function parseSwcError(err, projectRoot) {
  const cleanMsg = stripAnsi(err?.message || String(err));
  const lines = cleanMsg.replace(/\r\n/g, "\n").split("\n");

  let message = "";
  for (const l of lines) {
    const trimmed = l.trim();
    if (!trimmed) continue;
    if (/^[x×]\s+/.test(trimmed)) {
      message = trimmed.replace(/^[x×]\s+/, "").trim();
      break;
    }
  }

  let file = err?.__dinouSourceFile || "";
  let line = 0;
  let column = 0;
  let caretLen = 1;

  const locMatch = cleanMsg.match(/(?:╭─|,-)\[(.+?):(\d+):(\d+)\]/);
  if (locMatch) {
    if (!file) file = locMatch[1].trim();
    line = Number(locMatch[2]) || 0;
    column = Number(locMatch[3]) || 0;
  }

  // SWC often puts :line:1 in the header while placing the exact caret column on the ":" / "·" line below
  if (line > 0) {
    const linePrefixRe = new RegExp(`^\\s*${line}\\s*[|│]\\s?`);
    for (let i = 0; i < lines.length - 1; i++) {
      const mLine = lines[i].match(linePrefixRe);
      if (mLine) {
        const nextLine = lines[i + 1] || "";
        const mCaret = nextLine.match(/^(\s*[:·]\s*)([\^~─┬╰]+)/);
        if (mCaret) {
          const codeStart = mLine[0].length;
          const caretStart = mCaret[1].length;
          const inferredCol = caretStart - codeStart + 1;
          if (inferredCol >= 1) {
            column = inferredCol;
            caretLen = Math.max(1, mCaret[2].length);
          }
        }
        break;
      }
    }
  }

  if (!message) {
    const firstUseful = lines.find(
      (l) => l.trim() && !/^[╭│·╰,`:]/.test(l.trim()) && !/^Caused by:/i.test(l.trim()),
    );
    message = (firstUseful || cleanMsg.split("\n")[0] || "SWC syntax error").trim();
  }

  const absFile = file
    ? path.isAbsolute(file)
      ? file
      : path.resolve(projectRoot, file)
    : "";
  const mapped = mapSwcMirrorToSource(absFile, projectRoot);
  let frame = absFile && line ? buildCodeFrame(mapped.file, line, column || 1, caretLen, 2, projectRoot) : "";

  if (!frame) {
    const boxStart = lines.findIndex((l) => l.includes("╭─[") || l.includes(",-["));
    if (boxStart >= 0) {
      const boxEnd = lines.findIndex(
        (l, idx) => idx > boxStart && (l.includes("╰──") || l.includes("`--")),
      );
      const slice = boxEnd >= 0 ? lines.slice(boxStart, boxEnd + 1) : lines.slice(boxStart, boxStart + 10);
      frame = slice.join("\n").trimEnd();
    }
  }

  return {
    message,
    file: mapped.file ? toDisplayPath(mapped.file, projectRoot) : "",
    line,
    column,
    frame,
    stack: "",
  };
}

function parsePostCssError(cssErr, projectRoot) {
  const rawFile = cssErr.file || cssErr.input?.file || "";
  const absFile = rawFile
    ? path.isAbsolute(rawFile)
      ? rawFile
      : path.resolve(projectRoot, rawFile)
    : "";
  const line = Number(cssErr.line || cssErr.input?.line) || 0;
  const column = Number(cssErr.column || cssErr.input?.column) || 0;
  const message = stripAnsi(cssErr.reason || cssErr.message || "CSS syntax error").trim();
  let frame = absFile && line ? buildCodeFrame(absFile, line, column || 1, 1, 2, projectRoot) : "";
  if (!frame && typeof cssErr.showSourceCode === "function") {
    try {
      frame = stripAnsi(cssErr.showSourceCode(false) || "");
    } catch (e) {}
  }
  return {
    message,
    file: absFile ? toDisplayPath(absFile, projectRoot) : "",
    line,
    column,
    frame,
    stack: "",
  };
}

function parseWebpackError(wpErr, projectRoot) {
  const rawMessage = stripAnsi(wpErr?.message || String(wpErr));
  const rawModule = stripAnsi(wpErr?.moduleName || wpErr?.moduleIdentifier || "");
  const cleanModule = rawModule.includes("!") ? rawModule.split("!").pop() : rawModule;
  const absFile = cleanModule
    ? path.isAbsolute(cleanModule)
      ? cleanModule
      : path.resolve(projectRoot, cleanModule)
    : "";

  let line = 0;
  let column = 0;
  if (typeof wpErr?.loc === "string") {
    const m = wpErr.loc.match(/(\d+):(\d+)/);
    if (m) {
      line = Number(m[1]) || 0;
      column = (Number(m[2]) || 0) + 1;
    }
  }
  if (!line) {
    const m = rawMessage.match(/\((\d+):(\d+)\)/) || rawMessage.match(/Line\s+(\d+):(\d+)/i);
    if (m) {
      line = Number(m[1]) || 0;
      column = Number(m[2]) || 0;
    }
  }

  const msgLines = rawMessage.replace(/\r\n/g, "\n").split("\n");
  const frameIdx = msgLines.findIndex((l) => /^\s*(?:>\s*)?\d+\s*[|│]/.test(l));
  let message = "";
  let frame = "";
  if (frameIdx >= 0) {
    message = msgLines.slice(0, frameIdx).join("\n").trim();
    frame = msgLines.slice(frameIdx, frameIdx + 12).join("\n").trimEnd();
  } else {
    message = msgLines.slice(0, 6).join("\n").trim();
    if (absFile && line) {
      frame = buildCodeFrame(absFile, line, column || 1, 1, 2, projectRoot);
    }
  }

  return {
    message: message || "Webpack compilation error",
    file: absFile ? toDisplayPath(absFile, projectRoot) : "",
    line,
    column,
    frame,
    stack: !frame && msgLines.length > 6 ? msgLines.slice(6, 20).join("\n") : "",
  };
}

function formatEsbuildItem(item, err, base, projectRoot) {
  if (
    item?.detail &&
    (item.detail.name === "CssSyntaxError" || (item.detail.reason && item.detail.file))
  ) {
    return {
      ...base,
      source: SOURCE_LABELS.css,
      ...parsePostCssError(item.detail, projectRoot),
    };
  }

  let message = stripAnsi(item?.text || err?.message || "Build failed").trim();
  if (Array.isArray(item?.notes) && item.notes.length > 0 && item.notes[0]?.text) {
    const noteText = stripAnsi(item.notes[0].text).trim();
    if (noteText && !message.includes(noteText)) {
      message = `${message}\n${noteText}`;
    }
  }

  const loc = item?.location || null;
  if (loc && loc.file) {
    const cleaned = stripPluginNamespace(loc.file);
    const absFile = path.isAbsolute(cleaned)
      ? cleaned
      : path.resolve(projectRoot, cleaned);
    const mapped = mapSwcMirrorToSource(absFile, projectRoot);
    const line = Number(loc.line) || 0;
    const column = typeof loc.column === "number" ? loc.column + 1 : 0;
    const length = Math.max(1, Number(loc.length) || 1);
    const frame = tryBuildMirrorSafeFrame(
      mapped.file,
      mapped.wasMirror,
      line,
      column,
      length,
      loc.lineText,
      projectRoot,
    );
    return {
      ...base,
      message,
      file: toDisplayPath(mapped.file, projectRoot),
      line,
      column,
      frame,
    };
  }

  return {
    ...base,
    message,
    stack: err?.stack ? stripAnsi(err.stack).split("\n").slice(0, 15).join("\n") : "",
  };
}

export function getDevBuildErrorLocationKey(err) {
  if (!err) return "";
  if (err.file && err.line > 0) {
    return `${err.file}:${err.line}:${err.column || 0}`;
  }
  return `${err.file || ""}::${err.message || ""}`;
}

export function dedupeDevBuildErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const item of errors) {
    if (!item) continue;
    const key = getDevBuildErrorLocationKey(item);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(item);
  }
  return out;
}

export function formatDevBuildErrors(
  err,
  { source = "client", projectRoot = process.cwd(), maxErrors = 20 } = {},
) {
  const sourceLabel = SOURCE_LABELS[source] || source || "Compiler";
  const now = Date.now();
  const makeBase = () => ({
    title: "Dinou Build Error",
    source: sourceLabel,
    sourceKey: source,
    message: "Compilation failed.",
    file: "",
    line: 0,
    column: 0,
    frame: "",
    stack: "",
    timestamp: now,
  });

  if (!err) return [makeBase()];

  // 0. Array of errors (e.g. Webpack stats.toJson().errors)
  if (Array.isArray(err)) {
    const items = err.filter(Boolean).slice(0, maxErrors);
    if (items.length === 0) return [makeBase()];
    const formatted = [];
    for (const item of items) {
      formatted.push(...formatDevBuildErrors(item, { source, projectRoot, maxErrors: 1 }));
    }
    return dedupeDevBuildErrors(formatted);
  }

  // 1. SWC error explicitly tagged or containing SWC's diagnostic frame (Unicode or Windows ASCII)
  const rawMsgStr = typeof err === "string" ? err : String(err.message || "");
  const cleanRawMsg = stripAnsi(rawMsgStr);
  if (err.__dinouIsSwcError || cleanRawMsg.includes("╭─[") || cleanRawMsg.includes(",-[")) {
    return [{ ...makeBase(), ...parseSwcError(err, projectRoot) }];
  }

  // 2. Direct PostCSS CssSyntaxError
  if (err.name === "CssSyntaxError" || (err.reason && (err.file || err.input?.file))) {
    return [{ ...makeBase(), ...parsePostCssError(err, projectRoot) }];
  }

  // 3. Esbuild BuildFailure ({ errors: [...] }) — format ALL reported errors up to maxErrors
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    const items = err.errors
      .slice(0, maxErrors)
      .map((item) => formatEsbuildItem(item, err, makeBase(), projectRoot));
    return dedupeDevBuildErrors(items);
  }

  // 4. Webpack stats error object ({ moduleName, message, loc: "line:col" })
  if (typeof err === "object" && (err.moduleName || err.moduleIdentifier || err.compilerPath)) {
    return [{ ...makeBase(), ...parseWebpackError(err, projectRoot) }];
  }

  // 5. Rollup error ({ loc: { file, line, column }, frame, id, plugin })
  if (
    (err.loc && typeof err.loc === "object") ||
    err.frame ||
    err.pluginCode ||
    err.plugin
  ) {
    const rawFile = err.loc?.file || err.id || "";
    const absFile = rawFile
      ? path.isAbsolute(rawFile)
        ? rawFile
        : path.resolve(projectRoot, rawFile)
      : "";
    const mapped = mapSwcMirrorToSource(absFile, projectRoot);
    const line = Number(err.loc?.line) || 0;
    const column = typeof err.loc?.column === "number" ? err.loc.column + 1 : 0;
    const message = stripAnsi(err.message || "Rollup build error").trim();
    const frame =
      (err.frame ? stripAnsi(err.frame).trimEnd() : "") ||
      (mapped.file && line ? buildCodeFrame(mapped.file, line, column || 1, 1, 2, projectRoot) : "");
    return [
      {
        ...makeBase(),
        message,
        file: mapped.file ? toDisplayPath(mapped.file, projectRoot) : "",
        line,
        column,
        frame,
      },
    ];
  }

  // 6. Generic Error or string
  const cleanMessage = stripAnsi(rawMsgStr || String(err)).trim();
  const cleanStack =
    typeof err === "object" && err.stack
      ? stripAnsi(String(err.stack)).split("\n").slice(0, 18).join("\n")
      : "";

  return [
    {
      ...makeBase(),
      message: cleanMessage || "Compilation failed.",
      stack: cleanStack && cleanStack !== cleanMessage ? cleanStack : "",
    },
  ];
}

export function formatDevBuildError(err, options = {}) {
  return formatDevBuildErrors(err, { ...options, maxErrors: 1 })[0];
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderHtmlFrame(frame) {
  if (!frame) return "";
  const lines = String(frame).replace(/\r\n/g, "\n").split("\n");
  const isSwcCaret = (l) => /^\s*[:·]\s*[\^~─┬╰]/.test(l);
  return lines
    .map((line, idx) => {
      const nextLine = lines[idx + 1] || "";
      const isHighlight =
        /^\s*>/.test(line) || (/^\s*\d+\s*[|│]/.test(line) && isSwcCaret(nextLine));
      const isCaret = /^\s*\|\s*[\^~]/.test(line) || isSwcCaret(line);
      const cls = isHighlight ? "line err" : isCaret ? "line caret" : "line";
      return `<div class="${cls}">${escapeHtml(line) || " "}</div>`;
    })
    .join("");
}

export function renderStartupBuildErrorHtml(
  errorOrErrors,
  { hmrPort = 3001, isWebpack = false } = {},
) {
  const list = Array.isArray(errorOrErrors)
    ? errorOrErrors.filter(Boolean)
    : errorOrErrors
      ? [errorOrErrors]
      : [];
  const primary = list[0] || {
    title: "Dinou Build Error",
    source: "Compiler",
    message: "Compilation failed.",
    timestamp: Date.now(),
  };
  const title = primary.title || "Dinou Build Error";
  const renderedTs = list.reduce(
    (max, item) => Math.max(max, Number(item?.timestamp || 0)),
    Number(primary.timestamp || 0),
  );

  const slidesHtml = list.length > 0 ? list : [primary];
  const slideBlocks = slidesHtml
    .map((err, idx) => {
      const source = err?.source || "Compiler";
      const message = err?.message || "Compilation failed.";
      const loc = err?.file
        ? `${err.file}${err.line ? `:${err.line}${err.column ? `:${err.column}` : ""}` : ""}`
        : "";
      const frame = err?.frame || "";
      const stack = !frame && err?.stack ? err.stack : "";
      return `<div class="slide" data-slide="${idx}" data-source="${escapeHtml(source)}"${idx > 0 ? ' style="display:none"' : ""}>
        ${loc ? `<div class="location">${escapeHtml(loc)}</div>` : ""}
        <p class="message">${escapeHtml(message)}</p>
        ${frame ? `<pre class="frame">${renderHtmlFrame(frame)}</pre>` : ""}
        ${stack ? `<pre class="stack">${escapeHtml(stack)}</pre>` : ""}
      </div>`;
    })
    .join("");

  const hasMultiple = slidesHtml.length > 1;
  const pagerScript = hasMultiple
    ? `
      (function () {
        var idx = 0;
        var slides = document.querySelectorAll(".slide");
        var total = slides.length;
        var countEl = document.getElementById("dinou-pager-count");
        var sourceEl = document.getElementById("dinou-source-badge");
        function show(next) {
          idx = (next + total) % total;
          for (var i = 0; i < total; i++) {
            slides[i].style.display = i === idx ? "flex" : "none";
          }
          if (countEl) countEl.textContent = (idx + 1) + " / " + total;
          if (sourceEl && slides[idx]) sourceEl.textContent = slides[idx].getAttribute("data-source") || "Compiler";
        }
        var prevBtn = document.getElementById("dinou-prev-btn");
        var nextBtn = document.getElementById("dinou-next-btn");
        if (prevBtn) prevBtn.addEventListener("click", function () { show(idx - 1); });
        if (nextBtn) nextBtn.addEventListener("click", function () { show(idx + 1); });
        window.addEventListener("keydown", function (e) {
          if (e.key === "ArrowLeft") show(idx - 1);
          else if (e.key === "ArrowRight") show(idx + 1);
        });
      })();`
    : "";

  const wsScript = isWebpack
    ? `
      (function () {
        try {
          var renderedTs = ${renderedTs};
          var proto = location.protocol === "https:" ? "wss:" : "ws:";
          var ws = new WebSocket(proto + "//" + location.hostname + ":${Number(hmrPort)}/ws");
          ws.addEventListener("message", function (evt) {
            try {
              var p = JSON.parse(evt.data);
              var msg = p && p.type === "dinou-hmr" ? p.data : null;
              if (!msg) return;
              if (msg.type === "build-ok" || msg.type === "reload") {
                location.reload();
              } else if (msg.type === "build-error" && msg.error && Number(msg.error.timestamp || 0) > renderedTs) {
                location.reload();
              }
            } catch (e) {}
          });
        } catch (e) {}
      })();`
    : `
      (function () {
        try {
          var renderedTs = ${renderedTs};
          var proto = location.protocol === "https:" ? "wss:" : "ws:";
          var ws = new WebSocket(proto + "//" + location.hostname + ":${Number(hmrPort)}", "esm-hmr");
          ws.addEventListener("message", function (evt) {
            try {
              var msg = JSON.parse(evt.data);
              if (!msg) return;
              if (msg.type === "build-ok" || msg.type === "reload") {
                location.reload();
              } else if (msg.type === "build-error" && msg.error && Number(msg.error.timestamp || 0) > renderedTs) {
                location.reload();
              }
            } catch (e) {}
          });
        } catch (e) {}
      })();`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: #090d18;
      color: #f8fafc;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      align-items: flex-start;
      justify-content: center;
      padding: 40px 20px;
    }
    .card {
      width: 100%;
      max-width: 880px;
      background: #0f172a;
      border: 1px solid rgba(244, 63, 94, 0.38);
      border-radius: 14px;
      box-shadow: 0 24px 60px -12px rgba(0, 0, 0, 0.65);
      overflow: hidden;
    }
    .accent { height: 4px; background: linear-gradient(90deg, #e11d48, #fb7185, #f43f5e); }
    .header {
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
      padding: 16px 20px; border-bottom: 1px solid rgba(148,163,184,0.14);
      background: rgba(225, 29, 72, 0.08);
    }
    .badges { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .badge-primary {
      background: #e11d48; color: #fff; font-size: 11px; font-weight: 700;
      letter-spacing: 0.03em; text-transform: uppercase; padding: 3px 9px; border-radius: 9999px;
    }
    .badge-source {
      background: rgba(148,163,184,0.14); color: #cbd5e1; border: 1px solid rgba(148,163,184,0.22);
      font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 6px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .pager {
      display: inline-flex; align-items: center; gap: 4px;
      background: rgba(15, 23, 42, 0.75); border: 1px solid rgba(148,163,184,0.24);
      border-radius: 8px; padding: 2px;
    }
    .pager-btn {
      appearance: none; border: none; background: transparent; color: #e2e8f0;
      font-size: 13px; line-height: 1; padding: 4px 8px; border-radius: 6px; cursor: pointer;
    }
    .pager-btn:hover { background: rgba(51,65,85,0.9); color: #fff; }
    .pager-count {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11.5px; font-weight: 600; color: #cbd5e1; padding: 0 6px; user-select: none;
    }
    .body { padding: 20px; }
    .slide { display: flex; flex-direction: column; gap: 14px; }
    .location {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12.5px; color: #fda4af; background: rgba(244,63,94,0.12);
      border: 1px solid rgba(244,63,94,0.25); padding: 6px 10px; border-radius: 8px;
      word-break: break-all; width: fit-content; max-width: 100%;
    }
    .message { margin: 0; font-size: 16px; line-height: 1.45; font-weight: 650; color: #fff; white-space: pre-wrap; word-break: break-word; }
    .frame, .stack {
      margin: 0; background: #020617; border: 1px solid rgba(148,163,184,0.16); border-radius: 10px;
      overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12.5px; line-height: 1.6; color: #cbd5e1;
    }
    .frame { padding: 14px 0; }
    .stack { padding: 14px 16px; white-space: pre-wrap; word-break: break-word; }
    .line { padding: 0 16px; white-space: pre; }
    .line.err { background: rgba(225,29,72,0.22); color: #fff1f2; border-left: 3px solid #f43f5e; padding-left: 13px; font-weight: 600; }
    .line.caret { color: #fb7185; font-weight: 700; }
    .footer {
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
      padding: 12px 20px; border-top: 1px solid rgba(148,163,184,0.12);
      background: rgba(15,23,42,0.6); font-size: 12px; color: #94a3b8;
    }
    kbd {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px; padding: 1px 5px; border-radius: 4px;
      border: 1px solid rgba(148,163,184,0.3); background: rgba(30,41,59,0.9); color: #e2e8f0;
    }
  </style>
</head>
<body>
  <div class="card" role="alertdialog" aria-label="${escapeHtml(title)}">
    <div class="accent"></div>
    <div class="header">
      <div class="badges">
        <span class="badge-primary">${escapeHtml(title)}</span>
        <span class="badge-source" id="dinou-source-badge">${escapeHtml(primary.source || "Compiler")}</span>
      </div>
      ${
        hasMultiple
          ? `<div class="pager" aria-label="Error pagination">
        <button type="button" class="pager-btn" id="dinou-prev-btn" title="Previous error (←)" aria-label="Previous error">&larr;</button>
        <span class="pager-count" id="dinou-pager-count">1 / ${slidesHtml.length}</span>
        <button type="button" class="pager-btn" id="dinou-next-btn" title="Next error (→)" aria-label="Next error">&rarr;</button>
      </div>`
          : ""
      }
    </div>
    <div class="body">${slideBlocks}</div>
    <div class="footer">
      <span>Fix the error${hasMultiple ? "s" : ""} and save — this page will reload automatically.</span>
      ${hasMultiple ? `<span>Use <kbd>&larr;</kbd> <kbd>&rarr;</kbd> to switch errors</span>` : ""}
    </div>
  </div>
  <script>${pagerScript}${wsScript}</script>
</body>
</html>`;
}
