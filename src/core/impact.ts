// Change impact (ADR-0013): from the changed files to the types that depend on their types, by
// following incoming edges of the language-neutral graph (ADR-0006) to the end.
import type { Dependency, DependencyGraph, Diagnostic, DiagnosticCode } from "./graph.ts";
import { isTestSource } from "./rules/scope.ts";

/** A changed file as the project analysis knows it. */
export interface ChangedFile {
  /** Root-relative "/" path; the analyzed file's own spelling when it was analyzed. */
  path: string;
  /**
   * analyzed: read by the analysis; not-source: not a source file of the language; missing: no
   * such file (deleted or renamed); outside-scope: a source file the analysis does not read.
   */
  status: "analyzed" | "not-source" | "missing" | "outside-scope";
}

/** Why a changed file adds no changed type. */
export type UnmappedReason = "not-source" | "missing" | "outside-scope" | "no-type" | "syntax-error";
export const UNMAPPED_ORDER: readonly UnmappedReason[] = ["not-source", "missing", "outside-scope", "no-type", "syntax-error"];

export interface ImpactedType {
  id: string;
  /** 1 for a direct dependent. */
  distance: number;
  /** From distance 2: the type one step nearer that this one depends on (the first by name). */
  via?: string;
  /** At distance 1: the edge to the first changed type by name that this one depends on. */
  edge?: Dependency;
  test: boolean;
}

export interface DirectDependents {
  /** A changed type that is not a test. */
  changed: string;
  /** Edges into it from the types that are neither tests nor changed, by the dependent's id. */
  edges: Dependency[];
  /** How many test types (not changed) depend on it directly. */
  tests: number;
}

export interface ChangeImpact {
  /** Changed files given, each once. */
  files: number;
  /** By id. */
  changedTypes: { id: string; test: boolean }[];
  /** In UNMAPPED_ORDER, only the reasons that occur; files in the order given. */
  unmapped: { reason: UnmappedReason; files: string[] }[];
  /** Every type that depends on a changed type, directly or not, except changed types: nearest first, then by id. */
  impacted: ImpactedType[];
  /** By changed type id. */
  direct: DirectDependents[];
  /** Diagnostics in the changed files, by code (DIAGNOSTIC_ORDER), file and line. */
  changedFileDiagnostics: Diagnostic[];
}

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const DIAGNOSTIC_ORDER: readonly DiagnosticCode[] = ["syntax-error", "duplicate-type", "ambiguous", "unresolved", "external-candidate"];

/**
 * The impact of changing `changed` (ADR-0013). A changed file's types are the source types it
 * declares, and the type that won the id of a declaration of it that was a duplicate. A type is a
 * test when its file is a test source; the language adapter keeps main code from depending on tests.
 */
export function computeChangeImpact(graph: DependencyGraph, changed: readonly ChangedFile[]): ChangeImpact {
  const nodes = new Map(graph.nodes.filter((n) => n.origin === "source").map((n) => [n.id, n]));
  const isTest = (id: string) => isTestSource(nodes.get(id)?.file ?? "");

  const changedIds = new Set<string>();
  const unmapped = new Map<UnmappedReason, string[]>();
  const analyzed = new Set<string>();
  const note = (reason: UnmappedReason, path: string) => unmapped.set(reason, [...(unmapped.get(reason) ?? []), path]);
  for (const file of changed) {
    if (file.status !== "analyzed") {
      note(file.status, file.path);
      continue;
    }
    analyzed.add(file.path);
    // The file's types: those it declares, and those that won the id of a declaration of it.
    // Another changed file may map to the same type, so whether this one maps is asked of it alone.
    const types = [
      ...[...nodes.values()].filter((n) => n.file === file.path).map((n) => n.id),
      ...graph.diagnostics.filter((d) => d.file === file.path && d.code === "duplicate-type" && d.name !== undefined && nodes.has(d.name)).map((d) => d.name!),
    ];
    for (const id of types) changedIds.add(id);
    if (types.length > 0) continue;
    note(graph.diagnostics.some((d) => d.file === file.path && d.code === "syntax-error") ? "syntax-error" : "no-type", file.path);
  }

  // Who depends on each type: edges between source types. A self edge leads nowhere new: the type
  // is changed or already reached.
  const dependents = new Map<string, Dependency[]>();
  for (const e of graph.edges) {
    if (!nodes.has(e.from) || !nodes.has(e.to)) continue;
    dependents.set(e.to, [...(dependents.get(e.to) ?? []), e]);
  }

  const impacted: ImpactedType[] = [];
  const seen = new Set(changedIds);
  let frontier = [...changedIds].sort(byString);
  for (let distance = 1; frontier.length > 0; distance++) {
    // The frontier is sorted, so the first type reached from is the first by name.
    const next = new Map<string, { via: string; edge: Dependency }>();
    for (const id of frontier) {
      for (const e of dependents.get(id) ?? []) {
        if (!seen.has(e.from) && !next.has(e.from)) next.set(e.from, { via: id, edge: e });
      }
    }
    const level = [...next.keys()].sort(byString);
    for (const id of level) {
      seen.add(id);
      const { via, edge } = next.get(id)!;
      impacted.push(distance === 1 ? { id, distance, edge, test: isTest(id) } : { id, distance, via, test: isTest(id) });
    }
    frontier = level;
  }

  const changedTypes = [...changedIds].sort(byString).map((id) => ({ id, test: isTest(id) }));
  const direct = changedTypes
    .filter((t) => !t.test)
    .map(({ id }) => {
      const users = (dependents.get(id) ?? []).filter((e) => !changedIds.has(e.from));
      return {
        changed: id,
        edges: users.filter((e) => !isTest(e.from)).sort((a, b) => byString(a.from, b.from)),
        tests: users.filter((e) => isTest(e.from)).length,
      };
    });

  return {
    files: changed.length,
    changedTypes,
    unmapped: UNMAPPED_ORDER.filter((r) => unmapped.has(r)).map((reason) => ({ reason, files: unmapped.get(reason)! })),
    impacted,
    direct,
    changedFileDiagnostics: graph.diagnostics
      .filter((d) => analyzed.has(d.file))
      .sort((a, b) => DIAGNOSTIC_ORDER.indexOf(a.code) - DIAGNOSTIC_ORDER.indexOf(b.code) || byString(a.file, b.file) || a.line - b.line),
  };
}
