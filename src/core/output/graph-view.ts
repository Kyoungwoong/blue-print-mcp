// get_dependency_graph as text (ADR-0007): cycles first, then packages by how many dependencies
// they take part in. Works on the language-neutral graph (ADR-0006); "package" means namespace.
import { type Cycle, namespaceCycles, namespaceGraph, typeCycles } from "../cycles.ts";
import type { Dependency, DependencyGraph, DiagnosticCode } from "../graph.ts";
import { canonicalParams, decodeCursor, MAX_PARAMS_BYTES, paramsBytes } from "./cursor.ts";
import { budgetError, DEFAULT_BUDGET, type OutputDocument, type OutputGroup, type OutputResult, renderDocument, renderError } from "./render.ts";

export type GraphSection = "all" | "cycles" | "dependencies";
const SECTIONS: readonly GraphSection[] = ["all", "cycles", "dependencies"];

export interface GraphQuery {
  /** Only these namespaces: their dependency groups, and cycles that touch them. Empty means all. */
  namespaces?: readonly string[];
  section?: GraphSection;
}

export interface GraphOutputOptions {
  query?: GraphQuery;
  budget?: number;
  cursor?: string;
}

interface EffectiveQuery {
  namespaces: string[];
  section: GraphSection;
}

const DIAGNOSTIC_ORDER: readonly DiagnosticCode[] = ["syntax-error", "duplicate-type", "ambiguous", "unresolved", "external-candidate"];
const MAX_DIAGNOSTIC_EXAMPLES = 3;

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byList = (a: readonly string[], b: readonly string[]) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const c = byString(a[i]!, b[i]!);
    if (c !== 0) return c;
  }
  return a.length - b.length;
};
/** ADR-0007: more members first, then the sorted member lists in lexicographic order. */
const byCycle = (a: Cycle, b: Cycle) => b.members.length - a.members.length || byList(a.members, b.members);

const show = (namespace: string) => (namespace === "" ? "(default)" : namespace);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const quote = (value: string) => JSON.stringify(value);

const normalize = (query: GraphQuery): EffectiveQuery => ({
  namespaces: [...new Set(query.namespaces ?? [])].sort(byString),
  section: query.section ?? "all",
});
const serialize = (q: EffectiveQuery) => canonicalParams({ namespaces: q.namespaces, section: q.section });

/** Only the parameters that differ from `current`, written the way the tool takes them. */
function narrowing(current: EffectiveQuery, target: EffectiveQuery): string | undefined {
  if (paramsBytes(serialize(target)) > MAX_PARAMS_BYTES) return undefined;
  const parts: string[] = [];
  if (byList(current.namespaces, target.namespaces) !== 0) parts.push(`namespaces=${JSON.stringify(target.namespaces)}`);
  if (current.section !== target.section) parts.push(`section=${quote(target.section)}`);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function commonPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

function invalid(message: string, next: string): OutputResult {
  return renderError({ kind: "invalid-parameter", message, next });
}

function validate(query: GraphQuery): OutputResult | undefined {
  if (query.section !== undefined && !SECTIONS.includes(query.section)) {
    return invalid(`section must be one of ${SECTIONS.join(", ")}, got ${quote(String(query.section))}.`, "Call again with a valid section, or omit it.");
  }
  if (query.namespaces !== undefined && (!Array.isArray(query.namespaces) || query.namespaces.some((n) => typeof n !== "string"))) {
    return invalid("namespaces must be a list of namespace names.", 'Call again with namespaces like ["com.shop.order"], or omit it.');
  }
  return undefined;
}

function build(graph: DependencyGraph, q: EffectiveQuery): OutputDocument {
  const namespaceOf = new Map<string, string>();
  for (const n of graph.nodes) if (n.origin === "source") namespaceOf.set(n.id, n.namespace);
  const view = namespaceGraph(graph);
  const allPackageCycles = namespaceCycles(graph);
  const allTypeCycles = typeCycles(graph);
  const inScope = (namespace: string) => q.namespaces.length === 0 || q.namespaces.includes(namespace);

  const groups: OutputGroup[] = [];
  const cyclesOnly: EffectiveQuery = { namespaces: q.namespaces, section: "cycles" };

  if (q.section !== "dependencies") {
    const packageCycles = allPackageCycles.filter((c) => c.members.some(inScope)).sort(byCycle);
    if (packageCycles.length > 0) {
      const group: OutputGroup = {
        name: "package cycles",
        head: `Package cycles: ${packageCycles.length}`,
        sections: packageCycles.map((c) => {
          const members = new Set(c.members);
          return {
            head: `${plural(c.members.length, "package")}: ${c.example.map(show).join(" -> ")}`,
            items: view.edges
              .filter((e) => members.has(e.from) && members.has(e.to))
              .map((e) => ({ label: `${show(e.from)} -> ${show(e.to)} (${plural(e.typeEdges, "type edge")})` })),
          };
        }),
      };
      const narrow = narrowing(q, cyclesOnly);
      if (narrow) group.narrow = narrow;
      groups.push(group);
    }
    const cycles = allTypeCycles.filter((c) => c.members.some((m) => inScope(namespaceOf.get(m) ?? ""))).sort(byCycle);
    if (cycles.length > 0) {
      const group: OutputGroup = {
        name: "type cycles",
        head: `Type cycles: ${cycles.length}`,
        sections: cycles.map((c) => {
          const members = new Set(c.members);
          return {
            head: `${plural(c.members.length, "type")}: ${c.example.join(" -> ")}`,
            items: graph.edges.filter((e) => members.has(e.from) && members.has(e.to)).map((e) => edgeItem(e, e.from, e.to)),
          };
        }),
      };
      const narrow = narrowing(q, cyclesOnly);
      if (narrow) group.narrow = narrow;
      groups.push(group);
    }
  }

  if (q.section !== "cycles") {
    const incoming = new Map<string, number>();
    const outgoing = new Map<string, number>();
    for (const e of view.edges) {
      outgoing.set(e.from, (outgoing.get(e.from) ?? 0) + e.typeEdges);
      incoming.set(e.to, (incoming.get(e.to) ?? 0) + e.typeEdges);
    }
    const external = new Map<string, number>();
    const byTarget = new Map<string, Map<string, Dependency[]>>();
    for (const e of graph.edges) {
      const from = namespaceOf.get(e.from);
      if (from === undefined) continue;
      const to = namespaceOf.get(e.to);
      if (to === undefined) {
        external.set(from, (external.get(from) ?? 0) + 1);
        continue;
      }
      if (to === from) continue;
      const targets = byTarget.get(from) ?? new Map<string, Dependency[]>();
      byTarget.set(from, targets);
      const edges = targets.get(to) ?? [];
      edges.push(e);
      targets.set(to, edges);
    }
    const total = (ns: string) => (incoming.get(ns) ?? 0) + (outgoing.get(ns) ?? 0);
    const types = new Map(view.namespaces.map((n) => [n.id, n.types]));
    // Every source package is a group, so the overview names them all. A package with no
    // outgoing dependencies lists who uses it (package level, so no edge is written twice).
    const packages = view.namespaces.map((n) => n.id).filter(inScope).sort((a, b) => total(b) - total(a) || byString(a, b));
    for (const ns of packages) {
      const targets = [...(byTarget.get(ns) ?? [])].sort(([a, ea], [b, eb]) => eb.length - ea.length || byString(a, b));
      const users = view.edges.filter((e) => e.to === ns).sort((a, b) => b.typeEdges - a.typeEdges || byString(a.from, b.from));
      const group: OutputGroup = {
        name: show(ns),
        head:
          `${show(ns)}: ${plural(types.get(ns) ?? 0, "type")}, ` +
          `${outgoing.get(ns) ?? 0} out, ${incoming.get(ns) ?? 0} in, ${external.get(ns) ?? 0} external`,
        sections:
          targets.length > 0
            ? targets.map(([to, edges]) => ({
                head: `-> ${show(to)} (${plural(edges.length, "type edge")})`,
                items: edges.map((e) => edgeItem(e, local(e.from, ns), local(e.to, to))),
              }))
            : users.length > 0
              ? [{ head: "no outgoing dependencies; used by", items: users.map((e) => ({ label: `<- ${show(e.from)} (${plural(e.typeEdges, "type edge")})` })) }]
              : [{ head: "no dependencies on other packages", items: [{ label: "(none)" }] }],
      };
      const narrow = narrowing(q, { namespaces: [ns], section: "dependencies" });
      if (narrow) group.narrow = narrow;
      groups.push(group);
    }
  }

  const crossEdges = view.edges.reduce((n, e) => n + e.typeEdges, 0);
  const summary: OutputDocument["summary"] = {
    scale:
      `Dependency graph: ${plural(graph.stats.files, "file")}, ${plural(graph.stats.sourceTypes, "source type")} ` +
      `in ${plural(view.namespaces.length, "package")}, ${plural(crossEdges, "type edge")} between packages, ` +
      `${plural(allPackageCycles.length, "package cycle")}, ${plural(allTypeCycles.length, "type cycle")}.`,
  };
  const incomplete = incompleteness(graph);
  if (incomplete) summary.incomplete = incomplete;
  const scope = [
    q.namespaces.length > 0 ? `namespaces=${JSON.stringify(q.namespaces)}` : "",
    q.section !== "all" ? `section=${quote(q.section)}` : "",
  ].filter(Boolean);
  if (scope.length > 0) summary.scope = `Scope: ${scope.join(" ")}.`;

  return { summary, groups, diagnostics: diagnosticLines(graph), params: serialize(q) };
}

/** The part of a type id after its namespace: the group head already names the namespace. */
function local(id: string, namespace: string): string {
  return namespace !== "" && id.startsWith(`${namespace}.`) ? id.slice(namespace.length + 1) : id;
}

/** Locations after the first one in the same file are written as ":line". */
function edgeItem(e: Dependency, from: string, to: string) {
  return {
    label: `${from} -> ${to} [${e.kinds.join(",")}]${e.count > 1 ? ` x${e.count}` : ""}`,
    locations: e.locations.map((l, i) => (i > 0 && e.locations[i - 1]!.file === l.file ? `:${l.line}` : `${l.file}:${l.line}`)),
  };
}

function incompleteness(graph: DependencyGraph): string | undefined {
  const { filesWithSyntaxErrors, references } = graph.stats;
  const unresolved = references.unresolved + references.ambiguous;
  const parts: string[] = [];
  if (filesWithSyntaxErrors > 0) parts.push(`${plural(filesWithSyntaxErrors, "file")} with syntax errors`);
  if (unresolved > 0) {
    const pct = (unresolved / references.total) * 100;
    parts.push(`${pct < 0.1 ? "<0.1" : pct.toFixed(1)}% of references unresolved`);
  }
  return parts.length > 0 ? `Incomplete: ${parts.join(", ")}.` : undefined;
}

function diagnosticLines(graph: DependencyGraph): string[] {
  if (graph.diagnostics.length === 0) return [];
  const counts = new Map<DiagnosticCode, number>();
  for (const d of graph.diagnostics) counts.set(d.code, (counts.get(d.code) ?? 0) + d.count);
  const ordered = [...graph.diagnostics].sort((a, b) => DIAGNOSTIC_ORDER.indexOf(a.code) - DIAGNOSTIC_ORDER.indexOf(b.code));
  return [
    `Diagnostics: ${DIAGNOSTIC_ORDER.filter((c) => counts.has(c)).map((c) => `${counts.get(c)} ${c}`).join(", ")}.`,
    ...ordered.slice(0, MAX_DIAGNOSTIC_EXAMPLES).map((d) => `- ${d.file}:${d.line} ${d.code}${d.name ? ` ${d.name}` : ""}`),
  ];
}

/** The dependency graph as budgeted text. Narrowing parameters may be left out with a cursor. */
export function renderDependencyGraph(graph: DependencyGraph, options: GraphOutputOptions = {}): OutputResult {
  const query = options.query ?? {};
  const bad = validate(query);
  if (bad) return bad;
  let effective = normalize(query);
  const cursor = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
  if (options.cursor !== undefined) {
    if (!cursor) return invalid("cursor is not a cursor this tool issued.", "Call again without cursor to start from the first page.");
    // The cursor is only bytes from the caller: its parameters are validated like explicit ones.
    const foreign = () => invalid("cursor is not a cursor this tool issued.", "Call again without cursor to start from the first page.");
    let raw: unknown;
    try {
      raw = JSON.parse(cursor.params);
    } catch {
      return foreign();
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw) || validate(raw as GraphQuery)) return foreign();
    const stored = normalize(raw as GraphQuery);
    const explicitNamespaces = query.namespaces !== undefined && byList(effective.namespaces, stored.namespaces) !== 0;
    const explicitSection = query.section !== undefined && effective.section !== stored.section;
    if (explicitNamespaces || explicitSection) {
      return invalid(
        `the narrowing parameters differ from the ones this cursor was issued for (${cursor.params}).`,
        "Omit namespaces and section when passing cursor, or call again without cursor for the new scope.",
      );
    }
    if (serialize(stored) !== cursor.params) {
      return invalid("cursor is not a cursor this tool issued.", "Call again without cursor to start from the first page.");
    }
    effective = stored;
  }
  const params = serialize(effective);
  if (paramsBytes(params) > MAX_PARAMS_BYTES) {
    return invalid(`the narrowing parameters are longer than ${MAX_PARAMS_BYTES} bytes.`, "Call again with fewer namespaces.");
  }
  const budget = options.budget ?? DEFAULT_BUDGET;
  const badBudget = budgetError(budget);
  if (badBudget) return badBudget;
  // An unknown name is an error, not a note: a note in the first line would be cut first.
  // Names are written as the values the tool takes (JSON strings, "" for the default namespace).
  const known = [...new Set(graph.nodes.filter((n) => n.origin === "source").map((n) => n.namespace))];
  const unknown = effective.namespaces.filter((n) => !known.includes(n));
  if (unknown.length > 0) {
    const names = unknown.map(quote).join(", ");
    if (cursor) {
      return renderError({
        kind: "stale-cursor",
        message: `namespaces in this cursor no longer exist: ${names}.`,
        next: "Call again without cursor to start from the first page.",
      });
    }
    // Closest first (longest common prefix with any unknown name), so a typo's neighbour is
    // still listed when the error cap cuts a long list.
    const closeness = (ns: string) => Math.max(...unknown.map((u) => commonPrefix(ns, u)));
    const ordered = known.sort((a, b) => closeness(b) - closeness(a) || byString(a, b));
    return renderError({
      kind: "invalid-parameter",
      message: `namespaces has names that are not source namespaces: ${names}.`,
      next: "Call again with namespaces from the list below (closest first), or omit namespaces.",
      details: [`Source namespaces (${ordered.length}), closest first:`, ...(ordered.length > 0 ? ordered.map(quote) : ["(none)"])],
    });
  }
  return renderDocument(build(graph, effective), budget, cursor);
}
