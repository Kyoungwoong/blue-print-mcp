// Robustness checks for ADR-0004: modern syntax, broken code, large input, and the failing file.
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const Parser = require("tree-sitter");
const Java = require("tree-sitter-java");
const native = new Parser();
native.setLanguage(Java);
const { Parser: WParser, Language } = await import("web-tree-sitter");
await WParser.init();
const wasm = new WParser();
wasm.setLanguage(await Language.load(require.resolve("tree-sitter-java/tree-sitter-java.wasm")));
const { parse: jpParse } = require("java-parser");

const hasErr = (n) => (typeof n.hasError === "function" ? n.hasError() : n.hasError);
const imports = (root) => root.children.filter((n) => n.type === "import_declaration").length;
const types = (root) =>
  root.children.filter((n) => /(class|interface|enum|record|annotation_type)_declaration/.test(n.type)).length;

function run(label, src) {
  const t1 = native.parse(src, undefined, { bufferSize: Math.max(src.length * 2, 32 * 1024) });
  const t2 = wasm.parse(src);
  let jp;
  try {
    jpParse(src);
    jp = "ok";
  } catch (e) {
    jp = `THROWS (${e.message.split("\n")[0].slice(0, 70)})`;
  }
  console.log(
    `${label.padEnd(34)} native: err=${hasErr(t1.rootNode)} imports=${imports(t1.rootNode)} types=${types(t1.rootNode)} | ` +
      `wasm: err=${t2.rootNode.hasError} imports=${imports(t2.rootNode)} types=${types(t2.rootNode)} | java-parser: ${jp}`,
  );
  t2.delete();
}

const header = "package a.b;\nimport java.util.List;\nimport static java.util.Map.entry;\nimport a.c.*;\n";
const modern = {
  "record": "public record Point(int x, int y) { Point { if (x < 0) throw new IllegalArgumentException(); } }",
  "sealed + permits": "public sealed interface Shape permits Circle, Square {}\nfinal class Circle implements Shape {}\nfinal class Square implements Shape {}",
  "switch pattern + guard (21)": "class S { String f(Object o) { return switch (o) { case Integer i when i > 0 -> \"pos\"; case String s -> s; default -> \"x\"; }; } }",
  "record pattern (21)": "class R { void f(Object o) { if (o instanceof Point(int x, int y)) {} } }",
  "text block": 'class T { String s = """\n  hello\n  """; }',
  "var in lambda": "class V { java.util.function.BiFunction<Integer,Integer,Integer> f = (var a, var b) -> a + b; }",
  "unnamed variable _ (22)": "class U { void f(java.util.List<String> l) { for (String _ : l) {} } }",
};
console.log("--- modern syntax (file = header + snippet)");
for (const [k, v] of Object.entries(modern)) run(k, header + v);

console.log("--- broken code (what an agent leaves mid-edit)");
const good = header + "public class Svc {\n  private final Repo repo;\n  public void a() { repo.save(); }\n  public void b() { }\n}\n";
run("valid", good);
run("missing closing brace", good.replace(/}\n$/, ""));
run("half-written method", good.replace("public void b() { }", "public void b() { if (x"));
run("garbage line in body", good.replace("public void b() { }", "@@@ !!! ###"));
run("broken import line", good.replace("import a.c.*;", "import a.c."));

console.log("--- large input (64 KiB, 256 KiB)");
const big = (n) => header + "public class Big {\n" + Array.from({ length: n }, (_, i) => `  int f${i}() { return ${i}; }`).join("\n") + "\n}\n";
for (const n of [2200, 9000]) {
  const src = big(n);
  try {
    native.parse(src);
    console.log(`native parse(${(src.length / 1024).toFixed(0)} KiB) without bufferSize: ok`);
  } catch (e) {
    console.log(`native parse(${(src.length / 1024).toFixed(0)} KiB) without bufferSize: THROWS ${e.message}`);
  }
  run(`big ${(src.length / 1024).toFixed(0)} KiB (with bufferSize)`, src);
}

// find the file java-parser rejected in project C (report the construct, not the code)
const dir = process.argv[2];
if (dir) {
  const SKIP = new Set(["build", "out", "target", "node_modules", ".gradle", ".git", ".idea", "bin"]);
  const walk = (d, acc = []) => {
    for (const e of readdirSync(d, { withFileTypes: true }))
      e.isDirectory() ? !SKIP.has(e.name) && walk(join(d, e.name), acc) : e.name.endsWith(".java") && acc.push(join(d, e.name));
    return acc;
  };
  for (const f of walk(dir)) {
    const src = readFileSync(f, "utf8");
    try {
      jpParse(src);
    } catch (e) {
      const t = native.parse(src, undefined, { bufferSize: src.length * 2 + 32768 });
      // Line and column only: the message itself can quote identifiers from private code (ADR-0005).
      const at = e.message.match(/line: (\d+|NaN), column: (\d+|NaN)/);
      console.log(`--- java-parser rejected a file (tree-sitter err=${hasErr(t.rootNode)}) at line ${at?.[1] ?? "?"}, column ${at?.[2] ?? "?"}`);
    }
  }
}
