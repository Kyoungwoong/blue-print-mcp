// detect_architecture_violation as text (ADR-0007, ADR-0010): the rule engine's report grouped by
// rule, then by what the fix is about (a layer or module pair, a package pair, a cycle, a package of
// unassigned classes), then one violating edge, cycle edge or class per item.
import type { DependencyGraph } from "../graph.ts";
import { applyBaseline, BASELINE_FILE, type BaselineApplication, type BaselineEntry, type BaselineResult, describeEntry } from "../rules/baseline.ts";
import type { Blueprint, ConfigProblem, IgnoreEntry } from "../rules/config.ts";
import { UNASSIGNED_RULE } from "../rules/config.ts";
import { checkRules, type CycleEdge, type CycleViolation, type DependencyViolation, type RuleReport, type UnassignedViolation, type UnmatchedSelector, type Violation } from "../rules/engine.ts";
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
/** With a baseline (ADR-0016): only the new violations (default), or the frozen ones too. */
export type BaselineMode = "new" | "all";
const BASELINE_MODES: readonly BaselineMode[] = ["new", "all"];

export interface ViolationQuery {
  /** Only these rule ids ("unassigned-class" included). Empty means all. */
  rules?: readonly string[];
  /** Only this severity. */
  severity?: SeverityFilter;
  /** ADR-0003 package patterns ("" is the default package): by the package of the side to fix. */
  namespaces?: readonly string[];
  /** With a baseline: "new" (default) shows only new violations, "all" the frozen ones too, marked. */
  baseline?: BaselineMode;
}

export interface ViolationOutputOptions {
  query?: ViolationQuery;
  budget?: number;
  cursor?: string;
  /** The root's blueprint-baseline.json, when there is one (ADR-0016). */
  baseline?: BaselineResult;
}

interface EffectiveQuery {
  rules: string[];
  severity: SeverityFilter | "all";
  namespaces: string[];
  baseline: BaselineMode;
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
  if (query.baseline !== undefined && !BASELINE_MODES.includes(query.baseline)) {
    return invalidParameter(`baseline must be one of ${BASELINE_MODES.join(", ")}, got ${quote(String(query.baseline))}.`, 'Call again with baseline="all" to see frozen violations too, or omit it.');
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
  baseline: query.baseline ?? "new",
});
// Defaults ("all" severities, "new" violations) are left out, so a cursor's parameters validate like explicit ones.
const serialize = (q: EffectiveQuery) =>
  canonicalParams({
    namespaces: q.namespaces,
    rules: q.rules,
    ...(q.severity !== "all" ? { severity: q.severity } : {}),
    ...(q.baseline !== "new" ? { baseline: q.baseline } : {}),
  });

const CODEC: QueryCodec<ViolationQuery, EffectiveQuery> = {
  validate,
  normalize,
  serialize,
  conflicts: (query, explicit, stored) =>
    (query.rules !== undefined && byList(explicit.rules, stored.rules) !== 0) ||
    (query.severity !== undefined && explicit.severity !== stored.severity) ||
    (query.namespaces !== undefined && byList(explicit.namespaces, stored.namespaces) !== 0) ||
    (query.baseline !== undefined && explicit.baseline !== stored.baseline),
  names: "rules, severity, namespaces and baseline",
  shorten: "fewer rules or namespaces",
};

/** Only the parameters that differ from `current`, written the way the tool takes them. */
function narrowing(current: EffectiveQuery, target: EffectiveQuery): string | undefined {
  if (paramsBytes(serialize(target)) > MAX_PARAMS_BYTES) return undefined;
  const parts: string[] = [];
  if (byList(current.rules, target.rules) !== 0) parts.push(`rules=${JSON.stringify(target.rules)}`);
  if (current.severity !== target.severity) parts.push(`severity=${quote(target.severity)}`);
  if (byList(current.namespaces, target.namespaces) !== 0) parts.push(`namespaces=${JSON.stringify(target.namespaces)}`);
  if (current.baseline !== target.baseline) parts.push(`baseline=${quote(target.baseline)}`);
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

/**
 * How the baseline marks what is shown (ADR-0016): frozen violations when they are listed too, and
 * the new edges of a cycle that is only partly frozen.
 */
export interface BaselineMarks {
  frozen: (v: Violation) => boolean;
  newEdge: (v: CycleViolation, e: Pick<CycleEdge, "from" | "to">) => boolean;
  /** What new edges are new since: "the baseline" unless said (compare_architecture: the base commit). */
  since?: string;
}

const FROZEN = " (frozen)";
const NEW_EDGE = " (new)";
const marked = (item: OutputItem, mark: string): OutputItem => (mark ? { ...item, label: item.label + mark } : item);
const frozenCount = (violations: readonly Violation[], marks: BaselineMarks | undefined) => (marks ? violations.filter(marks.frozen).length : 0);
const frozenSuffix = (n: number) => (n > 0 ? `, ${n} frozen` : "");
const frozenParen = (n: number) => (n > 0 ? ` (${n} frozen)` : "");

function dependencySections(violations: readonly DependencyViolation[], nodeOf: ReadonlyMap<string, { namespace: string }>, marks: BaselineMarks | undefined): OutputSection[] {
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
    item = marked(item, marks?.frozen(v) ? FROZEN : "");
    const section = bySection.get(key) ?? { head, items: [] };
    section.items.push({ v, item });
    bySection.set(key, section);
  }
  return [...bySection.values()]
    .sort((a, b) => b.items.length - a.items.length || byString(a.head, b.head))
    .map((s) => ({ head: s.head, items: s.items.sort((a, b) => byString(a.v.from, b.v.from) || byString(a.v.to, b.v.to)).map((x) => x.item) }));
}

const CYCLE_NOUN = { class: "type", package: "package", module: "module" } as const;

function cycleSections(violations: readonly CycleViolation[], marks: BaselineMarks | undefined): OutputSection[] {
  return [...violations]
    .sort((a, b) => b.members.length - a.members.length || byList(a.members, b.members))
    .map((v) => {
      const name = v.level === "package" ? show : (id: string) => id;
      const frozen = marks?.frozen(v) ?? false;
      // A cycle frozen whole is marked once; one partly frozen marks the edges it gained.
      const added = marks && !frozen ? v.edges.filter((e) => marks.newEdge(v, e)).length : 0;
      const partly = added > 0 && added < v.edges.length;
      return {
        head:
          `${plural(v.members.length, CYCLE_NOUN[v.level])}: ${v.example.map(name).join(" -> ")}` +
          (frozen ? FROZEN : partly ? ` (${plural(added, "new edge")} since ${marks!.since ?? "the baseline"})` : ""),
        items: v.edges.map((e) => {
          const mark = partly && marks!.newEdge(v, e) ? NEW_EDGE : "";
          if (v.level !== "class") return { label: `${name(e.from)} -> ${name(e.to)} (${plural(e.typeEdges, "type edge")})${mark}` };
          const locations = e.locations ?? [];
          return {
            label: `${e.from} -> ${e.to}${e.count > 1 ? ` x${e.count}` : ""}${mark}`,
            locations: locations.map((l, i) => (i > 0 && locations[i - 1]!.file === l.file ? `:${l.line}` : `${l.file}:${l.line}`)),
          };
        }),
      };
    });
}

function unassignedSections(violations: readonly UnassignedViolation[], axis: string, marks: BaselineMarks | undefined): OutputSection[] {
  const byNamespace = new Map<string, string[]>();
  const frozen = new Set(marks ? violations.filter(marks.frozen).map((v) => v.type) : []);
  for (const v of violations) byNamespace.set(v.namespace, [...(byNamespace.get(v.namespace) ?? []), v.type]);
  return [...byNamespace]
    .sort(([a, ta], [b, tb]) => tb.length - ta.length || byString(a, b))
    .map(([ns, types]) => {
      const them = types.length === 1 ? "it" : "them";
      const hint = ns === "" ? `declare ${them} in a ${axis} with classNames` : `declare ${them} in a ${axis}, e.g. packages: ${JSON.stringify([`${ns}..`])}`;
      return {
        head: `${show(ns)}: ${CLASSES(types.length)}; ${hint}`,
        items: [...types].sort(byString).map((t) => ({ label: local(t, ns) + (frozen.has(t) ? FROZEN : "") })),
      };
    });
}

/** `layer "domain"`, `module "order"`, or `from of rule "pure-domain"`: a selector by where it is written. */
export const selectorLabel = (s: UnmatchedSelector) => (s.kind === "from" ? `from of rule ${quote(s.name)}` : `${s.kind} ${quote(s.name)}`);

const selectorText = ({ selector }: UnmatchedSelector) =>
  (["packages", "annotations", "classNames"] as const)
    .filter((key) => selector[key].length > 0)
    .map((key) => `${key}=${clip(JSON.stringify(selector[key]), 150)}`)
    .join(" ");

function unmatchedGroup(selectors: readonly UnmatchedSelector[], outOfScope: number): OutputGroup {
  // A package outside basePackage is there, but its classes are not judged: say where none matched.
  const where = outOfScope > 0 ? " inside basePackage" : "";
  const why = outOfScope > 0 ? "renamed or mistyped, or basePackage if it leaves the package out" : "renamed or mistyped";
  return {
    name: "unmatched selectors",
    // Both readings are said (ADR-0021). "Leave it if the package is yet to be written" was not enough:
    // two of three agents found no sign of such a plan in the code and deleted the layer.
    head:
      selectors.length === 1
        ? `unmatched selectors: 1 selector in ${FILE} matches no class${where}, so the rules that use it check nothing there. Fix its patterns if a package was ${why}. Otherwise do not delete it but ask the user: it may be for a package yet to be written, and the rules that use it report nothing for it until then.`
        : `unmatched selectors: ${selectors.length} selectors in ${FILE} match no class${where}, so the rules that use them check nothing there. Fix their patterns if a package was ${why}. Otherwise do not delete them but ask the user: they may be for packages yet to be written, and the rules that use them report nothing for them until then.`,
    sections: [
      {
        head: `${FILE} selectors that matched no class`,
        items: selectors.map((s) => ({
          label: `line ${s.line}: ${selectorLabel(s)} ${selectorText(s)}${s.kind === "from" ? "" : ` (used by: ${clip(s.rules.join(", "), 150)})`}`,
        })),
      },
    ],
  };
}

/** How many of the stale entries belong to a rule that uses an unmatched selector, and so may only look stale. */
const maybeHidden = (entries: readonly { rule: string }[], unmatched: readonly UnmatchedSelector[]) =>
  entries.filter((e) => unmatched.some((s) => s.rules.includes(e.rule))).length;
/** "it belongs to a rule that uses one", for `n` of `total` entries. */
const belongs = (n: number, total: number) =>
  total === 1 ? "it belongs to a rule that uses one" : n === 1 ? "1 of these belongs to a rule that uses one" : `${n} of these belong to a rule that uses one`;

function staleGroup(entries: readonly IgnoreEntry[], unmatched: readonly UnmatchedSelector[]): OutputGroup {
  const hidden = maybeHidden(entries, unmatched);
  const check = hidden > 0 ? ` Check the unmatched selectors first: ${belongs(hidden, entries.length)}, and may only look stale.` : "";
  return {
    name: "stale ignores",
    head:
      (entries.length === 1
        ? `stale ignores: 1 exception in ${FILE} silences nothing; remove it or fix its patterns (it may hide the next real violation).`
        : `stale ignores: ${entries.length} exceptions in ${FILE} silence nothing; remove them or fix their patterns (they may hide the next real violation).`) + check,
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

function staleBaselineGroup(entries: readonly BaselineEntry[], unmatched: readonly UnmatchedSelector[]): OutputGroup {
  const one = entries.length === 1;
  const hidden = maybeHidden(entries, unmatched);
  const check =
    hidden > 0
      ? `Check the unmatched selectors first, and do not have the baseline command run again before that: ${belongs(hidden, entries.length)}, so ${hidden === 1 ? "its violation" : "their violations"} may still be there. `
      : "";
  return {
    name: "stale baseline entries",
    head:
      `stale baseline entries: ${plural(entries.length, "entry", "entries")} in ${BASELINE_FILE} ${one ? "matches" : "match"} no violation (fixed, or its rule changed). ` +
      check +
      `Tell the user: running the baseline command again drops ${one ? "it" : "them"}, and freezes every new violation too.`,
    sections: [{ head: `${BASELINE_FILE} entries that matched no violation`, items: entries.map((e) => ({ label: describeEntry(e) })) }],
  };
}

/** Frozen and stale counts, and the marks, of a usable baseline; or the line saying why it is not used. */
export type BaselineState = { applied: BaselineApplication } | { unusable: string };

/** The baseline as the rule outputs use it (ADR-0016). Absent when there is no file. */
export function baselineState(report: RuleReport, baseline: BaselineResult | undefined): BaselineState | undefined {
  if (!baseline) return undefined;
  if (!baseline.ok) return { unusable: `${BASELINE_FILE} is not used (${clip(baseline.problem, 150)}), so existing violations are shown too.` };
  return { applied: applyBaseline(report, baseline.entries) };
}

/**
 * One group per rule (per axis for unassigned classes), ranked: errors first, declared rules before
 * unassigned classes, then by related types, then declaration order. Also used by the hook report (ADR-0014).
 */
export function ruleGroups(graph: DependencyGraph, report: RuleReport, selected: readonly Violation[], marks?: BaselineMarks): { group: OutputGroup; rule: string }[] {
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
        head: `${UNASSIGNED_RULE} [${first.severity}] ${axis}: ${CLASSES(violations.length)} in no ${axis} (${coverage?.assigned ?? 0} of ${total} assigned${frozenSuffix(frozenCount(violations, marks))}).`,
        sections: unassignedSections(violations as UnassignedViolation[], axis, marks),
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
          head: `${key} [${first.severity}] no-cycles (${first.level}): ${plural(cycles.length, "cycle")} across ${plural(weight, "type")}${frozenParen(frozenCount(cycles, marks))}.${reason}`,
          sections: cycleSections(cycles, marks),
        };
      } else {
        const deps = violations as DependencyViolation[];
        weight = new Set(deps.map((v) => v.from)).size;
        group = {
          name: key,
          head: `${key} [${first.severity}] ${summary.type}: ${plural(deps.length, "violation")} from ${plural(weight, "type")}${frozenParen(frozenCount(deps, marks))}.${reason}`,
          sections: dependencySections(deps, nodeOf, marks),
        };
      }
      tie = index;
    }
    ranked.push({ group, rule: first.rule, severity, unassigned: first.kind === "unassigned", weight, tie });
  }
  ranked.sort((a, b) => a.severity - b.severity || Number(a.unassigned) - Number(b.unassigned) || b.weight - a.weight || a.tie - b.tie);
  return ranked.map(({ group, rule }) => ({ group, rule }));
}

function build(graph: DependencyGraph, report: RuleReport, q: EffectiveQuery, baseline: BaselineState | undefined): OutputDocument {
  const nodeOf = new Map(graph.nodes.map((n) => [n.id, n]));
  const inNamespaces = q.namespaces.length === 0 ? () => true : namespaceFilter(q.namespaces);
  const applied = baseline && "applied" in baseline ? baseline.applied : undefined;
  const frozen = new Set<Violation>(applied?.frozen ?? []);
  const marks: BaselineMarks | undefined = applied ? { frozen: (v) => frozen.has(v), newEdge: applied.isNewEdge } : undefined;
  const shown = applied && q.baseline === "new" ? applied.fresh : report.violations;
  const selected = shown.filter(
    (v) =>
      (q.rules.length === 0 || q.rules.includes(v.rule)) &&
      (q.severity === "all" || v.severity === q.severity) &&
      (v.kind === "unassigned" ? inNamespaces(v.namespace) : v.kind === "cycle" ? v.namespaces.some(inNamespaces) : inNamespaces(nodeOf.get(v.from)!.namespace)),
  );
  const groups = ruleGroups(graph, report, selected, marks).map(({ group, rule }) => {
    const narrow = narrowing(q, { ...q, rules: [rule] });
    if (narrow) group.narrow = narrow;
    return group;
  });

  // Notices about the rule files, not the code: shown unless the call narrows to code. The unmatched
  // selectors come first, since they may be why the entries after them look stale (ADR-0021).
  const unmatched = report.unmatchedSelectors.filter((s) => q.rules.length === 0 || s.rules.some((r) => q.rules.includes(r)));
  if (unmatched.length > 0 && q.severity === "all" && q.namespaces.length === 0) groups.push(unmatchedGroup(unmatched, report.scope.outOfScope));
  const stale = report.staleIgnores.filter((e) => q.rules.length === 0 || q.rules.includes(e.rule));
  if (stale.length > 0 && q.severity === "all" && q.namespaces.length === 0) groups.push(staleGroup(stale, unmatched));
  const staleEntries = (applied?.stale ?? []).filter((e) => q.rules.length === 0 || q.rules.includes(e.rule));
  if (staleEntries.length > 0 && q.severity === "all" && q.namespaces.length === 0) groups.push(staleBaselineGroup(staleEntries, unmatched));

  // With a baseline the count is of new violations, and the frozen ones are said apart.
  const counted = applied ? applied.fresh : report.violations;
  const total = counted.length;
  const errors = counted.filter((v) => v.severity === "error").length;
  const checked = report.rules.filter((r) => r.severity !== "off");
  const clean = checked.filter((r) => !report.violations.some((v) => v.rule === r.id)).length;
  const extras = [
    report.suppressed > 0 ? `${report.suppressed} suppressed by ignore` : "",
    report.scope.outOfScope > 0 ? `${report.scope.outOfScope} outside basePackage` : "",
    report.unmatchedSelectors.length > 0 ? `${plural(report.unmatchedSelectors.length, "selector")} ${report.unmatchedSelectors.length === 1 ? "matches" : "match"} no class` : "",
    report.staleIgnores.length > 0 ? plural(report.staleIgnores.length, "stale ignore") : "",
    applied && applied.frozen.length > 0
      ? `${applied.frozen.length} frozen by ${BASELINE_FILE}${q.baseline === "new" ? ' (baseline="all" lists them)' : ""}`
      : "",
    applied && applied.stale.length > 0 ? plural(applied.stale.length, "stale baseline entry", "stale baseline entries") : "",
  ].filter(Boolean);
  const summary: OutputDocument["summary"] = {
    scale:
      `Architecture check: ${plural(total, applied ? "new violation" : "violation")}${total > 0 ? ` (${plural(errors, "error")}, ${plural(total - errors, "warning")})` : ""} ` +
      `from ${plural(checked.length, "rule")}${clean > 0 ? ` (${clean} without violations)` : ""} on ${plural(report.scope.inScope, "source type")}` +
      `${extras.length > 0 ? `; ${extras.join("; ")}` : ""}.`,
  };
  const incomplete = [incompleteness(graph), baseline && "unusable" in baseline ? baseline.unusable : ""].filter(Boolean).join(" ");
  if (incomplete) summary.incomplete = incomplete;
  const scope = [
    q.rules.length > 0 ? `rules=${JSON.stringify(q.rules)}` : "",
    q.severity !== "all" ? `severity=${quote(q.severity)}` : "",
    q.namespaces.length > 0 ? `namespaces=${JSON.stringify(q.namespaces)}` : "",
    applied && q.baseline !== "new" ? `baseline=${quote(q.baseline)}` : "",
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
  return renderDocument(build(graph, report, effective, baselineState(report, options.baseline)), budget, cursor);
}
