import parser from "#babel/parser";
import traverseModule from "#babel/traverse";
import { createRequire } from "node:module";
import { resolveModulePpr } from "./resolve-module-ppr.js";

const require = createRequire(import.meta.url);
const traverse = traverseModule?.default || traverseModule;

let swc = null;
try {
  swc = require("@swc/core");
} catch (e) {}

const VALID_EXPORT_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function extractCommonJsExports(code, exportsSet) {
  if (typeof code !== "string") return;
  if (!code.includes("exports")) return;

  // module.exports = ...
  if (/\bmodule\.exports\s*=/.test(code)) {
    exportsSet.add("default");
    // module.exports = { Foo, Bar: ... }
    const objAssignRe = /\bmodule\.exports\s*=\s*\{([\s\S]*?)\}/g;
    let om;
    while ((om = objAssignRe.exec(code)) !== null) {
      const body = om[1];
      const propRe = /(?:^|,)\s*(?:["']([^"']+)["']|([A-Za-z_$][A-Za-z0-9_$]*))\s*(?::|,|$)/g;
      let pm;
      while ((pm = propRe.exec(body)) !== null) {
        const key = pm[1] || pm[2];
        if (key && key !== "__esModule" && VALID_EXPORT_IDENT_RE.test(key)) {
          exportsSet.add(key);
        }
      }
    }
  }

  // exports.Foo = ... or module.exports.Foo = ...
  const propAssignRe = /\b(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g;
  let m;
  while ((m = propAssignRe.exec(code)) !== null) {
    const name = m[1];
    if (name && name !== "__esModule" && VALID_EXPORT_IDENT_RE.test(name)) {
      exportsSet.add(name);
    }
  }

  // Object.defineProperty(exports | module.exports, "Foo", ...)
  const defPropRe = /Object\.defineProperty\(\s*(?:module\.)?exports\s*,\s*["']([^"']+)["']/g;
  while ((m = defPropRe.exec(code)) !== null) {
    const name = m[1];
    if (name && name !== "__esModule" && VALID_EXPORT_IDENT_RE.test(name)) {
      exportsSet.add(name);
    }
  }
}

function parseExportsWithBabel(code) {
  const ast = parser.parse(code, {
    sourceType: "unambiguous",
    plugins: ["jsx", "typescript"],
  });

  const exports = new Set();
  const traverseFn = typeof traverse === "function" ? traverse : (traverse.default || traverse);

  traverseFn(ast, {
    ExportDefaultDeclaration() {
      exports.add("default");
    },
    ExportNamedDeclaration(p) {
      if (p.node.declaration) {
        if (
          p.node.declaration.type === "FunctionDeclaration" ||
          p.node.declaration.type === "ClassDeclaration"
        ) {
          exports.add(p.node.declaration.id.name);
        } else if (p.node.declaration.type === "VariableDeclaration") {
          p.node.declaration.declarations.forEach((d) => {
            if (d.id.type === "Identifier") {
              exports.add(d.id.name);
            }
          });
        }
      } else if (p.node.specifiers) {
        p.node.specifiers.forEach((s) => {
          if (s.type === "ExportSpecifier") {
            exports.add(s.exported.name);
          }
        });
      }
    },
  });

  if (exports.size === 0) {
    extractCommonJsExports(code, exports);
  }

  return [...exports];
}

function parseExports(code) {
  if (swc && typeof swc.parseSync === "function") {
    try {
      const ast = swc.parseSync(code, { syntax: "typescript", tsx: true });
      const exports = new Set();
      for (const item of ast.body) {
        if (item.type === "ExportDefaultDeclaration" || item.type === "ExportDefaultExpression") {
          exports.add("default");
        } else if (item.type === "ExportDeclaration") {
          const d = item.declaration;
          if (!d) continue;
          if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") {
            if (d.identifier?.value) exports.add(d.identifier.value);
          } else if (d.type === "VariableDeclaration") {
            for (const v of d.declarations) {
              if (v.id.type === "Identifier") exports.add(v.id.value);
            }
          }
        } else if (item.type === "ExportNamedDeclaration") {
          const d = item.declaration;
          if (d) {
            if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") {
              if (d.identifier?.value) exports.add(d.identifier.value);
            } else if (d.type === "VariableDeclaration") {
              for (const v of d.declarations) {
                if (v.id.type === "Identifier") exports.add(v.id.value);
              }
            }
          }
          if (item.specifiers) {
            for (const s of item.specifiers) {
              const name = s.exported?.value || s.orig?.value;
              if (name) exports.add(name);
            }
          }
        }
      }
      if (exports.size === 0) {
        extractCommonJsExports(code, exports);
      }
      return [...exports];
    } catch (e) {
      // Fallback to Babel
    }
  }

  return parseExportsWithBabel(code);
}

function parsePprConfigWithBabel(code) {
  try {
    const ast = parser.parse(code, {
      sourceType: "module",
      plugins: ["jsx", "typescript"],
    });

    let pprValue = null;
    const traverseFn = typeof traverse === "function" ? traverse : (traverse.default || traverse);

    traverseFn(ast, {
      ExportNamedDeclaration(p) {
        const decl = p.node.declaration;
        if (!decl) return;

        if (decl.type === "FunctionDeclaration") {
          if (decl.id && decl.id.name === "ppr") {
            for (const s of decl.body?.body || []) {
              if (s.type === "ReturnStatement" && s.argument) {
                if (s.argument.type === "BooleanLiteral") pprValue = s.argument.value;
                else if (s.argument.type === "StringLiteral") pprValue = s.argument.value !== "false";
                else if (s.argument.type === "Identifier") pprValue = s.argument.name === "true";
              }
            }
            if (pprValue === null) pprValue = true;
          }
        } else if (decl.type === "VariableDeclaration") {
          for (const d of decl.declarations) {
            if (d.id && d.id.type === "Identifier") {
              if (d.id.name === "ppr") {
                if (d.init) {
                  if (d.init.type === "BooleanLiteral") {
                    pprValue = d.init.value;
                  } else if (d.init.type === "StringLiteral") {
                    pprValue = d.init.value !== "false";
                  } else if (d.init.type === "Identifier") {
                    pprValue = d.init.name === "true";
                  } else if (d.init.type === "ArrowFunctionExpression" || d.init.type === "FunctionExpression") {
                    if (d.init.body.type === "BooleanLiteral") {
                      pprValue = d.init.body.value;
                    } else if (d.init.body.type === "BlockStatement") {
                      for (const s of d.init.body.body || []) {
                        if (s.type === "ReturnStatement" && s.argument) {
                          if (s.argument.type === "BooleanLiteral") pprValue = s.argument.value;
                          else if (s.argument.type === "StringLiteral") pprValue = s.argument.value !== "false";
                          else if (s.argument.type === "Identifier") pprValue = s.argument.name === "true";
                        }
                      }
                    }
                    if (pprValue === null) pprValue = true;
                  } else {
                    pprValue = true;
                  }
                } else {
                  pprValue = true;
                }
              }
            }
          }
        }
      },
      ExportDefaultDeclaration(p) {
        function checkObject(objNode) {
          if (!objNode || objNode.type !== "ObjectExpression") return;
          for (const prop of objNode.properties || []) {
            const key = prop.key?.name || prop.key?.value;
            if (key === "ppr") {
              const val = prop.value;
              if (val?.type === "BooleanLiteral") pprValue = val.value;
              else if (val?.type === "StringLiteral") pprValue = val.value !== "false";
              else if (val?.type === "Identifier") pprValue = val.name === "true";
              else if (val?.type === "ArrowFunctionExpression" || val?.type === "FunctionExpression") {
                if (val.body?.type === "BooleanLiteral") pprValue = val.body.value;
                else if (val.body?.type === "BlockStatement") {
                  for (const s of val.body.body || []) {
                    if (s.type === "ReturnStatement" && s.argument) {
                      if (s.argument.type === "BooleanLiteral") pprValue = s.argument.value;
                      else if (s.argument.type === "StringLiteral") pprValue = s.argument.value !== "false";
                      else if (s.argument.type === "Identifier") pprValue = s.argument.name === "true";
                    }
                  }
                }
                if (pprValue === null) pprValue = true;
              } else {
                pprValue = true;
              }
            }
          }
        }

        const decl = p.node.declaration;
        if (!decl) return;
        if (decl.type === "ObjectExpression") {
          checkObject(decl);
        } else if (decl.type === "Identifier") {
          const binding = p.scope?.getBinding(decl.name);
          if (binding && binding.path?.node?.init?.type === "ObjectExpression") {
            checkObject(binding.path.node.init);
          }
        }
      },
    });

    return pprValue;
  } catch (e) {
    // Regex fallback
    const matchConst = code.match(/(?:export\s+const|export\s+let|export\s+var)\s+ppr\s*=\s*(true|false|"[^"]*"|'[^']*')/);
    if (matchConst) {
      const val = matchConst[1].trim();
      return val !== "false" && val !== '"false"' && val !== "'false'";
    }
    const matchFunc = code.match(/(?:export\s+(?:async\s+)?function\s+ppr\s*\([^)]*\)\s*\{[\s\S]*?return\s+(true|false))/);
    if (matchFunc) {
      return matchFunc[1] === "true";
    }
    const matchArrow = code.match(/(?:export\s+const|export\s+let|export\s+var)\s+ppr\s*=\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_$][a-zA-Z0-9_$]*)\s*=>\s*(?:\{[\s\S]*?return\s+(true|false)|(true|false))/);
    if (matchArrow) {
      const val = matchArrow[1] || matchArrow[2];
      return val === "true";
    }
    const matchProp = code.match(/\bppr\s*:\s*(true|false|"[^"]*"|'[^']*')/);
    if (matchProp) {
      const val = matchProp[1].trim();
      return val !== "false" && val !== '"false"' && val !== "'false'";
    }
    return null;
  }
}

function parsePprConfig(code) {
  if (!code || typeof code !== "string") return null;
  if (!code.includes("ppr")) return null;

  if (swc && typeof swc.parseSync === "function") {
    try {
      const ast = swc.parseSync(code, { syntax: "typescript", tsx: true });
      for (const item of ast.body) {
        if (item.type === "ExportDeclaration" || item.type === "ExportNamedDeclaration") {
          const d = item.declaration;
          if (!d) continue;

          if (d.type === "FunctionDeclaration") {
            const name = d.identifier?.value || d.identifier?.name;
            if (name === "ppr") {
              for (const stmt of d.body?.stmts || []) {
                if (stmt.type === "ReturnStatement" && stmt.argument) {
                  if (stmt.argument.type === "BooleanLiteral") return Boolean(stmt.argument.value);
                  if (stmt.argument.type === "StringLiteral") return stmt.argument.value !== "false";
                  if (stmt.argument.type === "Identifier") return stmt.argument.value === "true";
                }
              }
              return true;
            }
          } else if (d.type === "VariableDeclaration") {
            for (const v of d.declarations) {
              const name = v.id?.value || v.id?.name;
              if (name === "ppr") {
                if (v.init) {
                  if (v.init.type === "BooleanLiteral") return Boolean(v.init.value);
                  if (v.init.type === "StringLiteral") return v.init.value !== "false";
                  if (v.init.type === "Identifier") return v.init.value === "true";
                  if (v.init.type === "ArrowFunctionExpression" || v.init.type === "FunctionExpression") {
                    if (v.init.body.type === "BooleanLiteral") return Boolean(v.init.body.value);
                    if (v.init.body.type === "BlockStatement") {
                      for (const s of v.init.body.stmts || []) {
                        if (s.type === "ReturnStatement" && s.argument) {
                          if (s.argument.type === "BooleanLiteral") return Boolean(s.argument.value);
                          if (s.argument.type === "StringLiteral") return s.argument.value !== "false";
                          if (s.argument.type === "Identifier") return s.argument.value === "true";
                        }
                      }
                    }
                    return true;
                  }
                  return true;
                }
                return true;
              }
            }
          }
        }
      }
      // If SWC didn't find named ppr, fall through to Babel for default export & scope analysis
    } catch (e) {
      // Fallback to Babel
    }
  }

  return parsePprConfigWithBabel(code);
}

parseExports.parsePprConfig = parsePprConfig;
parseExports.hasPpr = (code) => parsePprConfig(code) === true;
parseExports.resolveModulePpr = resolveModulePpr;

export { parseExports, parsePprConfig, resolveModulePpr };
export const hasPpr = (code) => parsePprConfig(code) === true;
export default parseExports;

