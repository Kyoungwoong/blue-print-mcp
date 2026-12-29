// compare_architecture as data for a picture a person looks at (ADR-0023): the package dependencies
// that changed, the ones new violations sit on, and those violations. Made from the same selection as
// the text (compare-view.ts), so their numbers agree. Free of MCP: the adapter decides how it travels.
import type { ArchitectureComparison, NamespaceChange, NamespaceShift } from "../compare.ts";
import type { Dependency, DependencyGraph, SourceLocation } from "../graph.ts";
import type { CycleEdge, CycleViolation, ReportedSeverity, Violation } from "../rules/engine.ts";
import { byString, incompleteness } from "./common.ts";
import { type CompareSubject, selectChanges } from "./compare-view.ts";
import { clip, clipMiddle } from "./text.ts";

/** added and removed: one point only. changed: both points, other type dependencies. same: unchanged, but a new violation sits on it. */
export type PairState = "added" | "removed" | "changed" | "same";

export interface PicturePair {
  from: string;
  to: string;
  state: PairState;
  /** Type dependencies that appeared and disappeared. */
  plus: number;
  minus: number;
  /** New violations on this dependency. */
  violations: number;
  /** The type dependencies behind an added or removed one, most references first. */
  types: { from: string; to: string; at?: string }[];
  moreTypes: number;
}

export interface PictureViolation {
  rule: string;
  severity: ReportedSeverity;
  /** What breaks the rule: "a -> b", a cycle's path, or a type no layer or module takes. */
  what: string;
  at?: string;
  reason?: string;
}

export interface ComparisonPicture {
  base: string;
  /** Short id of the commit compared with. */
  commit: string;
  changedFiles: number;
  /** The packages the picture is narrowed to; empty for all. */
  namespaces: string[];
  /** Set when the analysis of the working tree or of the base missed something. */
  incomplete?: true;
  counts: {
    /** Absent when the violations were not compared. */
    violations?: { new: number; gone: number; already: number };
    packages: { added: number; removed: number; changed: number };
    types: { added: number; removed: number };
  };
  /** Violated ones first, then added, removed, changed. */
  pairs: PicturePair[];
  morePairs: number;
  violations: PictureViolation[];
  moreViolations: number;
}

export const PICTURE_LIMITS = { pairs: 40, types: 5, violations: 20, name: 200, reason: 300 } as const;

const STATE_ORDER: readonly PairState[] = ["added", "removed", "changed", "same"];
const name = (text: string) => clipMiddle(text, PICTURE_LIMITS.name);
const place = (l: SourceLocation | undefined) => (l ? { at: `${name(l.file)}:${l.line}` } : {});

/** The namespace pairs a violation sits on: its dependency, or the new edges of a cycle between types or packages. */
function pairsOf(v: Violation, namespaceOf: ReadonlyMap<string, string>, isNewEdge: (v: CycleViolation, e: CycleEdge) => boolean): [string, string][] {
  const ofTypes = (from: string, to: string): [string, string][] => {
    const a = namespaceOf.get(from);
    const b = namespaceOf.get(to);
    return a === undefined || b === undefined || a === b ? [] : [[a, b]];
  };
  if (v.kind === "unassigned") return [];
  if (v.kind !== "cycle") return ofTypes(v.from, v.to);
  if (v.level === "module") return []; // modules are not packages, so there is no one line to mark
  const edges = v.edges.filter((e) => isNewEdge(v, e));
  return v.level === "package" ? edges.map((e) => [e.from, e.to]) : edges.flatMap((e) => ofTypes(e.from, e.to));
}

function describe(v: Violation, reasons: ReadonlyMap<string, string>): PictureViolation {
  const reason = reasons.get(v.rule);
  const common = { rule: name(v.rule), severity: v.severity, ...(reason ? { reason: clip(reason, PICTURE_LIMITS.reason) } : {}) };
  if (v.kind === "unassigned") return { ...common, what: `${name(v.type)} is in no ${v.axis}` };
  if (v.kind === "cycle") return { ...common, what: clipMiddle(v.example.join(" -> "), PICTURE_LIMITS.name * 2) };
  return { ...common, what: `${name(v.from)} -> ${name(v.to)}`, ...place(v.dependency.locations[0]) };
}

export function comparisonPicture(
  subject: CompareSubject,
  base: DependencyGraph,
  current: DependencyGraph,
  comparison: ArchitectureComparison,
  namespaces: readonly string[] = [],
): ComparisonPicture {
  const narrowed = [...new Set(namespaces)].sort(byString);
  const changes = selectChanges(base, current, comparison, narrowed);
  const v = comparison.violations;
  const fresh = changes.violations?.fresh ?? [];

  const pairs = new Map<string, PicturePair>();
  const keyOf = (from: string, to: string) => `${from}\u0000${to}`;
  const add = (from: string, to: string, state: PairState, plus: number, minus: number, dependencies: readonly Dependency[] = []) => {
    const pair: PicturePair = {
      from,
      to,
      state,
      plus,
      minus,
      violations: 0,
      types: dependencies.slice(0, PICTURE_LIMITS.types).map((d) => ({ from: name(d.from), to: name(d.to), ...place(d.locations[0]) })),
      moreTypes: Math.max(0, dependencies.length - PICTURE_LIMITS.types),
    };
    pairs.set(keyOf(from, to), pair);
    return pair;
  };
  const addNew = (c: NamespaceChange) => add(c.from, c.to, "added", c.dependencies.length, 0, c.dependencies);
  const addShifted = (c: NamespaceShift) => add(c.from, c.to, "changed", c.added, c.removed);
  for (const c of changes.added) addNew(c);
  for (const c of changes.removed) add(c.from, c.to, "removed", 0, c.dependencies.length, c.dependencies);
  for (const c of changes.shifted) addShifted(c);
  // A cycle is kept when one of its packages is wanted, so its other edges can be outside the narrowed
  // changes: what happened to those is looked up in the whole comparison.
  const outside = (from: string, to: string) => {
    const here = (c: { from: string; to: string }) => c.from === from && c.to === to;
    const added = comparison.namespaces.added.find(here);
    if (added) return addNew(added);
    const shifted = comparison.namespaces.shifted.find(here);
    return shifted ? addShifted(shifted) : add(from, to, "same", 0, 0);
  };
  if ("applied" in v) {
    for (const violation of fresh) {
      // Once per violation, however many of its edges run between the same two packages.
      const on = new Map(pairsOf(violation, changes.namespaceOf, v.applied.isNewEdge).map(([from, to]) => [keyOf(from, to), [from, to] as const]));
      for (const [key, [from, to]] of on) (pairs.get(key) ?? outside(from, to)).violations++;
    }
  }
  const ordered = [...pairs.values()].sort(
    (a, b) =>
      Number(b.violations > 0) - Number(a.violations > 0) ||
      STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) ||
      b.plus + b.minus - (a.plus + a.minus) ||
      byString(a.from, b.from) ||
      byString(a.to, b.to),
  );
  const reasons = new Map("applied" in v ? v.report.rules.flatMap((r) => (r.reason ? [[r.id, r.reason] as const] : [])) : []);
  const { violations } = changes;
  return {
    base: name(subject.base),
    commit: subject.commit.slice(0, 7),
    changedFiles: subject.changedFiles,
    namespaces: narrowed.map(name),
    ...(incompleteness(current) || incompleteness(base) ? { incomplete: true as const } : {}),
    counts: {
      ...(violations ? { violations: { new: fresh.length, gone: violations.goneViolations, already: violations.already } } : {}),
      packages: { added: changes.added.length, removed: changes.removed.length, changed: changes.shifted.length },
      types: { added: changes.newTypes.length, removed: changes.goneTypes.length },
    },
    pairs: ordered.slice(0, PICTURE_LIMITS.pairs).map((p) => ({ ...p, from: name(p.from), to: name(p.to) })),
    morePairs: Math.max(0, ordered.length - PICTURE_LIMITS.pairs),
    violations: fresh.slice(0, PICTURE_LIMITS.violations).map((x) => describe(x, reasons)),
    moreViolations: Math.max(0, fresh.length - PICTURE_LIMITS.violations),
  };
}
