// Parser benchmark for ADR-0004. Usage: node bench.mjs <projectDir>...
// Projects are reported as A, B, C... (no names). Measures parse time, syntax-error files,
// and import extraction agreement with a regex baseline.
import { createRequire } from "node:module";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const require = createRequire(import.meta.url);
const SKIP = new Set(["build", "out", "target", "node_modules", ".gradle", ".git", ".idea", "bin"]);

function javaFiles(dir, acc = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP.has(e.name)) javaFiles(join(dir, e.name), acc);
    } else if (e.name.endsWith(".java")) acc.push(join(dir, e.name));
  }
  return acc;
}

const IMPORT_RE = /^\s*import\s+(static\s+)?([\w.]+?)(\s*\.\s*\*)?\s*;/gm;
function regexImports(src) {
  return [...src.matchAll(IMPORT_RE)].map((m) => `${m[1] ? "static " : ""}${m[2]}${m[3] ? ".*" : ""}`);
}

// ---- tree-sitter (shared extraction for native + wasm) ----
function tsImports(root) {
  const out = [];
  for (const n of root.children) {
    if (n.type !== "import_declaration") continue;
    let name = "", isStatic = false, star = false;
    for (const c of n.children) {
      if (c.type === "static") isStatic = true;
      else if (c.type === "asterisk") star = true;
      else if (c.type === "scoped_identifier" || c.type === "identifier") name = c.text;
    }
    out.push(`${isStatic ? "static " : ""}${name.replace(/\s+/g, "")}${star ? ".*" : ""}`);
  }
  return out;
}
const hasErr = (n) => (typeof n.hasError === "function" ? n.hasError() : n.hasError);

function nativeParser() {
  const Parser = require("tree-sitter");
  const Java = require("tree-sitter-java");
  const p = new Parser();
  p.setLanguage(Java);
  return (src) => {
    // node-tree-sitter 0.21 needs bufferSize for large inputs
    const tree = p.parse(src, undefined, { bufferSize: Math.max(src.length * 2, 32 * 1024) });
    return { error: hasErr(tree.rootNode), imports: tsImports(tree.rootNode) };
  };
}

async function wasmParser() {
  const { Parser, Language } = await import("web-tree-sitter");
  await Parser.init();
  const lang = await Language.load(require.resolve("tree-sitter-java/tree-sitter-java.wasm"));
  const p = new Parser();
  p.setLanguage(lang);
  return (src) => {
    const tree = p.parse(src);
    const r = { error: tree.rootNode.hasError, imports: tsImports(tree.rootNode) };
    tree.delete();
    return r;
  };
}

// ---- java-parser (Chevrotain CST) ----
function tokensOf(node, acc = []) {
  if (node.image !== undefined) acc.push(node);
  else for (const list of Object.values(node.children ?? {})) for (const c of list) tokensOf(c, acc);
  return acc;
}
function javaParserParser() {
  const { parse } = require("java-parser");
  return (src) => {
    let cst;
    try {
      cst = parse(src);
    } catch {
      return { error: true, imports: [] };
    }
    const unit = cst.children.ordinaryCompilationUnit?.[0] ?? cst.children.modularCompilationUnit?.[0];
    const imports = (unit?.children.importDeclaration ?? []).map((d) => {
      const toks = tokensOf(d).sort((a, b) => a.startOffset - b.startOffset).map((t) => t.image);
      const isStatic = toks[1] === "static";
      const body = toks.filter((t) => !["import", "static", ";"].includes(t)).join("");
      return `${isStatic ? "static " : ""}${body}`;
    });
    return { error: false, imports };
  };
}

function sameMultiset(a, b) {
  if (a.length !== b.length) return false;
  const x = [...a].sort(), y = [...b].sort();
  return x.every((v, i) => v === y[i]);
}

async function main() {
  const parsers = {};
  for (const [name, make] of [["tree-sitter (native)", nativeParser], ["web-tree-sitter (wasm)", wasmParser], ["java-parser", javaParserParser]]) {
    const t0 = performance.now();
    try {
      parsers[name] = { fn: await make(), initMs: performance.now() - t0 };
    } catch (e) {
      console.log(`${name}: INIT FAILED: ${e.message.split("\n")[0]}`);
    }
  }

  const projects = process.argv.slice(2);
  projects.forEach((dir, i) => {
    const label = String.fromCharCode(65 + i);
    const files = javaFiles(dir);
    const sources = files.map((f) => readFileSync(f, "utf8"));
    const bytes = sources.reduce((s, x) => s + Buffer.byteLength(x), 0);
    const largest = Math.max(...sources.map((s) => s.length));
    const baseline = sources.map(regexImports);
    const totalImports = baseline.reduce((s, x) => s + x.length, 0);
    console.log(`\n=== project ${label}: ${files.length} files, ${(bytes / 1024).toFixed(0)} KiB, largest ${(largest / 1024).toFixed(1)} KiB, ${totalImports} imports (regex) ===`);

    for (const [name, { fn, initMs }] of Object.entries(parsers)) {
      // warm-up on the first 20 files, then timed full pass x3, report median
      sources.slice(0, 20).forEach((s) => { try { fn(s); } catch {} });
      const runs = [];
      let result;
      for (let r = 0; r < 3; r++) {
        const t0 = performance.now();
        result = sources.map((s) => {
          try { return fn(s); } catch (e) { return { error: true, imports: [], crash: e.message.split("\n")[0] }; }
        });
        runs.push(performance.now() - t0);
      }
      runs.sort((a, b) => a - b);
      const errors = result.filter((r) => r.error).length;
      const crashes = result.filter((r) => r.crash);
      const mismatch = result.filter((r, k) => !r.error && !sameMultiset(r.imports, baseline[k])).length;
      console.log(
        `${name.padEnd(24)} init ${initMs.toFixed(0).padStart(5)}ms | parse ${runs[1].toFixed(0).padStart(6)}ms (${(runs[1] / files.length).toFixed(2)} ms/file) | error files ${errors} | crashes ${crashes.length}${crashes[0] ? ` (${crashes[0].crash})` : ""} | import mismatch ${mismatch}`,
      );
    }
  });
}

main();
