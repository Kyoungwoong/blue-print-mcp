// What changed between two analyses of a project (ADR-0018): source types, dependencies between
// namespaces with the type dependencies behind them, and rule violations by the baseline's keys
// (ADR-0016). Pure and language-neutral: it compares two graphs and two rule checks.
import type { Dependency, DependencyGraph, TypeNode } from "./graph.ts";
import { applyBaseline, type BaselineApplication, entriesOf, entryKey } from "./rules/baseline.ts";
import type { RuleCheck, RuleReport, Violation } from "./rules/engine.ts";

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A dependency between two namespaces that one side has and the other does not. */
export interface NamespaceChange {
  from: string;
  to: string;
  /** The type dependencies that make it, most references first: the current ones when it is new, the base's when it is gone. */
  dependencies: Dependency[];
}

/** A dependency between two namespaces both sides have, whose type dependencies changed. */
export interface NamespaceShift {
  from: string;
  to: string;
  added: number;
  removed: number;
}

/** The violations, compared; or why they could not be (ADR-0018: the current rules, at both points). */
export type ViolationComparison =
  | {
      /** The current check. */
      report: RuleReport;
      /** The current violations against the base's keys: `fresh` are new, `stale` the keys gone. */
      applied: BaselineApplication;
      /** The base's violations none of whose keys is left. A cycle that only shrank is not here, though some of its keys are gone. */
      gone: Violation[];
    }
  | { unavailable: "no-rules" | "current" | "base"; problem?: string };

export interface ArchitectureComparison {
  types: { added: TypeNode[]; removed: TypeNode[] };
  namespaces: { added: NamespaceChange[]; removed: NamespaceChange[]; shifted: NamespaceShift[] };
  violations: ViolationComparison;
}

/** Dependencies between source types of different namespaces, by namespace pair, each pair's sorted. */
function namespaceDependencies(graph: DependencyGraph): Map<string, { from: string; to: string; dependencies: Map<string, Dependency> }> {
  const namespaceOf = new Map<string, string>();
  for (const n of graph.nodes) if (n.origin === "source") namespaceOf.set(n.id, n.namespace);
  const pairs = new Map<string, { from: string; to: string; dependencies: Map<string, Dependency> }>();
  for (const e of graph.edges) {
    const from = namespaceOf.get(e.from);
    const to = namespaceOf.get(e.to);
    if (from === undefined || to === undefined || from === to) continue;
    const key = `${from}\u0000${to}`;
    const pair = pairs.get(key) ?? { from, to, dependencies: new Map() };
    pair.dependencies.set(`${e.from}\u0000${e.to}`, e);
    pairs.set(key, pair);
  }
  return pairs;
}

const ranked = (deps: Iterable<Dependency>) => [...deps].sort((a, b) => b.count - a.count || byString(a.from, b.from) || byString(a.to, b.to));
const byPair = (a: { from: string; to: string }, b: { from: string; to: string }) => byString(a.from, b.from) || byString(a.to, b.to);

/** The current violations against the base's keys, and the base's violations gone whole. */
function compareViolations(base: RuleReport, current: RuleReport): ViolationComparison {
  const applied = applyBaseline(current, base.violations.flatMap(entriesOf));
  const stale = new Set(applied.stale.map(entryKey));
  return { report: current, applied, gone: base.violations.filter((v) => entriesOf(v).every((e) => stale.has(entryKey(e)))) };
}

/**
 * The change from `base` to `current`. Violations are compared only when both checks ran: the
 * base's violation keys act as a baseline for the current violations (ADR-0018).
 */
export function compareArchitecture(base: DependencyGraph, current: DependencyGraph, baseCheck: RuleCheck | undefined, currentCheck: RuleCheck | undefined): ArchitectureComparison {
  const sources = (g: DependencyGraph) => new Map(g.nodes.filter((n) => n.origin === "source").map((n) => [n.id, n]));
  const before = sources(base);
  const after = sources(current);
  const types = {
    added: [...after.values()].filter((n) => !before.has(n.id)).sort((a, b) => byString(a.id, b.id)),
    removed: [...before.values()].filter((n) => !after.has(n.id)).sort((a, b) => byString(a.id, b.id)),
  };

  const was = namespaceDependencies(base);
  const now = namespaceDependencies(current);
  const added: NamespaceChange[] = [];
  const shifted: NamespaceShift[] = [];
  for (const [key, pair] of now) {
    const old = was.get(key);
    if (!old) {
      added.push({ from: pair.from, to: pair.to, dependencies: ranked(pair.dependencies.values()) });
      continue;
    }
    const plus = [...pair.dependencies.keys()].filter((k) => !old.dependencies.has(k)).length;
    const minus = [...old.dependencies.keys()].filter((k) => !pair.dependencies.has(k)).length;
    if (plus + minus > 0) shifted.push({ from: pair.from, to: pair.to, added: plus, removed: minus });
  }
  const removed = [...was].filter(([key]) => !now.has(key)).map(([, pair]) => ({ from: pair.from, to: pair.to, dependencies: ranked(pair.dependencies.values()) }));

  let violations: ViolationComparison;
  if (!currentCheck) violations = { unavailable: "no-rules" };
  else if (!currentCheck.ok) violations = { unavailable: "current", ...(currentCheck.problems[0] ? { problem: currentCheck.problems[0].message } : {}) };
  else if (!baseCheck || !baseCheck.ok) violations = { unavailable: "base", ...(baseCheck && !baseCheck.ok && baseCheck.problems[0] ? { problem: baseCheck.problems[0].message } : {}) };
  else violations = compareViolations(baseCheck.report, currentCheck.report);

  return {
    types,
    namespaces: {
      added: added.sort(byPair),
      removed: removed.sort(byPair),
      shifted: shifted.sort((a, b) => b.added + b.removed - (a.added + a.removed) || byPair(a, b)),
    },
    violations,
  };
}
