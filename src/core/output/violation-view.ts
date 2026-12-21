// detect_architecture_violation as text (ADR-0007, ADR-0010): the rule engine's report grouped by
// rule, then by what the fix is about (a layer or module pair, a package pair, a cycle, a package of
// unassigned classes), then one violating edge, cycle edge or class per item.
import type { DependencyGraph } from "../graph.ts";
import type { Blueprint, ConfigProblem, IgnoreEntry } from "../rules/config.ts";
import { UNASSIGNED_RULE } from "../rules/config.ts";
import { checkRules, type CycleViolation, type DependencyViolation, type RuleReport, type UnassignedViolation, type Violation } from "../rules/engine.ts";
import { namespaceMatcher, namespacePatternError } from "../rules/pattern.ts";
import {
  byList,
  byString,
  commonPrefix,
  diagnosticCountLine,
  edgeItem,
  incompleteness,
  invalidParameter,
  local,
  plural,
  type QueryCodec,
  quote,
  resolveQuery,
  show,
} from "./common.ts";
import { canonicalParams, MAX_PARAMS_BYTES, paramsBytes } from "./cursor.ts";
import { budgetError, DEFAULT_BUDGET, type OutputDocument, type OutputGroup, type OutputItem, type OutputResult, type OutputSection, renderDocument, renderError } from "./render.ts";
import { clip } from "./text.ts";

export type SeverityFilter = "error" | "warning";
const SEVERITIES: readonly SeverityFilter[] = ["error", "warning"];

export interface ViolationQuery {
  /** Only these rule ids ("unassigned-class" included). Empty means all. */
  rules?: readonly string[];
  /** Only this severity. */
  severity?: SeverityFilter;
  /** ADR-0003 package patterns ("" is the default package): by the package of the side to fix. */
  namespaces?: readonly string[];
}

export interface ViolationOutputOptions {
  query?: ViolationQuery;
  budget?: number;
  cursor?: string;
}

interface EffectiveQuery {
  rules: string[];
  severity: SeverityFilter | "all";
  namespaces: string[];
}

/** The blueprint file, as problems name it. */
const FILE = "blueprint.yml";
/** Allowed targets listed in a section head before "and N more" (ADR-0007: "외 N개"). */
const MAX_ALLOWED_SHOWN = 8;
const REASON_LIMIT = 300;
const CLASSES = (n: number) => plural(n, "class", "classes");

const isList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

function validate(query: ViolationQuery): OutputResult | undefined {
  if (query.rules !== undefined && !isList(query.rules)) {
    return invalidParameter("rules must be a list of rule ids.", 'Call again with rules like ["layer-direction"], or omit it.');
  }
  if (query.severity !== undefined && !SEVERITIES.includes(query.severity)) {
    return invalidParameter(`severity must be one of ${SEVERITIES.join(", ")}, got ${quote(String(query.severity))}.`, "Call again with a valid severity, or omit it for both.");
  }
  if (query.namespaces !== undefined && !isList(query.namespaces)) {
    return invalidParameter("namespaces must be a list of package patterns.", 'Call again with namespaces like ["com.shop.order.."], or omit it.');
  }
  for (const pattern of query.namespaces ?? []) {
    const error = pattern === "" ? undefined : namespacePatternError(pattern);
    if (error) return invalidParameter(`namespaces has an invalid pattern ${quote(pattern)}: it ${error}.`, 'Call again with package patterns like "com.shop.order.." ("" is the default package).');
  }
  return undefined;
}

const normalize = (query: ViolationQuery): EffectiveQuery => ({
  rules: [...new Set(query.rules ?? [])].sort(byString),
  severity: query.severity ?? "all",
  namespaces: [...new Set(query.namespaces ?? [])].sort(byString),
});
// "all" is the default, not a value the tool takes: left out, so a cursor's parameters validate like explicit ones.
const serialize = (q: EffectiveQuery) =>
  canonicalParams({ namespaces: q.namespaces, rules: q.rules, ...(q.severity !== "all" ? { severity: q.severity } : {}) });

const CODEC: QueryCodec<ViolationQuery, EffectiveQuery> = {
  validate,
  normalize,
  serialize,
  conflicts: (query, explicit, stored) =>
    (query.rules !== undefined && byList(explicit.rules, stored.rules) !== 0) ||
    (query.severity !== undefined && explicit.severity !== stored.severity) ||
    (query.namespaces !== undefined && byList(explicit.namespaces, stored.namespaces) !== 0),
  names: "rules, severity and namespaces",
  shorten: "fewer rules or namespaces",
};

/** Only the parameters that differ from `current`, written the way the tool takes them. */
function narrowing(current: EffectiveQuery, target: EffectiveQuery): string | undefined {
  if (paramsBytes(serialize(target)) > MAX_PARAMS_BYTES) return undefined;
  const parts: string[] = [];
  if (byList(current.rules, target.rules) !== 0) parts.push(`rules=${JSON.stringify(target.rules)}`);
  if (current.severity !== target.severity) parts.push(`severity=${quote(target.severity)}`);
  if (byList(current.namespaces, target.namespaces) !== 0) parts.push(`namespaces=${JSON.stringify(target.namespaces)}`);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

const namespaceFilter = (patterns: readonly string[]) => {
  const matchers = patterns.map((p) => (p === "" ? (ns: string) => ns === "" : namespaceMatcher(p)));
  return (namespace: string) => matchers.some((m) => m(namespace));
};

const allowedList = (allowed: readonly string[]) =>
  allowed.length === 0
    ? "none"
    : allowed.slice(0, MAX_ALLOWED_SHOWN).join(", ") + (allowed.length > MAX_ALLOWED_SHOWN ? `, and ${allowed.length - MAX_ALLOWED_SHOWN} more` : "");

const reasonSuffix = (reason: string | undefined) => (reason ? ` ${clip(reason, REASON_LIMIT)}` : "");

interface RankedGroup {
  group: OutputGroup;
  rule: string;
  severity: number;
  unassigned: boolean;
  /** Related source types (declared rules) or classes (unassigned axes). */
  weight: number;
  /** Declaration order, or the axis (layer before module). */
  tie: number;
}

function dependencySections(violations: readonly DependencyViolation[], nodeOf: ReadonlyMap<string, { namespace: string }>): OutputSection[] {
  const bySection = new Map<string, { head: string; items: { v: DependencyViolation; item: OutputItem }[] }>();
  for (const v of violations) {
    let key: string;
    let head: string;
    let item: OutputItem;
    if (v.kind === "forbidden") {
      key = `${v.fromGroup}\u0000${v.toGroup}`;
      head = `${show(v.fromGroup)} -> ${show(v.toGroup)}`;
      item = edgeItem(v.dependency, local(v.from, nodeOf.get(v.from)!.namespace), local(v.to, nodeOf.get(v.to)!.namespace));
    } else {
      key = `${v.kind}\u0000${v.fromGroup}\u0000${v.toGroup}`;
      head =
        v.kind === "not-exposed"
          ? `${v.fromGroup} -> ${v.toGroup}: not exposed (use packages: ${allowedList(v.allowed)})`
          : `${v.fromGroup} -> ${v.toGroup} (allowed: ${allowedList(v.allowed)})`;
      item = edgeItem(v.dependency, v.from, v.to);
    }
    const section = bySection.get(key) ?? { head, items: [] };
    section.items.push({ v, item });
    bySection.set(key, section);
  }
  return [...bySection.values()]
    .sort((a, b) => b.items.length - a.items.length || byString(a.head, b.head))
    .map((s) => ({ head: s.head, items: s.items.sort((a, b) => byString(a.v.from, b.v.from) || byString(a.v.to, b.v.to)).map((x) => x.item) }));
}

const CYCLE_NOUN = { class: "type", package: "package", module: "module" } as const;

function cycleSections(violations: readonly CycleViolation[]): OutputSection[] {
  return [...violations]
    .sort((a, b) => b.members.length - a.members.length || byList(a.members, b.members))
    .map((v) => {
      const name = v.level === "package" ? show : (id: string) => id;
      return {
        head: `${plural(v.members.length, CYCLE_NOUN[v.level])}: ${v.example.map(name).join(" -> ")}`,
        items: v.edges.map((e) => {
          if (v.level !== "class") return { label: `${name(e.from)} -> ${name(e.to)} (${plural(e.typeEdges, "type edge")})` };
          const locations = e.locations ?? [];
          return {
            label: `${e.from} -> ${e.to}${e.count > 1 ? ` x${e.count}` : ""}`,
            locations: locations.map((l, i) => (i > 0 && locations[i - 1]!.file === l.file ? `:${l.line}` : `${l.file}:${l.line}`)),
          };
        }),
      };
    });
}

function unassignedSections(violations: readonly UnassignedViolation[], axis: string): OutputSection[] {
  const byNamespace = new Map<string, string[]>();
  for (const v of violations) byNamespace.set(v.namespace, [...(byNamespace.get(v.namespace) ?? []), v.type]);
  return [...byNamespace]
    .sort(([a, ta], [b, tb]) => tb.length - ta.length || byString(a, b))
    .map(([ns, types]) => {
      const them = types.length === 1 ? "it" : "them";
      const hint = ns === "" ? `declare ${them} in a ${axis} with classNames` : `declare ${them} in a ${axis}, e.g. packages: ${JSON.stringify([`${ns}..`])}`;
      return {
        head: `${show(ns)}: ${CLASSES(types.length)}; ${hint}`,
        items: [...types].sort(byString).map((t) => ({ label: local(t, ns) })),
      };
    });
}

function staleGroup(entries: readonly IgnoreEntry[]): OutputGroup {
  return {
    name: "stale ignores",
    head:
      entries.length === 1
        ? `stale ignores: 1 exception in ${FILE} silences nothing; remove it or fix its patterns (it may hide the next real violation).`
        : `stale ignores: ${entries.length} exceptions in ${FILE} silence nothing; remove them or fix their patterns (they may hide the next real violation).`,
    sections: [
      {
        head: `${FILE} ignore entries that matched no violation`,
        items: entries.map((e) => ({
          label: `line ${e.line}: rule=${quote(e.rule)}${e.from !== undefined ? ` from=${quote(e.from)}` : ""}${e.to !== undefined ? ` to=${quote(e.to)}` : ""} (${clip(e.reason, 150)})`,
        })),
      },
    ],
  };
}

/**
 * One group per rule (per axis for unassigned classes), ranked: errors first, declared rules before
 * unassigned classes, then by related types, then declaration order. Also used by the hook report (ADR-0014).
 */
export function ruleGroups(graph: DependencyGraph, report: RuleReport, selected: readonly Violation[]): { group: OutputGroup; rule: string }[] {
  const nodeOf = new Map(graph.nodes.map((n) => [n.id, n]));
  const declared = new Map(report.rules.map((r, i) => [r.id, { summary: r, index: i }]));
  const byGroup = new Map<string, Violation[]>();
  for (const v of selected) {
    const key = v.kind === "unassigned" ? `${UNASSIGNED_RULE}\u0000${v.axis}` : v.rule;
    byGroup.set(key, [...(byGroup.get(key) ?? []), v]);
  }

  const ranked: RankedGroup[] = [];
  for (const [key, violations] of byGroup) {
    const first = violations[0]!;
    const severity = first.severity === "error" ? 0 : 1;
    let group: OutputGroup;
    let weight: number;
    let tie: number;
    if (first.kind === "unassigned") {
      const axis = first.axis;
      const coverage = report.coverage[axis];
      const total = coverage ? coverage.assigned + coverage.unassigned : violations.length;
      group = {
        name: `${UNASSIGNED_RULE} (${axis})`,
        head: `${UNASSIGNED_RULE} [${first.severity}] ${axis}: ${CLASSES(violations.length)} in no ${axis} (${coverage?.assigned ?? 0} of ${total} assigned).`,
        sections: unassignedSections(violations as UnassignedViolation[], axis),
      };
      weight = violations.length;
      tie = axis === "layer" ? 0 : 1;
    } else {
      const { summary, index } = declared.get(key)!;
      const reason = reasonSuffix(summary.reason);
      if (first.kind === "cycle") {
        const cycles = violations as CycleViolation[];
        weight = cycles.reduce((n, c) => n + c.sourceTypes, 0);
        group = {
          name: key,
          head: `${key} [${first.severity}] no-cycles (${first.level}): ${plural(cycles.length, "cycle")} across ${plural(weight, "type")}.${reason}`,
          sections: cycleSections(cycles),
        };
      } else {
        const deps = violations as DependencyViolation[];
        weight = new Set(deps.map((v) => v.from)).size;
        group = {
          name: key,
          head: `${key} [${first.severity}] ${summary.type}: ${plural(deps.length, "violation")} from ${plural(weight, "type")}.${reason}`,
          sections: dependencySections(deps, nodeOf),
        };
      }
      tie = index;
    }
    ranked.push({ group, rule: first.rule, severity, unassigned: first.kind === "unassigned", weight, tie });
  }
  ranked.sort((a, b) => a.severity - b.severity || Number(a.unassigned) - Number(b.unassigned) || b.weight - a.weight || a.tie - b.tie);
  return ranked.map(({ group, rule }) => ({ group, rule }));
}

function build(graph: DependencyGraph, report: RuleReport, q: EffectiveQuery): OutputDocument {
  const nodeOf = new Map(graph.nodes.map((n) => [n.id, n]));
  const inNamespaces = q.namespaces.length === 0 ? () => true : namespaceFilter(q.namespaces);
  const selected = report.violations.filter(
    (v) =>
      (q.rules.length === 0 || q.rules.includes(v.rule)) &&
      (q.severity === "all" || v.severity === q.severity) &&
      (v.kind === "unassigned" ? inNamespaces(v.namespace) : v.kind === "cycle" ? v.namespaces.some(inNamespaces) : inNamespaces(nodeOf.get(v.from)!.namespace)),
  );
  const groups = ruleGroups(graph, report, selected).map(({ group, rule }) => {
    const narrow = narrowing(q, { ...q, rules: [rule] });
    if (narrow) group.narrow = narrow;
    return group;
  });

  // Stale exceptions are about the rule file, not the code: shown unless the call narrows to code.
  const stale = report.staleIgnores.filter((e) => q.rules.length === 0 || q.rules.includes(e.rule));
  if (stale.length > 0 && q.severity === "all" && q.namespaces.length === 0) groups.push(staleGroup(stale));

  const total = report.violations.length;
  const errors = report.violations.filter((v) => v.severity === "error").length;
  const checked = report.rules.filter((r) => r.severity !== "off");
  const clean = checked.filter((r) => !report.violations.some((v) => v.rule === r.id)).length;
  const extras = [
    report.suppressed > 0 ? `${report.suppressed} suppressed by ignore` : "",
    report.scope.outOfScope > 0 ? `${report.scope.outOfScope} outside basePackage` : "",
    report.staleIgnores.length > 0 ? plural(report.staleIgnores.length, "stale ignore") : "",
  ].filter(Boolean);
  const summary: OutputDocument["summary"] = {
    scale:
      `Architecture check: ${plural(total, "violation")}${total > 0 ? ` (${plural(errors, "error")}, ${plural(total - errors, "warning")})` : ""} ` +
      `from ${plural(checked.length, "rule")}${clean > 0 ? ` (${clean} without violations)` : ""} on ${plural(report.scope.inScope, "source type")}` +
      `${extras.length > 0 ? `; ${extras.join("; ")}` : ""}.`,
  };
  const incomplete = incompleteness(graph);
  if (incomplete) summary.incomplete = incomplete;
  const scope = [
    q.rules.length > 0 ? `rules=${JSON.stringify(q.rules)}` : "",
    q.severity !== "all" ? `severity=${quote(q.severity)}` : "",
    q.namespaces.length > 0 ? `namespaces=${JSON.stringify(q.namespaces)}` : "",
  ].filter(Boolean);
  if (scope.length > 0) summary.scope = `Scope: ${scope.join(" ")}.`;

  return { summary, groups, diagnostics: diagnosticCountLine(graph), params: serialize(q) };
}

/** Problems in blueprint.yml (ADR-0009), each with its line and key path. */
export function renderBlueprintProblems(problems: readonly ConfigProblem[]): OutputResult {
  return renderError({
    kind: "invalid-blueprint",
    message: `${FILE} has ${plural(problems.length, "problem")}, so no rule was checked.`,
    next: `Fix the problems below in ${FILE} (line and key path given), then call again.`,
    details: problems.map((p) => `${FILE}${p.line !== undefined ? `:${p.line}` : ""}${p.path ? ` ${p.path}` : ""}: ${p.message}`),
  });
}

/** A minimal, valid blueprint.yml: something to start from (checked by a test). */
export const EXAMPLE_BLUEPRINT: readonly string[] = [
  "version: 1",
  "# project:  # the defaults; writing sourceRoots or exclude drops this exclude",
  '#   sourceRoots: ["**/src/main/java"]',
  '#   exclude: ["**/src/test/**", "buildSrc/**"]',
  "layers:",
  '  presentation: { packages: ["..controller.."] }',
  '  application: { packages: ["..service.."] }',
  '  domain: { packages: ["..domain.."] }',
  "rules:",
  "  - id: layer-direction",
  "    type: layers",
  "    allow: { presentation: [application], application: [domain], domain: [] }",
  "    reason: Dependencies point inward, toward the domain.",
  "  - id: no-package-cycles",
  "    type: no-cycles",
  "    level: package",
];

/** No blueprint.yml: say how to write one, with the packages there are to map. */
export function renderMissingBlueprint(graph: DependencyGraph): OutputResult {
  const types = new Map<string, number>();
  for (const n of graph.nodes) if (n.origin === "source") types.set(n.namespace, (types.get(n.namespace) ?? 0) + 1);
  const packages = [...types].sort(([a, x], [b, y]) => y - x || byString(a, b));
  return renderError({
    kind: "no-blueprint",
    message: `this project has no ${FILE}, so there are no rules to check.`,
    next: `Create ${FILE} at the project root (example below; map the packages listed after it), then call again. get_dependency_graph shows how the packages depend on each other.`,
    details: [
      "Example:",
      ...EXAMPLE_BLUEPRINT,
      "",
      `Source packages (${packages.length}), most types first:`,
      ...(packages.length > 0 ? packages.map(([ns, n]) => `${quote(ns)} (${plural(n, "type")})`) : ["(none)"]),
    ],
  });
}

/** The rule check of `blueprint` on `graph` as budgeted text. Narrowing may be left out with a cursor. */
export function renderViolations(graph: DependencyGraph, blueprint: Blueprint, options: ViolationOutputOptions = {}): OutputResult {
  const resolved = resolveQuery(CODEC, options.query ?? {}, options.cursor);
  if ("error" in resolved) return resolved.error;
  const { effective, cursor } = resolved;
  const budget = options.budget ?? DEFAULT_BUDGET;
  const badBudget = budgetError(budget);
  if (badBudget) return badBudget;

  const check = checkRules(graph, blueprint);
  if (!check.ok) return renderBlueprintProblems(check.problems);
  const report = check.report;

  const stale = () =>
    renderError({ kind: "stale-cursor", message: "the rules or packages this cursor was issued for are gone.", next: "Call again without cursor to start from the first page." });
  const ids = report.rules.map((r) => r.id);
  const unknownRules = effective.rules.filter((r) => !ids.includes(r));
  if (unknownRules.length > 0) {
    if (cursor) return stale();
    return renderError({
      kind: "invalid-parameter",
      message: `rules has ids that are not rules of ${FILE}: ${unknownRules.map(quote).join(", ")}.`,
      next: "Call again with rule ids from the list below, or omit rules.",
      details: [`Rule ids (${ids.length}):`, ...(ids.length > 0 ? ids.map(quote) : ["(none)"])],
    });
  }
  // A pattern that matches no package in scope would quietly show nothing: an error, closest names first.
  const inScope = blueprint.project.basePackage === undefined ? () => true : namespaceMatcher(`${blueprint.project.basePackage}..`);
  const known = [...new Set(graph.nodes.filter((n) => n.origin === "source" && inScope(n.namespace)).map((n) => n.namespace))];
  const unmatched = effective.namespaces.filter((p) => !known.some(namespaceFilter([p])));
  if (unmatched.length > 0) {
    if (cursor) return stale();
    const closeness = (ns: string) => Math.max(...unmatched.map((u) => commonPrefix(ns, u)));
    const ordered = known.sort((a, b) => closeness(b) - closeness(a) || byString(a, b));
    return renderError({
      kind: "invalid-parameter",
      message: `namespaces has patterns that match no source package in scope: ${unmatched.map(quote).join(", ")}.`,
      next: "Call again with patterns for the packages below (closest first), or omit namespaces.",
      details: [`Source packages in scope (${ordered.length}), closest first:`, ...(ordered.length > 0 ? ordered.map(quote) : ["(none)"])],
    });
  }
  return renderDocument(build(graph, report, effective), budget, cursor);
}
