// compare_architecture as text (ADR-0018): what the working tree changed since the base commit.
// New violations first, then the violation entries gone, then dependencies between packages that
// appeared or disappeared (with the type dependencies behind them), then types. Free of git and MCP:
// it takes the comparison and the two graphs.
import type { ArchitectureComparison, NamespaceChange, NamespaceShift } from "../compare.ts";
import type { DependencyGraph, TypeNode } from "../graph.ts";
import { type BaselineEntry, describeEntry, entriesOf, entryKey } from "../rules/baseline.ts";
import type { Violation } from "../rules/engine.ts";
import {
  byList,
  byString,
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
  unknownNamespaces,
} from "./common.ts";
import { canonicalParams, decodeCursor, MAX_PARAMS_BYTES, paramsBytes } from "./cursor.ts";
import { budgetError, DEFAULT_BUDGET, type OutputDocument, type OutputGroup, type OutputItem, type OutputResult, type OutputSection, renderDocument, renderError } from "./render.ts";
import { clip } from "./text.ts";
import { type BaselineMarks, ruleGroups } from "./violation-view.ts";

export type CompareSection = "all" | "violations" | "dependencies" | "types";
const SECTIONS: readonly CompareSection[] = ["all", "violations", "dependencies", "types"];

export interface CompareQuery {
  /** Only changes from or to these namespaces (exact names, "" the default one). Empty means all. */
  namespaces?: readonly string[];
  section?: CompareSection;
}

/** What the comparison was of (src/compare.ts gives it): the base as given and the commit compared with. */
export interface CompareSubject {
  base: string;
  commit: string;
  /** The commit base itself names. */
  baseCommit: string;
  /** Merge bases found. */
  mergeBases: number;
  /** The merge base now, when a cursor's commit was compared with instead ("none" when there is none). */
  moved?: string;
  changedFiles: number;
  blueprint: "none" | "same" | "changed" | "added" | "removed";
  /** The current blueprint.yml's problem count, when it has problems. */
  blueprintProblems?: number;
}

export interface CompareOutputOptions {
  query?: CompareQuery;
  budget?: number;
  cursor?: string;
}

interface EffectiveQuery {
  base: string;
  commit: string;
  namespaces: string[];
  section: CompareSection;
}

/** Longest base taken, in UTF-8 bytes: its name goes into every cursor (ADR-0007 caps the parameters at 500 bytes). */
export const MAX_BASE_LENGTH = 200;
/** Type dependencies shown under one package dependency (ADR-0018: "근거 타입 의존 최대 3개"). */
const SHOWN_DEPENDENCIES = 3;
const SHORT_COMMIT = 7;
/** Longest base name in the first line; the commit beside it says which one it is. */
const SHOWN_BASE = 40;
const COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const short = (commit: string) => commit.slice(0, SHORT_COMMIT);

/**
 * The commit a cursor of this tool was issued for, so the caller compares with it again; undefined
 * when the text is no such cursor (the view then reports it).
 */
export function cursorCommit(cursorText: string): string | undefined {
  const cursor = decodeCursor(cursorText);
  if (!cursor) return undefined;
  try {
    const commit = (JSON.parse(cursor.params) as { commit?: unknown }).commit;
    return typeof commit === "string" && COMMIT_ID.test(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
}

/** A base the tool cannot take, before any git runs. */
export function baseParameterError(base: unknown): OutputResult | undefined {
  if (typeof base !== "string" || base.trim() === "") {
    return invalidParameter("base must name a branch, tag or commit.", 'Call again with base like "main".');
  }
  if (Buffer.byteLength(base, "utf8") > MAX_BASE_LENGTH) return invalidParameter(`base is longer than ${MAX_BASE_LENGTH} bytes.`, "Call again with a shorter name, or the commit id.");
  if (base.includes("..")) return invalidParameter(`base must name one commit, not a range, got ${quote(base)}.`, 'Call again with the branch the work started from, like base="main": the comparison finds where they diverged.');
  if (base.startsWith("-")) return invalidParameter(`base may not start with "-", got ${quote(base)}.`, 'Call again with a branch, tag or commit, like base="main".');
  if (/[\u0000-\u001f\u007f]/.test(base)) return invalidParameter("base may not contain control characters.", 'Call again with a branch, tag or commit, like base="main".');
  return undefined;
}

const isList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

function validate(query: CompareQuery & { base?: unknown; commit?: unknown }): OutputResult | undefined {
  if (query.section !== undefined && !SECTIONS.includes(query.section)) {
    return invalidParameter(`section must be one of ${SECTIONS.join(", ")}, got ${quote(String(query.section))}.`, "Call again with a valid section, or omit it.");
  }
  if (query.namespaces !== undefined && !isList(query.namespaces)) {
    return invalidParameter("namespaces must be a list of package names.", 'Call again with namespaces like ["com.shop.order"], or omit it.');
  }
  if (query.base !== undefined && typeof query.base !== "string") return invalidParameter("base must be a string.", 'Call again with base like "main".');
  if (query.commit !== undefined && (typeof query.commit !== "string" || !COMMIT_ID.test(query.commit))) {
    return invalidParameter("commit must be a commit id.", "Call again without cursor.");
  }
  return undefined;
}

const serialize = (q: EffectiveQuery) => canonicalParams({ base: q.base, commit: q.commit, namespaces: q.namespaces, section: q.section });

function codec(subject: CompareSubject): QueryCodec<CompareQuery & { base?: string; commit?: string }, EffectiveQuery> {
  return {
    validate,
    normalize: (query) => ({
      base: query.base ?? subject.base,
      commit: query.commit ?? subject.commit,
      namespaces: [...new Set(query.namespaces ?? [])].sort(byString),
      section: query.section ?? "all",
    }),
    serialize,
    conflicts: (query, explicit, stored) =>
      explicit.base !== stored.base ||
      explicit.commit !== stored.commit ||
      (query.namespaces !== undefined && byList(explicit.namespaces, stored.namespaces) !== 0) ||
      (query.section !== undefined && explicit.section !== stored.section),
    names: "namespaces and section (pass the same base)",
    shorten: "fewer namespaces",
  };
}

function narrowing(current: EffectiveQuery, target: EffectiveQuery): string | undefined {
  if (paramsBytes(serialize(target)) > MAX_PARAMS_BYTES) return undefined;
  const parts: string[] = [];
  if (byList(current.namespaces, target.namespaces) !== 0) parts.push(`namespaces=${JSON.stringify(target.namespaces)}`);
  if (current.section !== target.section) parts.push(`section=${quote(target.section)}`);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

const groupBy = <T>(items: readonly T[], key: (item: T) => string) => {
  const map = new Map<string, T[]>();
  for (const item of items) map.set(key(item), [...(map.get(key(item)) ?? []), item]);
  return map;
};

function dependencySection(change: NamespaceChange, atBase: boolean): OutputSection {
  const n = change.dependencies.length;
  const items: OutputItem[] = change.dependencies.slice(0, SHOWN_DEPENDENCIES).map((d) => edgeItem(d, local(d.from, change.from), local(d.to, change.to)));
  if (n > SHOWN_DEPENDENCIES) items.push({ label: `and ${plural(n - SHOWN_DEPENDENCIES, "more type dependency", "more type dependencies")}` });
  return {
    head: `${show(change.from)} -> ${show(change.to)} (${plural(n, "type dependency", "type dependencies")}${atBase ? ", at the base" : ""})`,
    items,
  };
}

function typeSections(types: readonly TypeNode[]): OutputSection[] {
  return [...groupBy(types, (t) => t.namespace)]
    .sort(([a, xa], [b, xb]) => xb.length - xa.length || byString(a, b))
    .map(([ns, list]) => ({
      head: `${show(ns)}: ${plural(list.length, "type")}`,
      items: list.map((t) => ({ label: `${local(t.id, ns)}${t.kind ? ` (${t.kind})` : ""}`, locations: t.file ? [`${t.file}${t.line ? `:${t.line}` : ""}`] : [] })),
    }));
}

/** The namespaces an entry is about, for narrowing: its types' namespaces at either point, or the packages of a package cycle. */
function entryNamespaces(e: BaselineEntry, namespaceOf: ReadonlyMap<string, string>): string[] {
  if (e.kind === "unassigned") return [namespaceOf.get(e.type)].filter((n) => n !== undefined);
  if (e.kind === "cycle" && e.level === "package") return [e.from, e.to];
  if (e.kind === "cycle" && e.level === "module") return [];
  return [namespaceOf.get(e.from), namespaceOf.get(e.to)].filter((n) => n !== undefined);
}

/** The part of a comparison that touches some namespaces: what the text and the picture (ADR-0023) both show. */
export interface SelectedChanges {
  /** The namespace of every source type at either point. */
  namespaceOf: ReadonlyMap<string, string>;
  /** Undefined when the violations were not compared. */
  violations?: { fresh: Violation[]; stale: BaselineEntry[]; goneViolations: number; already: number };
  added: NamespaceChange[];
  removed: NamespaceChange[];
  shifted: NamespaceShift[];
  newTypes: TypeNode[];
  goneTypes: TypeNode[];
}

/** The changes from or to these namespaces; all of them when none is named. */
export function selectChanges(base: DependencyGraph, current: DependencyGraph, comparison: ArchitectureComparison, namespaces: readonly string[]): SelectedChanges {
  const wanted = namespaces.length === 0 ? () => true : (ns: string) => namespaces.includes(ns);
  const namespaceOf = new Map<string, string>();
  for (const g of [base, current]) for (const n of g.nodes) if (n.origin === "source" && !namespaceOf.has(n.id)) namespaceOf.set(n.id, n.namespace);
  const v = comparison.violations;
  let violations: SelectedChanges["violations"];
  if ("applied" in v) {
    const inNamespaces = (x: Violation) =>
      x.kind === "unassigned" ? wanted(x.namespace) : x.kind === "cycle" ? x.namespaces.some(wanted) : wanted(namespaceOf.get(x.from) ?? "") || wanted(namespaceOf.get(x.to) ?? "");
    const stale = v.applied.stale.filter((e) => namespaces.length === 0 || entryNamespaces(e, namespaceOf).some(wanted));
    const shown = new Set(stale.map(entryKey));
    violations = {
      fresh: v.applied.fresh.filter(inNamespaces),
      stale,
      goneViolations: v.gone.filter((x) => entriesOf(x).some((e) => shown.has(entryKey(e)))).length,
      already: v.applied.frozen.filter(inNamespaces).length,
    };
  }
  const pairWanted = (c: { from: string; to: string }) => wanted(c.from) || wanted(c.to);
  return {
    namespaceOf,
    ...(violations ? { violations } : {}),
    added: comparison.namespaces.added.filter(pairWanted),
    removed: comparison.namespaces.removed.filter(pairWanted),
    shifted: comparison.namespaces.shifted.filter(pairWanted),
    newTypes: comparison.types.added.filter((t) => wanted(t.namespace)),
    goneTypes: comparison.types.removed.filter((t) => wanted(t.namespace)),
  };
}

const UNAVAILABLE: Record<"no-rules" | "current" | "base", string> = {
  "no-rules": "Violations not compared: this project has no blueprint.yml.",
  current: "Violations not compared: blueprint.yml has problems (detect_architecture_violation lists them).",
  base: "Violations not compared: the current blueprint.yml cannot be applied at the base",
};

function build(subject: CompareSubject, base: DependencyGraph, current: DependencyGraph, comparison: ArchitectureComparison, q: EffectiveQuery): OutputDocument {
  const { violations: selected, added, removed, shifted, newTypes, goneTypes } = selectChanges(base, current, comparison, q.namespaces);
  const show_ = (s: CompareSection) => q.section === "all" || q.section === s;
  const groups: OutputGroup[] = [];
  const narrowTo = (section: CompareSection) => narrowing(q, { ...q, section });

  // Notes: how the comparison was made, when it is not the plain case. The same on every page (the
  // cursor's fingerprint covers the groups), so a moved base is said in the first line instead.
  const notes: string[] = [];
  if (subject.blueprintProblems !== undefined) {
    notes.push(`blueprint.yml has ${plural(subject.blueprintProblems, "problem")}, so no scope was applied at either point.`);
  }
  if (subject.blueprint === "changed") notes.push("blueprint.yml differs at the base; both points were judged by the current one.");
  if (subject.blueprint === "added") notes.push("blueprint.yml did not exist at the base; both points were judged by the current one.");
  if (subject.blueprint === "removed") notes.push("blueprint.yml existed at the base but not now; nothing was judged by rules.");
  const v = comparison.violations;
  if ("unavailable" in v) {
    const text = UNAVAILABLE[v.unavailable] + (v.unavailable === "base" ? (v.problem ? `: ${clip(v.problem, 200)}` : ".") : "");
    if (v.unavailable !== "no-rules" || subject.blueprint === "none") notes.push(text);
  }
  const baseIncomplete = incompleteness(base);
  if (baseIncomplete) notes.push(`At the base: ${baseIncomplete.replace(/^Incomplete: /, "")}`);
  if (notes.length > 0) groups.push({ name: "notes", head: `Notes: ${plural(notes.length, "note")} on how this comparison was made.`, sections: [{ head: "notes", items: notes.map((label) => ({ label })) }] });

  // Violations: the base's keys act as a baseline for the current violations (ADR-0018).
  const newViolations = selected?.fresh.length ?? 0;
  const goneEntries = selected?.stale.length ?? 0;
  const goneViolations = selected?.goneViolations ?? 0;
  const already = selected?.already ?? 0;
  if ("applied" in v && selected) {
    const { fresh, stale } = selected;
    if (show_("violations")) {
      const marks: BaselineMarks = { frozen: () => false, newEdge: v.applied.isNewEdge, since: "the base" };
      for (const { group } of ruleGroups(current, v.report, fresh, marks)) {
        const narrow = narrowTo("violations");
        groups.push({ ...group, name: `new: ${group.name}`, head: `New: ${group.head}`, ...(narrow ? { narrow } : {}) });
      }
      if (stale.length > 0) {
        const sections = [...groupBy(stale, (e) => e.rule)].sort(([a, xa], [b, xb]) => xb.length - xa.length || byString(a, b));
        const narrow = narrowTo("violations");
        groups.push({
          name: "gone violations",
          head: `Gone: ${plural(stale.length, "violation entry", "violation entries")} of the base no longer violated ${goneViolations === stale.length ? "" : `(${plural(goneViolations, "violation")}; a cycle has an entry for each dependency in it) `}(fixed, or the code moved).`,
          ...(narrow ? { narrow } : {}),
          sections: sections.map(([rule, entries]) => ({ head: `${rule}: ${plural(entries.length, "entry", "entries")}`, items: entries.map((e) => ({ label: describeEntry(e) })) })),
        });
      }
    }
  }

  // Dependencies between packages: new and gone. The ones both points have come after the types.
  if (show_("dependencies")) {
    const narrow = narrowTo("dependencies");
    const extra = narrow ? { narrow } : {};
    if (added.length > 0) {
      groups.push({ name: "new package dependencies", head: `New package dependencies: ${added.length}.`, ...extra, sections: added.map((c) => dependencySection(c, false)) });
    }
    if (removed.length > 0) {
      groups.push({ name: "gone package dependencies", head: `Gone package dependencies: ${removed.length}.`, ...extra, sections: removed.map((c) => dependencySection(c, true)) });
    }
  }

  if (show_("types")) {
    const narrow = narrowTo("types");
    const extra = narrow ? { narrow } : {};
    if (newTypes.length > 0) groups.push({ name: "new types", head: `New types: ${newTypes.length}.`, ...extra, sections: typeSections(newTypes) });
    if (goneTypes.length > 0) groups.push({ name: "gone types", head: `Gone types: ${goneTypes.length} (locations at the base).`, ...extra, sections: typeSections(goneTypes) });
  }

  // Last (ADR-0018): counts only, for package dependencies both points have.
  if (show_("dependencies") && shifted.length > 0) {
    const narrow = narrowTo("dependencies");
    groups.push({
      name: "changed package dependencies",
      head: `Package dependencies both points have, with type dependencies added or removed: ${shifted.length}.`,
      ...(narrow ? { narrow } : {}),
      sections: [{ head: "type dependencies added / removed", items: shifted.map((s) => ({ label: `${show(s.from)} -> ${show(s.to)}: +${s.added} -${s.removed}` })) }],
    });
  }

  // The first line is cut at LIMITS.firstLine, and the page and scope come last in it: a long base name is shortened here.
  const named = quote(clip(subject.base, SHOWN_BASE));
  const target =
    subject.moved !== undefined
      ? `${named} at the cursor's commit ${short(subject.commit)} (merge base now ${subject.moved === "none" ? "gone" : short(subject.moved)})`
      : subject.commit === subject.baseCommit
        ? `${named} (${short(subject.commit)})`
        : `${named} (merge base ${short(subject.commit)}${subject.mergeBases > 1 ? `, the first of ${subject.mergeBases} git lists` : ""})`;
  // Entries and violations differ only for cycles; both are said when they do, so entries are not taken for violations.
  const goneAs = goneViolations === goneEntries ? "" : ` (${plural(goneViolations, "violation")})`;
  const violationsPart =
    "applied" in v ? `violations +${newViolations} new, ${goneEntries} gone ${goneEntries === 1 ? "entry" : "entries"}${goneAs}, ${already} already at the base` : "violations not compared";
  const unchanged = newViolations + goneEntries + added.length + removed.length + shifted.length + newTypes.length + goneTypes.length === 0;
  const summary: OutputDocument["summary"] = {
    scale:
      `Compared with ${target} -> working tree: ${plural(subject.changedFiles, "source file")} changed; ` +
      (unchanged && "applied" in v
        ? `no architectural change (types, package dependencies and violations are the same${already > 0 ? `; ${plural(already, "violation")} already at the base` : ""}).`
        : `${violationsPart}; package dependencies +${added.length} -${removed.length}` +
          `${shifted.length > 0 ? ` (${shifted.length} changed inside)` : ""}; types +${newTypes.length} -${goneTypes.length}.`),
  };
  const incomplete = incompleteness(current);
  if (incomplete) summary.incomplete = incomplete;
  const scope = [q.namespaces.length > 0 ? `namespaces=${JSON.stringify(q.namespaces)}` : "", q.section !== "all" ? `section=${quote(q.section)}` : ""].filter(Boolean);
  if (scope.length > 0) summary.scope = `Scope: ${scope.join(" ")}.`;
  return { summary, groups, diagnostics: diagnosticCountLine(current), params: serialize(q) };
}

/**
 * The comparison as budgeted text (ADR-0007). With a cursor, the caller has compared with the
 * cursor's commit (cursorCommit) and passes the same base.
 */
export function renderComparison(subject: CompareSubject, base: DependencyGraph, current: DependencyGraph, comparison: ArchitectureComparison, options: CompareOutputOptions = {}): OutputResult {
  const resolved = resolveQuery(codec(subject), { ...(options.query ?? {}), base: subject.base, commit: subject.commit }, options.cursor);
  if ("error" in resolved) return resolved.error;
  const { effective, cursor } = resolved;
  const budget = options.budget ?? DEFAULT_BUDGET;
  const badBudget = budgetError(budget);
  if (badBudget) return badBudget;
  const both = { nodes: [...base.nodes, ...current.nodes] } as DependencyGraph;
  const unknown = unknownNamespaces(both, effective.namespaces, cursor !== undefined);
  if (unknown) return unknown;
  return renderDocument(build(subject, base, current, comparison, effective), budget, cursor);
}

export type GitErrorKindName =
  | "invalid-base"
  | "no-git"
  | "old-git"
  | "not-repository"
  | "unsafe-repository"
  | "no-head"
  | "unknown-base"
  | "unknown-commit"
  | "shallow"
  | "unrelated"
  | "missing-object"
  | "failed";

/** Why git could not give the base point, with what to do (ADR-0018: each for the person to fix). */
export function renderGitError(error: { kind: GitErrorKindName; detail: string }, base: string): OutputResult {
  const said = clip(error.detail, 300);
  switch (error.kind) {
    case "invalid-base":
      return invalidParameter(`${said}.`, 'Call again with a branch, tag or commit, like base="main".');
    case "no-git":
      return renderError({ kind: "git-unavailable", message: "git could not be run: the git command was not found.", next: "Tell the user that compare_architecture needs git on the server's PATH." });
    case "old-git":
      return renderError({
        kind: "git-unavailable",
        message: "this git does not know --no-lazy-fetch, which keeps the comparison from fetching objects.",
        next: "Tell the user to update git.",
        details: [said],
      });
    case "not-repository":
      return renderError({
        kind: "not-a-repository",
        message: "the project root is not inside a git repository, so there is no base to compare with.",
        next: "Use detect_architecture_violation and get_dependency_graph for the current state.",
      });
    case "unsafe-repository":
      return renderError({
        kind: "git-unavailable",
        message: "git does not trust the owner of this repository (safe.directory).",
        next: "Tell the user: if they trust it, git config --global --add safe.directory <the repository path> lets git read it.",
        details: [said],
      });
    case "no-head":
      return renderError({ kind: "no-commit", message: "HEAD has no commit yet, so there is nothing to compare with.", next: "Compare after the first commit." });
    case "unknown-base":
      return invalidParameter(`base ${quote(base)} names no commit in this repository.`, "Call again with an existing branch, tag or commit (git branch -a and git log list them).");
    case "unknown-commit":
      return renderError({ kind: "stale-cursor", message: "the commit this cursor was issued for is gone.", next: "Call again without cursor to start from the first page." });
    case "shallow":
      return renderError({
        kind: "no-merge-base",
        message: `${quote(base)} and HEAD have no common ancestor in this shallow clone.`,
        next: "Tell the user to fetch more history (git fetch --unshallow), then call again.",
      });
    case "unrelated":
      return renderError({
        kind: "no-merge-base",
        message: `${quote(base)} and HEAD have no common ancestor, so there is no base point to compare with.`,
        next: "Call again with a base that shares history with HEAD.",
      });
    case "missing-object":
      return renderError({
        kind: "missing-object",
        message: "part of the base commit is not in this partial clone, and the comparison does not fetch it.",
        // A plain fetch has nothing to get (the commit is here), and the clone's filter would leave the objects out again.
        next: "Tell the user to run git fetch --refetch --no-filter origin (or their remote's name; it downloads the whole history without the clone's filter, a plain git fetch does not help), then call again.",
        details: [said],
      });
    default:
      return renderError({ kind: "git-failed", message: `git failed: ${said}`, next: "Check that git works in this repository, then call again." });
  }
}
