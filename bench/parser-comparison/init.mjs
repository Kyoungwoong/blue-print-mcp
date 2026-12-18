import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
const require = createRequire(import.meta.url);
const which = process.argv[2];
const t0 = performance.now();
if (which === "native") { const P = require("tree-sitter"); const p = new P(); p.setLanguage(require("tree-sitter-java")); p.parse("class A{}"); }
else if (which === "wasm") { const { Parser, Language } = await import("web-tree-sitter"); await Parser.init(); const p = new Parser(); p.setLanguage(await Language.load(require.resolve("tree-sitter-java/tree-sitter-java.wasm"))); p.parse("class A{}").delete(); }
else { require("java-parser").parse("class A{}"); }
console.log((performance.now() - t0).toFixed(0));
