// analyze_change_impact as text (ADR-0013): for each changed type the types that depend on it
// directly, with their edges; then the tests to run; then the types reached further away.
// Works on the language-neutral graph (ADR-0006); "package" means namespace.
import type { DependencyGraph } from "../graph.ts";
import type { ChangeImpact, ImpactedType, UnmappedReason } from "../impact.ts";
import {
  byList,
  byString,
  diagnosticCounts,
  edgeItem,
  incompleteness,
  invalidParameter,
  local,
  plural,
  type QueryCodec,
  quote,
  resolveQuery,
  show,
  unknownNamespaces,
} from "./common.ts";
import { canonicalParams, MAX_PARAMS_BYTES, paramsBytes } from "./cursor.ts";
import { budgetError, DEFAULT_BUDGET, type OutputDocument, type OutputGroup, type OutputItem, type OutputResult, renderDocument, renderError } from "./render.ts";
import { clipMiddle } from "./text.ts";

/** A larger change leaves little this tool can say: nearly everything is affected (ADR-0013). */
export const MAX_CHANGED_FILES = 200;

export type ImpactSection = "all" | "direct" | "tests" | "indirect";
const SECTIONS: readonly ImpactSection[] = ["all", "direct", "tests", "indirect"];

export interface ImpactQuery {
  /** Only affected types in these namespaces, in every group. Empty means all. */
  namespaces?: readonly string[];
  section?: ImpactSection;
}

export interface ImpactOutputOptions {
  query?: ImpactQuery;
  budget?: number;
  cursor?: string;
  /** Said after the incompleteness note of the first line, e.g. that blueprint.yml's scope was not applied. */
  note?: string;
}

interface EffectiveQuery {
  namespaces: string[];
  section: ImpactSection;
}

/** Files named in the tail per reason, and how long each path may be there (ADR-0013). */
const LISTED_FILES = 3;
const LISTED_PATH = 80;
/** Changed packages named in the hint for detect_architecture_violation. */
const HINTED_PACKAGES = 5;

const UNMAPPED_TEXT: Record<UnmappedReason, string> = {
  "not-source": "Not source files, ignored",
  missing: "Missing (deleted or renamed); former users of their types show as unresolved",
  "outside-scope": "Outside the analysis scope, impact unknown",
  "no-type": "Declare no type",
  "syntax-error": "Syntax errors hide every type",
};

const NOTICE = "Impact is per type: each type that depends on a changed type is listed, whatever part of it changed.";

const normalize = (query: ImpactQuery): EffectiveQuery => ({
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

function validate(query: ImpactQuery): OutputResult | undefined {
  if (query.section !== undefined && !SECTIONS.includes(query.section)) {
    return invalidParameter(`section must be one of ${SECTIONS.join(", ")}, got ${quote(String(query.section))}.`, "Call again with a valid section, or omit it.");
  }
  if (query.namespaces !== undefined && (!Array.isArray(query.namespaces) || query.namespaces.some((n) => typeof n !== "string"))) {
    return invalidParameter("namespaces must be a list of namespace names.", 'Call again with namespaces like ["com.shop.order"], or omit it.');
  }
  return undefined;
}

/** Shape errors of the changed file list: empty, too long, or not a list of paths. */
export function changedFilesError(files: readonly unknown[]): OutputResult | undefined {
  if (!Array.isArray(files) || files.some((f) => typeof f !== "string")) {
    return invalidParameter("files must be a list of file paths.", 'Call again with files like ["src/main/java/com/shop/Order.java"].');
  }
  if (files.length === 0) {
    return invalidParameter("files is empty.", "Call again with the paths of the changed files (git diff --name-only lists them).");
  }
  if (files.length > MAX_CHANGED_FILES) {
    return invalidParameter(
      `files has ${files.length} paths; at most ${MAX_CHANGED_FILES} are taken, as a larger change affects nearly everything.`,
      "Call again per module or package with the files changed there.",
    );
  }
  return undefined;
}

/** The error for changed file paths outside the analysis root. */
export function renderOutsideRoot(outside: readonly string[], root: string): OutputResult {
  return renderError({
    kind: "invalid-parameter",
    message: `files has paths that are not inside the project root ${root}: ${outside.map(quote).join(", ")}.`,
    next: "Call again with paths relative to the project root, or absolute paths inside it.",
  });
}

const groupBy = <T>(items: readonly T[], key: (item: T) => string) => {
  const map = new Map<string, T[]>();
  for (const item of items) map.set(key(item), [...(map.get(key(item)) ?? []), item]);
  return map;
};

/** Package sections, most types first, then by name. */
const bySize = <T>([a, xa]: [string, T[]], [b, xb]: [string, T[]]) => xb.length - xa.length || byString(a, b);

function tail(graph: DependencyGraph, impact: ChangeImpact, namespaceOf: ReadonlyMap<string, string>): string[] {
  const changedPackages = [...new Set(impact.changedTypes.filter((t) => !t.test).map((t) => namespaceOf.get(t.id) ?? ""))].sort(byString);
  // A pattern cannot name the default namespace, and a long list is not worth the room.
  const hint =
    changedPackages.length === 0
      ? ""
      : changedPackages.length > HINTED_PACKAGES || changedPackages.includes("")
        ? " Rule violations: detect_architecture_violation."
        : ` Rule violations: detect_architecture_violation namespaces=${JSON.stringify(changedPackages)}.`;
  const lines = [NOTICE + hint];
  for (const { reason, files } of impact.unmapped) {
    const listed = files.slice(0, LISTED_FILES).map((f) => clipMiddle(f, LISTED_PATH));
    const rest = files.length - listed.length;
    lines.push(`${UNMAPPED_TEXT[reason]}: ${listed.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}.`);
  }
  for (const d of impact.changedFileDiagnostics) {
    lines.push(`- ${clipMiddle(d.file, LISTED_PATH)}:${d.line} ${d.code}${d.name ? ` ${d.name}` : ""}${d.count > 1 ? ` (x${d.count})` : ""}`);
  }
  const counts = diagnosticCounts(graph);
  if (counts) lines.push(counts.replace(/^Diagnostics:/, "Diagnostics (tests included):"));
  return lines;
}

function build(graph: DependencyGraph, impact: ChangeImpact, q: EffectiveQuery, note: string | undefined): OutputDocument {
  const namespaceOf = new Map(graph.nodes.filter((n) => n.origin === "source").map((n) => [n.id, n.namespace]));
  const ns = (id: string) => namespaceOf.get(id) ?? "";
  const inScope = (id: string) => q.namespaces.length === 0 || q.namespaces.includes(ns(id));
  const groups: OutputGroup[] = [];

  if (q.section === "all" || q.section === "direct") {
    const direct = impact.direct
      .map((d) => ({ ...d, edges: d.edges.filter((e) => inScope(e.from)) }))
      // Narrowed, a changed type with no dependent in the chosen packages has nothing to say.
      .filter((d) => q.namespaces.length === 0 || d.edges.length > 0)
      .sort((a, b) => b.edges.length - a.edges.length || byString(a.changed, b.changed));
    for (const d of direct) {
      const group: OutputGroup =
        d.edges.length > 0
          ? {
              name: d.changed,
              head: `${d.changed}: ${plural(d.edges.length, "direct dependent")}`,
              sections: [...groupBy(d.edges, (e) => ns(e.from))].sort(bySize).map(([pkg, edges]) => ({
                head: `<- ${show(pkg)} (${plural(edges.length, "type")})`,
                items: edges.map((e) => edgeItem(e, local(e.from, pkg), local(e.to, ns(e.to)))),
              })),
            }
          : {
              name: d.changed,
              head:
                d.tests === 0
                  ? `${d.changed}: no type depends on it`
                  : `${d.changed}: no non-test type depends on it; ${plural(d.tests, "test type")} ${d.tests === 1 ? "does" : "do"} (see tests)`,
              sections: [{ head: "direct dependents", items: [{ label: "(none)" }] }],
            };
      const narrow = narrowing(q, { ...q, section: "direct" });
      if (narrow) group.narrow = narrow;
      groups.push(group);
    }
  }

  const changedTests = impact.changedTypes.filter((t) => t.test).map((t) => t.id);
  const tests: { id: string; impacted?: ImpactedType }[] = [
    ...changedTests.map((id) => ({ id })),
    ...impact.impacted.filter((t) => t.test).map((t) => ({ id: t.id, impacted: t })),
  ];
  const shownTests = tests.filter((t) => inScope(t.id));
  if ((q.section === "all" || q.section === "tests") && shownTests.length > 0) {
    const sections = [...groupBy(shownTests, (t) => ns(t.id))].sort(bySize);
    const group: OutputGroup = {
      name: "tests",
      head: `Tests to run: ${plural(shownTests.length, "test type")} in ${plural(sections.length, "package")}`,
      // Already ordered: changed ones first, then nearest first, then by id.
      sections: sections.map(([pkg, list]) => ({
        head: `${show(pkg)} (${plural(list.length, "test type")})`,
        items: list.map(({ id, impacted: t }): OutputItem => {
          const name = local(id, pkg);
          if (!t) return { label: `${name} (changed)` };
          if (t.distance === 1) return { label: `${name} (direct)`, locations: t.edge ? edgeItem(t.edge, "", "").locations ?? [] : [] };
          return { label: `${name} (distance ${t.distance} via ${t.via})` };
        }),
      })),
    };
    const narrow = narrowing(q, { ...q, section: "tests" });
    if (narrow) group.narrow = narrow;
    groups.push(group);
  }

  const nonTest = impact.impacted.filter((t) => !t.test);
  const indirect = nonTest.filter((t) => t.distance >= 2 && inScope(t.id));
  if ((q.section === "all" || q.section === "indirect") && indirect.length > 0) {
    const sections = [...groupBy(indirect, (t) => ns(t.id))].sort(bySize);
    const far = indirect[indirect.length - 1]!.distance;
    const group: OutputGroup = {
      name: "indirect",
      head: `Indirect: ${plural(indirect.length, "type")} in ${plural(sections.length, "package")}, distance 2${far > 2 ? `-${far}` : ""}`,
      sections: sections.map(([pkg, list]) => ({
        head: `${show(pkg)} (${plural(list.length, "type")})`,
        items: list.map((t) => ({ label: `${local(t.id, pkg)} (distance ${t.distance} via ${t.via})` })),
      })),
    };
    const narrow = narrowing(q, { ...q, section: "indirect" });
    if (narrow) group.narrow = narrow;
    groups.push(group);
  }

  const directCount = nonTest.filter((t) => t.distance === 1).length;
  const packages = new Set(nonTest.map((t) => ns(t.id))).size;
  const testCount = tests.length;
  const summary: OutputDocument["summary"] = {
    scale:
      `Change impact: ${plural(impact.files, "changed file")} (${plural(impact.changedTypes.length, "type")}); ` +
      `${plural(nonTest.length, "non-test type")} ${nonTest.length === 1 ? "depends" : "depend"} on them ` +
      `(${directCount} direct, ${nonTest.length - directCount} indirect) in ${plural(packages, "package")}; ` +
      `${plural(testCount, "test type")} to run${changedTests.length > 0 ? ` (${changedTests.length} changed)` : ""}.`,
  };
  const incomplete = [incompleteness(graph), note].filter(Boolean).join(" ");
  if (incomplete) summary.incomplete = incomplete;
  const scope = [q.namespaces.length > 0 ? `namespaces=${JSON.stringify(q.namespaces)}` : "", q.section !== "all" ? `section=${quote(q.section)}` : ""].filter(Boolean);
  if (scope.length > 0) summary.scope = `Scope: ${scope.join(" ")}.`;

  return { summary, groups, diagnostics: tail(graph, impact, namespaceOf), params: serialize(q) };
}

const CODEC: QueryCodec<ImpactQuery, EffectiveQuery> = {
  validate,
  normalize,
  serialize,
  conflicts: (query, explicit, stored) =>
    (query.namespaces !== undefined && byList(explicit.namespaces, stored.namespaces) !== 0) ||
    (query.section !== undefined && explicit.section !== stored.section),
  names: "namespaces and section",
  shorten: "fewer namespaces",
};

/**
 * The change impact as budgeted text. Narrowing parameters may be left out with a cursor; the
 * changed files are not in it and must be given again (ADR-0013).
 */
export function renderChangeImpact(graph: DependencyGraph, impact: ChangeImpact, options: ImpactOutputOptions = {}): OutputResult {
  const resolved = resolveQuery(CODEC, options.query ?? {}, options.cursor);
  if ("error" in resolved) return resolved.error;
  const { effective, cursor } = resolved;
  const budget = options.budget ?? DEFAULT_BUDGET;
  const badBudget = budgetError(budget);
  if (badBudget) return badBudget;
  const unknown = unknownNamespaces(graph, effective.namespaces, cursor !== undefined);
  if (unknown) return unknown;
  return renderDocument(build(graph, impact, effective, options.note), budget, cursor);
}
