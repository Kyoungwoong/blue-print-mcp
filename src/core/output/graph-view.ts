// get_dependency_graph as text (ADR-0007): cycles first, then packages by how many dependencies
// they take part in. Works on the language-neutral graph (ADR-0006); "package" means namespace.
import { type Cycle, namespaceCycles, namespaceGraph, typeCycles } from "../cycles.ts";
import type { Dependency, DependencyGraph, Diagnostic } from "../graph.ts";
import {
  byList,
  byString,
  commonPrefix,
  DIAGNOSTIC_ORDER,
  diagnosticLines,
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
import {
  budgetError,
  DEFAULT_BUDGET,
  type OutputDocument,
  type OutputGroup,
  type OutputItem,
  type OutputResult,
  renderDocument,
  renderError,
} from "./render.ts";

export type GraphSection = "all" | "cycles" | "dependencies" | "diagnostics";
const SECTIONS: readonly GraphSection[] = ["all", "cycles", "dependencies", "diagnostics"];
/** Which dependencies a package group lists (ADR-0011): the ones it has, or the ones on it. */
export type GraphDirection = "outgoing" | "incoming";
const DIRECTIONS: readonly GraphDirection[] = ["outgoing", "incoming"];

export interface GraphQuery {
  /**
   * Only these namespaces: their dependency groups (the depending ones for "outgoing", the used
   * ones for "incoming"), cycles that touch them, and diagnostics of their files. Empty means all.
   */
  namespaces?: readonly string[];
  /** "all" is cycles and dependencies; diagnostics are listed only when asked for (ADR-0011). */
  section?: GraphSection;
  direction?: GraphDirection;
}

export interface GraphOutputOptions {
  query?: GraphQuery;
  budget?: number;
  cursor?: string;
  /** Said after the incompleteness note of the first line, e.g. that blueprint.yml's scope was not applied. */
  note?: string;
}

interface EffectiveQuery {
  namespaces: string[];
  section: GraphSection;
  direction: GraphDirection;
}

/** ADR-0007: more members first, then the sorted member lists in lexicographic order. */
const byCycle = (a: Cycle, b: Cycle) => b.members.length - a.members.length || byList(a.members, b.members);

const normalize = (query: GraphQuery): EffectiveQuery => ({
  namespaces: [...new Set(query.namespaces ?? [])].sort(byString),
  section: query.section ?? "all",
  direction: query.direction ?? "outgoing",
});
const serialize = (q: EffectiveQuery) => canonicalParams({ namespaces: q.namespaces, section: q.section, direction: q.direction });

/** Only the parameters that differ from `current`, written the way the tool takes them. */
function narrowing(current: EffectiveQuery, target: EffectiveQuery): string | undefined {
  if (paramsBytes(serialize(target)) > MAX_PARAMS_BYTES) return undefined;
  const parts: string[] = [];
  if (byList(current.namespaces, target.namespaces) !== 0) parts.push(`namespaces=${JSON.stringify(target.namespaces)}`);
  if (current.section !== target.section) parts.push(`section=${quote(target.section)}`);
  if (current.direction !== target.direction) parts.push(`direction=${quote(target.direction)}`);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

const invalid = invalidParameter;

function validate(query: GraphQuery): OutputResult | undefined {
  if (query.section !== undefined && !SECTIONS.includes(query.section)) {
    return invalid(`section must be one of ${SECTIONS.join(", ")}, got ${quote(String(query.section))}.`, "Call again with a valid section, or omit it.");
  }
  if (query.direction !== undefined && !DIRECTIONS.includes(query.direction)) {
    return invalid(`direction must be one of ${DIRECTIONS.join(", ")}, got ${quote(String(query.direction))}.`, "Call again with a valid direction, or omit it.");
  }
  if (query.namespaces !== undefined && (!Array.isArray(query.namespaces) || query.namespaces.some((n) => typeof n !== "string"))) {
    return invalid("namespaces must be a list of namespace names.", 'Call again with namespaces like ["com.shop.order"], or omit it.');
  }
  return undefined;
}

/**
 * The diagnostics themselves (ADR-0011): by code, then files with the most occurrences (ties by
 * path), then lines. A file belongs to the namespaces of the source types it declares; a file that
 * declares none (a syntax error that hid every declaration, a duplicate declaration that was
 * ignored) belongs to no namespace, so narrowing leaves it out and the tail says how many.
 */
function diagnosticGroups(graph: DependencyGraph, q: EffectiveQuery): { groups: OutputGroup[]; tail: string[] } {
  const namespacesOf = new Map<string, Set<string>>();
  for (const n of graph.nodes) {
    if (n.origin !== "source" || n.file === undefined) continue;
    const set = namespacesOf.get(n.file) ?? new Set<string>();
    set.add(n.namespace);
    namespacesOf.set(n.file, set);
  }
  const occurrences = (ds: readonly Diagnostic[]) => ds.reduce((n, d) => n + d.count, 0);
  let unowned: Diagnostic[] = [];
  let shown = graph.diagnostics;
  if (q.namespaces.length > 0) {
    unowned = graph.diagnostics.filter((d) => !namespacesOf.has(d.file));
    shown = graph.diagnostics.filter((d) => [...(namespacesOf.get(d.file) ?? [])].some((ns) => q.namespaces.includes(ns)));
  }
  const groups: OutputGroup[] = [];
  for (const code of DIAGNOSTIC_ORDER) {
    const byFile = new Map<string, Diagnostic[]>();
    for (const d of shown.filter((d) => d.code === code)) byFile.set(d.file, [...(byFile.get(d.file) ?? []), d]);
    if (byFile.size === 0) continue;
    const files = [...byFile].sort(([a, da], [b, db]) => occurrences(db) - occurrences(da) || byString(a, b));
    const group: OutputGroup = {
      name: code,
      head: `${code}: ${occurrences(files.flatMap(([, ds]) => ds))} in ${plural(files.length, "file")}`,
      sections: files.map(([file, ds]) => ({
        head: `${file} (${occurrences(ds)})`,
        items: [...ds]
          .sort((a, b) => a.line - b.line || byString(a.name ?? "", b.name ?? ""))
          .map((d) => {
            const item: OutputItem = { label: `line ${d.line}${d.count > 1 ? ` (x${d.count})` : ""}: ${d.message}` };
            if (d.candidates && d.candidates.length > 0) item.locations = d.candidates;
            return item;
          }),
      })),
    };
    // No narrowing hint: the listing is already section="diagnostics", and namespaces would hide
    // the files of no package. A cut listing continues with the cursor.
    groups.push(group);
  }
  const n = occurrences(unowned);
  const tail = n > 0 ? [`${plural(n, "diagnostic")} ${n === 1 ? "is" : "are"} in files that belong to no package; call without namespaces to see them.`] : [];
  return { groups, tail };
}

function build(graph: DependencyGraph, q: EffectiveQuery, note: string | undefined): OutputDocument {
  const namespaceOf = new Map<string, string>();
  for (const n of graph.nodes) if (n.origin === "source") namespaceOf.set(n.id, n.namespace);
  const view = namespaceGraph(graph);
  const allPackageCycles = namespaceCycles(graph);
  const allTypeCycles = typeCycles(graph);
  const inScope = (namespace: string) => q.namespaces.length === 0 || q.namespaces.includes(namespace);

  const groups: OutputGroup[] = [];
  let tail = diagnosticLines(graph);
  if (q.section === "diagnostics") {
    const listed = diagnosticGroups(graph, q);
    groups.push(...listed.groups);
    tail = listed.tail;
  }
  const cyclesOnly: EffectiveQuery = { ...q, section: "cycles" };

  if (q.section === "all" || q.section === "cycles") {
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

  if (q.section === "all" || q.section === "dependencies") {
    const incoming = new Map<string, number>();
    const outgoing = new Map<string, number>();
    for (const e of view.edges) {
      outgoing.set(e.from, (outgoing.get(e.from) ?? 0) + e.typeEdges);
      incoming.set(e.to, (incoming.get(e.to) ?? 0) + e.typeEdges);
    }
    const external = new Map<string, number>();
    const byTarget = new Map<string, Map<string, Dependency[]>>();
    const bySource = new Map<string, Map<string, Dependency[]>>(); // to -> from -> edges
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
      const sources = bySource.get(to) ?? new Map<string, Dependency[]>();
      bySource.set(to, sources);
      const users = sources.get(from) ?? [];
      users.push(e);
      sources.set(from, users);
    }
    const total = (ns: string) => (incoming.get(ns) ?? 0) + (outgoing.get(ns) ?? 0);
    const types = new Map(view.namespaces.map((n) => [n.id, n.types]));
    const bySize = ([a, ea]: [string, Dependency[]], [b, eb]: [string, Dependency[]]) => eb.length - ea.length || byString(a, b);
    const groupFor = (ns: string, group: OutputGroup) => {
      const narrow = narrowing(q, { ...q, namespaces: [ns], section: "dependencies" });
      if (narrow) group.narrow = narrow;
      groups.push(group);
    };
    // Every source package is a group, so the overview names them all (and, for "incoming", ranks
    // them by how much the other packages use them).
    if (q.direction === "incoming") {
      const used = (ns: string) => incoming.get(ns) ?? 0;
      const packages = view.namespaces.map((n) => n.id).filter(inScope).sort((a, b) => used(b) - used(a) || byString(a, b));
      for (const ns of packages) {
        const sources = [...(bySource.get(ns) ?? [])].sort(bySize);
        groupFor(ns, {
          name: show(ns),
          head: `${show(ns)}: ${plural(types.get(ns) ?? 0, "type")}, ${used(ns)} in, ${outgoing.get(ns) ?? 0} out`,
          sections:
            sources.length > 0
              ? sources.map(([from, edges]) => ({
                  head: `<- ${show(from)} (${plural(edges.length, "type edge")})`,
                  items: edges.map((e) => edgeItem(e, local(e.from, from), local(e.to, ns))),
                }))
              : [{ head: "not used by other packages", items: [{ label: "(none)" }] }],
        });
      }
    }
    // A package with no outgoing dependencies lists who uses it (package level, so no edge is
    // written twice).
    const packages = q.direction === "outgoing" ? view.namespaces.map((n) => n.id).filter(inScope).sort((a, b) => total(b) - total(a) || byString(a, b)) : [];
    for (const ns of packages) {
      const targets = [...(byTarget.get(ns) ?? [])].sort(bySize);
      const users = view.edges.filter((e) => e.to === ns).sort((a, b) => b.typeEdges - a.typeEdges || byString(a.from, b.from));
      groupFor(ns, {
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
      });
    }
  }

  const crossEdges = view.edges.reduce((n, e) => n + e.typeEdges, 0);
  const summary: OutputDocument["summary"] = {
    scale:
      `Dependency graph: ${plural(graph.stats.files, "file")}, ${plural(graph.stats.sourceTypes, "source type")} ` +
      `in ${plural(view.namespaces.length, "package")}, ${plural(crossEdges, "type edge")} between packages, ` +
      `${plural(allPackageCycles.length, "package cycle")}, ${plural(allTypeCycles.length, "type cycle")}.`,
  };
  const incomplete = [incompleteness(graph), note].filter(Boolean).join(" ");
  if (incomplete) summary.incomplete = incomplete;
  const scope = [
    q.namespaces.length > 0 ? `namespaces=${JSON.stringify(q.namespaces)}` : "",
    q.section !== "all" ? `section=${quote(q.section)}` : "",
    q.direction !== "outgoing" ? `direction=${quote(q.direction)}` : "",
  ].filter(Boolean);
  if (scope.length > 0) summary.scope = `Scope: ${scope.join(" ")}.`;

  return { summary, groups, diagnostics: tail, params: serialize(q) };
}

const CODEC: QueryCodec<GraphQuery, EffectiveQuery> = {
  validate,
  normalize,
  serialize,
  conflicts: (query, explicit, stored) =>
    (query.namespaces !== undefined && byList(explicit.namespaces, stored.namespaces) !== 0) ||
    (query.section !== undefined && explicit.section !== stored.section) ||
    (query.direction !== undefined && explicit.direction !== stored.direction),
  names: "namespaces, section and direction",
  shorten: "fewer namespaces",
};

/** The dependency graph as budgeted text. Narrowing parameters may be left out with a cursor. */
export function renderDependencyGraph(graph: DependencyGraph, options: GraphOutputOptions = {}): OutputResult {
  const resolved = resolveQuery(CODEC, options.query ?? {}, options.cursor);
  if ("error" in resolved) return resolved.error;
  const { effective, cursor } = resolved;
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
  return renderDocument(build(graph, effective, options.note), budget, cursor);
}
