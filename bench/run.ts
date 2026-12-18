// Local benchmark on real projects (ADR-0005, layer 2). Usage: npm run bench [-- --details]
//
// Targets come from bench/projects.local.json (gitignored), never from the repository:
//   { "projects": ["../some-java-project", "/abs/path/other"] }
// Output names projects A, B, C... only. `--details` also prints the most frequent unresolved
// names, which are class names from private code: for local debugging, not for documents.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { analyzeJavaSources, collectJavaSources, namespaceCycles, typeCycles } from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const config = resolve(here, "projects.local.json");
if (!existsSync(config)) {
  console.error(`No ${config}. Copy bench/projects.example.json and list your local Java projects.`);
  process.exit(1);
}
const { projects } = JSON.parse(readFileSync(config, "utf8")) as { projects: string[] };
const details = process.argv.includes("--details");
const pct = (n: number, d: number) => (d === 0 ? "-" : `${((100 * n) / d).toFixed(1)}%`);

for (const [i, dir] of projects.entries()) {
  const label = String.fromCharCode(65 + i);
  const sources = collectJavaSources(resolve(here, "..", dir));
  const kib = sources.reduce((sum, s) => sum + Buffer.byteLength(s.content), 0) / 1024;
  const t0 = performance.now();
  const graph = await analyzeJavaSources(sources);
  const ms = performance.now() - t0;
  const types = typeCycles(graph);
  const packages = namespaceCycles(graph);
  const r = graph.stats.references;

  console.log(`\n=== project ${label}: ${graph.stats.files} files, ${kib.toFixed(0)} KiB ===`);
  console.log(`analysis          ${ms.toFixed(0)} ms (${(ms / Math.max(1, graph.stats.files)).toFixed(2)} ms/file)`);
  console.log(`syntax errors     ${graph.stats.filesWithSyntaxErrors} files`);
  console.log(`nodes             ${graph.stats.sourceTypes} source, ${graph.stats.externalTypes} external; ${graph.stats.edges} edges`);
  console.log(
    `references        ${r.total}: source ${pct(r.resolvedSource, r.total)}, external ${pct(r.resolvedExternal, r.total)}, ` +
      `unresolved ${pct(r.unresolved, r.total)}, ambiguous ${pct(r.ambiguous, r.total)}, external-candidate ${pct(r.externalCandidate, r.total)}`,
  );
  console.log(`duplicate types   ${graph.diagnostics.filter((d) => d.code === "duplicate-type").length}`);
  console.log(`type cycles       ${types.length} (largest ${types[0]?.members.length ?? 0} types)`);
  console.log(`package cycles    ${packages.length} (largest ${packages[0]?.members.length ?? 0} packages)`);
  if (details) {
    const counts = new Map<string, number>();
    for (const d of graph.diagnostics) if (d.code === "unresolved") counts.set(d.name ?? "?", (counts.get(d.name ?? "?") ?? 0) + d.count);
    const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 15);
    console.log(`top unresolved    ${top.map(([n, c]) => `${n}(${c})`).join(" ")}`);
  }
}
