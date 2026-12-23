// Rule evaluation over a DependencyGraph (ADR-0003, ADR-0009, ADR-0021). Language-neutral: it sees
// namespaces, simple names and markers, never Java syntax. The result is sorted data; text is
// the output layer's job (ADR-0007).
import { findCycles } from "../cycles.ts";
import type { Dependency, DependencyGraph, SourceLocation, TypeNode } from "../graph.ts";
import type { Blueprint, ConfigProblem, CycleLevel, Endpoint, IgnoreEntry, NamedSelector, Rule, Selector } from "./config.ts";
import { UNASSIGNED_RULE } from "./config.ts";
import { nameMatcher, namespaceMatcher } from "./pattern.ts";

export type Axis = "layer" | "module";
export type ReportedSeverity = "error" | "warning";

interface ViolationBase {
  /** A rule id, or "unassigned-class". */
  rule: string;
  severity: ReportedSeverity;
}

/** A dependency a rule does not allow. */
export interface DependencyViolation extends ViolationBase {
  kind: "layer" | "module" | "not-exposed" | "forbidden";
  from: string;
  to: string;
  /** Layer or module names (layer, module, not-exposed), or namespaces (forbidden). */
  fromGroup: string;
  toGroup: string;
  /** The fix direction: allowed layers or modules, or exposed package patterns (not-exposed). */
  allowed: string[];
  dependency: Dependency;
}

export interface CycleEdge {
  from: string;
  to: string;
  /** Type-level edges behind this edge (1 at class level). */
  typeEdges: number;
  count: number;
  /** Class level only: where the references are. */
  locations?: SourceLocation[];
}

export interface CycleViolation extends ViolationBase {
  kind: "cycle";
  level: CycleLevel;
  /** Sorted members: type ids, namespaces or module names. */
  members: string[];
  /** One concrete cycle through the first member: [a, b, a]. */
  example: string[];
  edges: CycleEdge[];
  /** Sorted packages the cycle spans: of its types, its packages, or every class of its modules. */
  namespaces: string[];
  /** Source types at either end of the type edges inside the cycle (ADR-0007 priority, ADR-0010). */
  sourceTypes: number;
}

export interface UnassignedViolation extends ViolationBase {
  kind: "unassigned";
  axis: Axis;
  type: string;
  namespace: string;
}

export type Violation = DependencyViolation | CycleViolation | UnassignedViolation;

export interface AxisCoverage {
  assigned: number;
  unassigned: number;
}

export interface RuleSummary {
  id: string;
  type: Rule["type"] | "unassigned";
  severity: ReportedSeverity | "off";
  reason?: string;
}

/**
 * A layer, a module, or a selector written in a forbidden rule's `from` that matches no class in
 * scope, so the rules using it have nothing to check there (ADR-0021). Maybe a mistake, maybe a
 * package yet to be written: said, not judged.
 */
export interface UnmatchedSelector {
  kind: "layer" | "module" | "from";
  /** The layer or module, or the id of the forbidden rule. */
  name: string;
  selector: Selector;
  /** Where the layer or module is declared, or where the rule starts. */
  line: number;
  /** The rules using it that are switched on, in declaration order. Never empty. */
  rules: string[];
}

export interface RuleReport {
  /** Ordered: severity, then rule declaration order (unassigned-class last), then subject. */
  violations: Violation[];
  /** Declared rules in order, then unassigned-class when an axis exists. */
  rules: RuleSummary[];
  /** Source types the rules apply to (inside basePackage), and those outside it. */
  scope: { inScope: number; outOfScope: number };
  coverage: { layer?: AxisCoverage; module?: AxisCoverage };
  /** Violations silenced by ignore entries. */
  suppressed: number;
  /** Ignore entries that silenced nothing: they may hide the next real violation. */
  staleIgnores: IgnoreEntry[];
  /** Layers, then modules, then `from` selectors, each in declaration order. */
  unmatchedSelectors: UnmatchedSelector[];
}

export type RuleCheck = { ok: true; report: RuleReport } | { ok: false; problems: ConfigProblem[] };

export interface CheckOptions {
  /**
   * Do not call a basePackage that holds no source type a problem. For a comparison (ADR-0018,
   * ADR-0021): at the base the package may not have existed yet, and at either point its classes may
   * sit in a submodule, which is not compared.
   */
  allowEmptyBasePackage?: boolean;
}

/** Classes shown per overlap, and packages for an empty basePackage, in a configuration error; the rest are counted. */
const PROBLEM_EXAMPLES = 3;

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const firstFew = (items: readonly string[]) =>
  items.slice(0, PROBLEM_EXAMPLES).join(", ") + (items.length > PROBLEM_EXAMPLES ? ` and ${items.length - PROBLEM_EXAMPLES} more` : "");

function selectorMatcher(selector: Selector): (node: TypeNode) => boolean {
  const packages = selector.packages.map(namespaceMatcher);
  const names = selector.classNames.map(nameMatcher);
  const annotations = selector.annotations;
  return (node) =>
    packages.some((m) => m(node.namespace)) ||
    names.some((m) => m(node.name)) ||
    annotations.some((a) => (node.markers ?? []).some((marker) => (a.includes(".") ? marker === a : marker.slice(marker.lastIndexOf(".") + 1) === a)));
}

interface AxisMapping {
  of: Map<string, string>;
  unassigned: TypeNode[];
}

function assign(axis: Axis, declared: readonly NamedSelector[], nodes: readonly TypeNode[], problems: ConfigProblem[]): AxisMapping | undefined {
  if (declared.length === 0) return undefined;
  const matchers = declared.map((d) => ({ name: d.name, line: d.line, match: selectorMatcher(d.selector) }));
  const of = new Map<string, string>();
  const unassigned: TypeNode[] = [];
  const overlaps = new Map<string, { names: string[]; line: number; types: string[] }>();
  for (const node of nodes) {
    const hits = matchers.filter((m) => m.match(node));
    if (hits.length === 1) of.set(node.id, hits[0]!.name);
    else if (hits.length === 0) unassigned.push(node);
    else {
      const key = hits.map((h) => h.name).join("\u0000");
      const overlap = overlaps.get(key) ?? { names: hits.map((h) => h.name), line: hits[0]!.line, types: [] };
      overlap.types.push(node.id);
      overlaps.set(key, overlap);
    }
  }
  for (const { names, line, types } of overlaps.values()) {
    const shown = firstFew(types);
    problems.push({
      line,
      path: axis === "layer" ? "layers" : "modules",
      message: `${types.length} ${types.length === 1 ? "class matches" : "classes match"} more than one ${axis} (${names.join(", ")}): ${shown}. Narrow the selectors so each class matches one ${axis}.`,
    });
  }
  return { of, unassigned };
}

/** A basePackage around no source type leaves every rule without a class to check (ADR-0021). */
function emptyBasePackage(basePackage: string, sources: readonly TypeNode[]): ConfigProblem {
  const namespaces = [...new Set(sources.map((n) => n.namespace))].sort(byString).map((ns) => ns || "(default)");
  return {
    path: "project.basePackage",
    message:
      `"${basePackage}" holds none of the ${sources.length} source ${sources.length === 1 ? "type" : "types"}, so no rule would check anything. ` +
      `Set it to a package that holds them, or remove it. Source packages: ${firstFew(namespaces)}.`,
  };
}

/** Whether a rule judges by this layer or module. A layers or modules rule judges every declared one, in `allow` or not. */
function usesGroup(rule: Rule, axis: Axis, name: string): boolean {
  switch (rule.type) {
    case "layers":
      return axis === "layer";
    case "modules":
      return axis === "module";
    case "no-cycles":
      return axis === "module" && rule.level === "module";
    case "forbidden":
      return [rule.from, rule.to].some((end) => (axis === "layer" ? "layer" in end && end.layer === name : "module" in end && end.module === name));
  }
}

/**
 * The selectors that match no class of `scoped` though a rule that is on uses them (ADR-0021).
 * A selector in a forbidden rule's `to` is left out: matching nothing is what the rule asks for.
 * Unassigned classes are no use of a layer: an empty one means more of them are reported.
 */
function unmatchedSelectors(blueprint: Blueprint, scoped: readonly TypeNode[], layers: AxisMapping | undefined, modules: AxisMapping | undefined): UnmatchedSelector[] {
  if (scoped.length === 0) return [];
  const active = blueprint.rules.filter((r) => r.severity !== "off");
  const out: UnmatchedSelector[] = [];
  for (const [kind, declared, mapping] of [["layer", blueprint.layers, layers], ["module", blueprint.modules, modules]] as const) {
    const matched = new Set(mapping?.of.values());
    for (const { name, selector, line } of declared) {
      if (matched.has(name)) continue;
      const rules = active.filter((r) => usesGroup(r, kind, name)).map((r) => r.id);
      if (rules.length > 0) out.push({ kind, name, selector, line, rules });
    }
  }
  for (const rule of active) {
    if (rule.type !== "forbidden" || !("selector" in rule.from)) continue;
    const { selector } = rule.from;
    if (!scoped.some(selectorMatcher(selector))) out.push({ kind: "from", name: rule.id, selector, line: rule.line, rules: [rule.id] });
  }
  return out;
}

/** Evaluate the rules of `blueprint` on `graph`. Overlapping selectors and an empty basePackage are configuration errors. */
export function checkRules(graph: DependencyGraph, blueprint: Blueprint, options: CheckOptions = {}): RuleCheck {
  const sources = graph.nodes.filter((n) => n.origin === "source");
  const inBase = blueprint.project.basePackage === undefined ? () => true : namespaceMatcher(`${blueprint.project.basePackage}..`);
  const scoped = sources.filter((n) => inBase(n.namespace));
  if (blueprint.project.basePackage !== undefined && sources.length > 0 && scoped.length === 0 && !options.allowEmptyBasePackage) {
    return { ok: false, problems: [emptyBasePackage(blueprint.project.basePackage, sources)] };
  }
  const inScope = new Set(scoped.map((n) => n.id));
  const nodeOf = new Map(graph.nodes.map((n) => [n.id, n]));

  const problems: ConfigProblem[] = [];
  const layers = assign("layer", blueprint.layers, scoped, problems);
  const modules = assign("module", blueprint.modules, scoped, problems);
  if (problems.length > 0) return { ok: false, problems: problems.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || byString(a.message, b.message)) };

  const endpointMatcher = (endpoint: Endpoint): ((node: TypeNode) => boolean) => {
    if ("layer" in endpoint) return (n) => layers?.of.get(n.id) === endpoint.layer;
    if ("module" in endpoint) return (n) => modules?.of.get(n.id) === endpoint.module;
    return selectorMatcher(endpoint.selector);
  };

  const violations: Violation[] = [];
  const order = new Map(blueprint.rules.map((r, i) => [r.id, i]));
  for (const rule of blueprint.rules) {
    if (rule.severity === "off") continue;
    const severity = rule.severity;
    const base = { rule: rule.id, severity };
    switch (rule.type) {
      case "layers":
      case "modules": {
        const mapping = rule.type === "layers" ? layers : modules;
        if (!mapping) break;
        const expose = rule.type === "modules" ? rule.expose.map(namespaceMatcher) : [];
        for (const edge of graph.edges) {
          const from = mapping.of.get(edge.from);
          const to = mapping.of.get(edge.to);
          if (from === undefined || to === undefined || from === to) continue;
          const allowed = rule.allow.get(from) ?? [];
          if (!allowed.includes(to)) {
            violations.push({ ...base, kind: rule.type === "layers" ? "layer" : "module", from: edge.from, to: edge.to, fromGroup: from, toGroup: to, allowed, dependency: edge });
          } else if (rule.type === "modules" && expose.length > 0 && !expose.some((m) => m(nodeOf.get(edge.to)!.namespace))) {
            violations.push({ ...base, kind: "not-exposed", from: edge.from, to: edge.to, fromGroup: from, toGroup: to, allowed: rule.expose, dependency: edge });
          }
        }
        break;
      }
      case "forbidden": {
        const from = endpointMatcher(rule.from);
        const to = endpointMatcher(rule.to);
        for (const edge of graph.edges) {
          if (!inScope.has(edge.from)) continue;
          const source = nodeOf.get(edge.from)!;
          const target = nodeOf.get(edge.to)!;
          if (from(source) && to(target)) {
            violations.push({ ...base, kind: "forbidden", from: edge.from, to: edge.to, fromGroup: source.namespace, toGroup: target.namespace, allowed: [], dependency: edge });
          }
        }
        break;
      }
      case "no-cycles": {
        violations.push(...cycles(rule.level, graph, inScope, modules, nodeOf).map((c) => ({ ...base, kind: "cycle" as const, level: rule.level, ...c })));
        break;
      }
    }
  }

  const unassignedSeverity = blueprint.unassigned;
  if (unassignedSeverity !== "off") {
    for (const [axis, mapping] of [["layer", layers], ["module", modules]] as const) {
      for (const node of mapping?.unassigned ?? []) {
        violations.push({ rule: UNASSIGNED_RULE, severity: unassignedSeverity, kind: "unassigned", axis, type: node.id, namespace: node.namespace });
      }
    }
  }

  // Exceptions (ADR-0009): match by package; a cycle needs every member inside `from`. The loader
  // rejects `to` on exceptions for cycles and unassigned classes, which have no target.
  const hits = new Map<IgnoreEntry, number>(blueprint.ignore.map((e) => [e, 0]));
  const ignoreMatchers = blueprint.ignore.map((entry) => ({
    entry,
    from: entry.from === undefined ? () => true : namespaceMatcher(entry.from),
    to: entry.to === undefined ? () => true : namespaceMatcher(entry.to),
  }));
  const silenced = (v: Violation) =>
    ignoreMatchers.find(({ entry, from, to }) => {
      if (entry.rule !== v.rule) return false;
      switch (v.kind) {
        case "unassigned":
          return from(v.namespace);
        case "cycle":
          return v.namespaces.every((ns) => from(ns));
        default:
          return from(nodeOf.get(v.from)!.namespace) && to(nodeOf.get(v.to)!.namespace);
      }
    })?.entry;
  const kept: Violation[] = [];
  let suppressed = 0;
  for (const v of violations) {
    const entry = silenced(v);
    if (entry) {
      suppressed++;
      hits.set(entry, hits.get(entry)! + 1);
    } else kept.push(v);
  }

  const severityOf = (id: string) => (id === UNASSIGNED_RULE ? unassignedSeverity : blueprint.rules.find((r) => r.id === id)?.severity);
  const rank = (v: Violation) => (v.rule === UNASSIGNED_RULE ? blueprint.rules.length : order.get(v.rule)!);
  const subject = (v: Violation) =>
    v.kind === "cycle" ? v.members.join("\u0000") : v.kind === "unassigned" ? `${v.axis}\u0000${v.type}` : `${v.from}\u0000${v.to}`;
  kept.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) || rank(a) - rank(b) || byString(subject(a), subject(b)));

  const rules: RuleSummary[] = blueprint.rules.map((r) => ({ id: r.id, type: r.type, severity: r.severity, ...(r.reason !== undefined ? { reason: r.reason } : {}) }));
  if (layers || modules) rules.push({ id: UNASSIGNED_RULE, type: "unassigned", severity: unassignedSeverity });
  const coverage: RuleReport["coverage"] = {};
  if (layers) coverage.layer = { assigned: layers.of.size, unassigned: layers.unassigned.length };
  if (modules) coverage.module = { assigned: modules.of.size, unassigned: modules.unassigned.length };

  return {
    ok: true,
    report: {
      violations: kept,
      rules,
      scope: { inScope: scoped.length, outOfScope: sources.length - scoped.length },
      coverage,
      suppressed,
      // An exception for a rule that is off waits for the rule to come back; it is not stale.
      staleIgnores: blueprint.ignore.filter((e) => hits.get(e) === 0 && severityOf(e.rule) !== "off"),
      unmatchedSelectors: unmatchedSelectors(blueprint, scoped, layers, modules),
    },
  };
}

type CycleBody = Pick<CycleViolation, "members" | "example" | "edges" | "namespaces" | "sourceTypes">;

function cycles(level: CycleLevel, graph: DependencyGraph, inScope: ReadonlySet<string>, modules: AxisMapping | undefined, nodeOf: ReadonlyMap<string, TypeNode>): CycleBody[] {
  const typeEdges = graph.edges.filter((e) => inScope.has(e.from) && inScope.has(e.to));
  const sorted = (values: Iterable<string>) => [...new Set(values)].sort(byString);
  if (level === "class") {
    return findCycles([...inScope].sort(byString), typeEdges).map((c) => {
      const members = new Set(c.members);
      const edges = typeEdges
        .filter((e) => members.has(e.from) && members.has(e.to))
        .map((e) => ({ from: e.from, to: e.to, typeEdges: 1, count: e.count, locations: e.locations }));
      return { members: c.members, example: c.example, edges, namespaces: sorted(c.members.map((m) => nodeOf.get(m)!.namespace)), sourceTypes: c.members.length };
    });
  }
  const groupOf =
    level === "package" ? (id: string) => nodeOf.get(id)!.namespace : (id: string) => modules?.of.get(id);
  const grouped = new Map<string, CycleEdge>();
  const groups = new Set<string>();
  // A module stands for the packages of its classes in scope.
  const namespacesOf = new Map<string, Set<string>>();
  for (const id of inScope) {
    const g = groupOf(id);
    if (g === undefined) continue;
    groups.add(g);
    let namespaces = namespacesOf.get(g);
    if (!namespaces) namespacesOf.set(g, (namespaces = new Set()));
    namespaces.add(nodeOf.get(id)!.namespace);
  }
  for (const e of typeEdges) {
    const from = groupOf(e.from);
    const to = groupOf(e.to);
    if (from === undefined || to === undefined || from === to) continue;
    const key = `${from}\u0000${to}`;
    const edge = grouped.get(key) ?? { from, to, typeEdges: 0, count: 0 };
    edge.typeEdges++;
    edge.count += e.count;
    grouped.set(key, edge);
  }
  const all = [...grouped.values()].sort((a, b) => byString(a.from, b.from) || byString(a.to, b.to));
  return findCycles([...groups].sort(byString), all).map((c) => {
    const members = new Set(c.members);
    const ends = new Set<string>();
    for (const e of typeEdges) {
      const from = groupOf(e.from);
      const to = groupOf(e.to);
      if (from !== undefined && to !== undefined && from !== to && members.has(from) && members.has(to)) ends.add(e.from).add(e.to);
    }
    return {
      members: c.members,
      example: c.example,
      edges: all.filter((e) => members.has(e.from) && members.has(e.to)),
      namespaces: sorted(c.members.flatMap((m) => [...(namespacesOf.get(m) ?? [])])),
      sourceTypes: ends.size,
    };
  });
}
