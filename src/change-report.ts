// The agent hook's analysis (ADR-0014): the root and the files changed since the last report in,
// the end-of-turn report out. Knows no agent and no hook format; the adapters in src/hook/ do.
import { computeChangeImpact } from "./core/impact.ts";
import { type HookRules, renderHookReport } from "./core/output/hook-view.ts";
import { MAX_CHANGED_FILES } from "./core/output/impact-view.ts";
import { checkRules } from "./core/rules/engine.ts";
import { MemoryFactsStore } from "./lang/java/facts-store.ts";
import { type AnalysisOptions, analyzeImpactProject, analyzeProject, loadProjectFiles, pathsInsideRoot } from "./project.ts";

/**
 * The report on the changed files, or undefined when there is nothing to say. Paths outside the
 * root are dropped; of the rest, each once, only the first MAX_CHANGED_FILES are analyzed. Rules are
 * checked on the graph both architecture tools see (tests left out, ADR-0010), which is a second
 * analysis, and only when a changed file maps to a type. The two analyses list and read the root
 * once and parse each file once (ADR-0017 6a): without a store, one lives for this report.
 */
export async function reportChanges(root: string, files: readonly string[], options: AnalysisOptions = {}): Promise<string | undefined> {
  const inside = pathsInsideRoot(root, files);
  if (inside.length === 0) return undefined;
  const taken = inside.slice(0, MAX_CHANGED_FILES);
  const shared: AnalysisOptions = { ...options, store: options.store ?? new MemoryFactsStore() };
  const project = loadProjectFiles(root, options);
  const analysis = await analyzeImpactProject(root, taken, shared, project);
  if ("outside" in analysis) return undefined;
  const impact = computeChangeImpact(analysis.graph, analysis.changed);
  if (impact.changedTypes.length === 0) return undefined;

  let rules: HookRules | undefined;
  const blueprint = analysis.blueprint;
  if (blueprint && !blueprint.ok) rules = { ok: false, problems: blueprint.problems.length };
  else if (blueprint) {
    const { graph, baseline } = await analyzeProject(root, shared, project);
    const check = checkRules(graph, blueprint.blueprint);
    rules = check.ok ? { ok: true, graph, report: check.report, ...(baseline ? { baseline } : {}) } : { ok: false, problems: check.problems.length };
  }
  return renderHookReport({ impact, ...(rules ? { rules } : {}), skipped: inside.length - taken.length });
}
