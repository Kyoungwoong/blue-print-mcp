// Pieces every view shares (ADR-0007): names, counts, an edge as an item, the analysis notes of the
// first line and the tail, and how a call's narrowing parameters meet the cursor's.
import type { Dependency, DependencyGraph, DiagnosticCode } from "../graph.ts";
import { type CursorState, decodeCursor, MAX_PARAMS_BYTES, paramsBytes } from "./cursor.ts";
import { type OutputItem, type OutputResult, renderError } from "./render.ts";

export const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const byList = (a: readonly string[], b: readonly string[]) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const c = byString(a[i]!, b[i]!);
    if (c !== 0) return c;
  }
  return a.length - b.length;
};

/** The default (unnamed) namespace, written so it cannot be mistaken for a name. */
export const show = (namespace: string) => (namespace === "" ? "(default)" : namespace);
export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
export const quote = (value: string) => JSON.stringify(value);

export function commonPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/** The part of a type id after its namespace: a head already names the namespace. */
export function local(id: string, namespace: string): string {
  return namespace !== "" && id.startsWith(`${namespace}.`) ? id.slice(namespace.length + 1) : id;
}

/** "from -> to [kinds] xN" with locations; later locations in the same file are written as ":line". */
export function edgeItem(e: Dependency, from: string, to: string): OutputItem {
  return {
    label: `${from} -> ${to} [${e.kinds.join(",")}]${e.count > 1 ? ` x${e.count}` : ""}`,
    locations: e.locations.map((l, i) => (i > 0 && e.locations[i - 1]!.file === l.file ? `:${l.line}` : `${l.file}:${l.line}`)),
  };
}

/** First-line note when the analysis could not see everything (ADR-0007 principle 1). */
export function incompleteness(graph: DependencyGraph): string | undefined {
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

export const DIAGNOSTIC_ORDER: readonly DiagnosticCode[] = ["syntax-error", "duplicate-type", "ambiguous", "unresolved", "external-candidate"];
const MAX_DIAGNOSTIC_EXAMPLES = 3;

/** "Diagnostics: 1 syntax-error, 4 unresolved." Occurrences (`count`) summed per code, codes in fixed order. */
export function diagnosticCounts(graph: DependencyGraph): string | undefined {
  if (graph.diagnostics.length === 0) return undefined;
  const counts = new Map<DiagnosticCode, number>();
  for (const d of graph.diagnostics) counts.set(d.code, (counts.get(d.code) ?? 0) + d.count);
  return `Diagnostics: ${DIAGNOSTIC_ORDER.filter((c) => counts.has(c)).map((c) => `${counts.get(c)} ${c}`).join(", ")}.`;
}

/** The diagnostics summary of the graph's tail: counts by code, then a few examples. */
export function diagnosticLines(graph: DependencyGraph): string[] {
  const counts = diagnosticCounts(graph);
  if (!counts) return [];
  const ordered = [...graph.diagnostics].sort((a, b) => DIAGNOSTIC_ORDER.indexOf(a.code) - DIAGNOSTIC_ORDER.indexOf(b.code));
  return [counts, ...ordered.slice(0, MAX_DIAGNOSTIC_EXAMPLES).map((d) => `- ${d.file}:${d.line} ${d.code}${d.name ? ` ${d.name}` : ""}`)];
}

/**
 * The violation view's tail (ADR-0011): one line of counts and where to list them. A check is
 * called again after each fix, so examples there would repeat unchanged; the counts are enough to
 * judge how far to trust the result.
 */
export function diagnosticCountLine(graph: DependencyGraph): string[] {
  const counts = diagnosticCounts(graph);
  return counts ? [`${counts} List them with get_dependency_graph section="diagnostics".`] : [];
}

export function invalidParameter(message: string, next: string): OutputResult {
  return renderError({ kind: "invalid-parameter", message, next });
}

/** How a view checks, fills in and serializes its narrowing parameters. */
export interface QueryCodec<Q, E> {
  /** Shape errors of explicit (or cursor-stored) parameters. */
  validate(query: Q): OutputResult | undefined;
  /** Defaults filled in, lists sorted and deduplicated. */
  normalize(query: Q): E;
  serialize(effective: E): string;
  /** Whether an explicitly given parameter differs from the one stored in the cursor. */
  conflicts(query: Q, explicit: E, stored: E): boolean;
  /** The parameter names, for "omit … when passing cursor". */
  names: string;
  /** What to drop when the parameters are too long. */
  shorten: string;
}

/**
 * The effective parameters of a call (ADR-0007 "좁혀 보기와 다음 쪽"): explicit ones, or the
 * cursor's when they are left out. A cursor is only bytes from the caller, so its parameters are
 * validated like explicit ones; a foreign or mismatched cursor is an error.
 */
export function resolveQuery<Q extends object, E>(codec: QueryCodec<Q, E>, query: Q, cursorText: string | undefined): { effective: E; cursor?: CursorState } | { error: OutputResult } {
  const bad = codec.validate(query);
  if (bad) return { error: bad };
  let effective = codec.normalize(query);
  let cursor: CursorState | undefined;
  if (cursorText !== undefined) {
    const foreign = { error: invalidParameter("cursor is not a cursor this tool issued.", "Call again without cursor to start from the first page.") };
    cursor = decodeCursor(cursorText);
    if (!cursor) return foreign;
    let raw: unknown;
    try {
      raw = JSON.parse(cursor.params);
    } catch {
      return foreign;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw) || codec.validate(raw as Q)) return foreign;
    const stored = codec.normalize(raw as Q);
    if (codec.conflicts(query, effective, stored)) {
      return {
        error: invalidParameter(
          `the narrowing parameters differ from the ones this cursor was issued for (${cursor.params}).`,
          `Omit ${codec.names} when passing cursor, or call again without cursor for the new scope.`,
        ),
      };
    }
    if (codec.serialize(stored) !== cursor.params) return foreign;
    effective = stored;
  }
  if (paramsBytes(codec.serialize(effective)) > MAX_PARAMS_BYTES) {
    return { error: invalidParameter(`the narrowing parameters are longer than ${MAX_PARAMS_BYTES} bytes.`, `Call again with ${codec.shorten}.`) };
  }
  return cursor ? { effective, cursor } : { effective };
}

/**
 * The error for narrowing namespaces that are not source namespaces of the graph, or undefined.
 * With a cursor, they existed when it was issued, so the cursor is stale. Otherwise the known
 * namespaces are listed closest first (longest common prefix with any unknown name), so a typo's
 * neighbour is still listed when the error cap cuts a long list. Names are written as the values
 * the tool takes (JSON strings, "" for the default namespace).
 */
export function unknownNamespaces(graph: DependencyGraph, namespaces: readonly string[], cursor: boolean): OutputResult | undefined {
  const known = [...new Set(graph.nodes.filter((n) => n.origin === "source").map((n) => n.namespace))];
  const unknown = namespaces.filter((n) => !known.includes(n));
  if (unknown.length === 0) return undefined;
  const names = unknown.map(quote).join(", ");
  if (cursor) {
    return renderError({
      kind: "stale-cursor",
      message: `namespaces in this cursor no longer exist: ${names}.`,
      next: "Call again without cursor to start from the first page.",
    });
  }
  const closeness = (ns: string) => Math.max(...unknown.map((u) => commonPrefix(ns, u)));
  const ordered = known.sort((a, b) => closeness(b) - closeness(a) || byString(a, b));
  return renderError({
    kind: "invalid-parameter",
    message: `namespaces has names that are not source namespaces: ${names}.`,
    next: "Call again with namespaces from the list below (closest first), or omit namespaces.",
    details: [`Source namespaces (${ordered.length}), closest first:`, ...(ordered.length > 0 ? ordered.map(quote) : ["(none)"])],
  });
}
