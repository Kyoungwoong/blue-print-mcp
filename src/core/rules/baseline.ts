// The violation baseline (ADR-0016): violations frozen in blueprint-baseline.json, so the tools and
// the hook show only new ones. Keys follow the unit the rule judges: a dependency violation by its
// type pair, an unassigned class by its type, a cycle by each of its edges at its level. Pure: the
// file is read by src/project.ts and written only by the CLI.
import type { CycleEdge, CycleViolation, RuleReport, Violation } from "./engine.ts";

export const BASELINE_FILE = "blueprint-baseline.json";
export const BASELINE_VERSION = 1;

/** One frozen violation (one frozen edge for a cycle), as the file holds it. */
export type BaselineEntry =
  | { rule: string; kind: "layer" | "module" | "not-exposed" | "forbidden"; from: string; to: string }
  | { rule: string; kind: "cycle"; level: "class" | "package" | "module"; from: string; to: string }
  | { rule: string; kind: "unassigned"; axis: "layer" | "module"; type: string };

export type BaselineResult = { ok: true; entries: BaselineEntry[] } | { ok: false; problem: string };

const DEPENDENCY_KINDS = ["layer", "module", "not-exposed", "forbidden"] as const;
const LEVELS = ["class", "package", "module"] as const;
const AXES = ["layer", "module"] as const;

// Code-unit order, not locale order: the same violations give the same file everywhere.
const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The fields in sort order (ADR-0016): rule, kind, level or axis, from or type, to; missing ones are "". */
function fields(e: BaselineEntry): [string, string, string, string, string] {
  if (e.kind === "unassigned") return [e.rule, e.kind, e.axis, e.type, ""];
  if (e.kind === "cycle") return [e.rule, e.kind, e.level, e.from, e.to];
  return [e.rule, e.kind, "", e.from, e.to];
}

export const entryKey = (e: BaselineEntry) => fields(e).join("\u0000");

export function compareEntries(a: BaselineEntry, b: BaselineEntry): number {
  const fa = fields(a);
  const fb = fields(b);
  for (let i = 0; i < fa.length; i++) {
    const c = byString(fa[i]!, fb[i]!);
    if (c !== 0) return c;
  }
  return 0;
}

const edgeEntry = (v: CycleViolation, e: Pick<CycleEdge, "from" | "to">): BaselineEntry => ({ rule: v.rule, kind: "cycle", level: v.level, from: e.from, to: e.to });

/** One entry in a line of text: `rule "id" kind (level or axis): from -> to` or `…: type`. */
export function describeEntry(e: BaselineEntry): string {
  if (e.kind === "unassigned") return `rule ${JSON.stringify(e.rule)} unassigned (${e.axis}): ${e.type}`;
  if (e.kind === "cycle") return `rule ${JSON.stringify(e.rule)} cycle (${e.level}): ${e.from} -> ${e.to}`;
  return `rule ${JSON.stringify(e.rule)} ${e.kind}: ${e.from} -> ${e.to}`;
}

/** The entries that freeze a violation: one, or one per edge of a cycle. */
export function entriesOf(v: Violation): BaselineEntry[] {
  if (v.kind === "cycle") return v.edges.map((e) => edgeEntry(v, e));
  if (v.kind === "unassigned") return [{ rule: v.rule, kind: "unassigned", axis: v.axis, type: v.type }];
  return [{ rule: v.rule, kind: v.kind, from: v.from, to: v.to }];
}

/** One entry on one line, its fields in a fixed order: {"rule": "…", "kind": "…", …}. */
function entryLine(e: BaselineEntry): string {
  const pairs: [string, string][] =
    e.kind === "unassigned"
      ? [["rule", e.rule], ["kind", e.kind], ["axis", e.axis], ["type", e.type]]
      : e.kind === "cycle"
        ? [["rule", e.rule], ["kind", e.kind], ["level", e.level], ["from", e.from], ["to", e.to]]
        : [["rule", e.rule], ["kind", e.kind], ["from", e.from], ["to", e.to]];
  return `{${pairs.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ")}}`;
}

/** The file for these violations: sorted entries, each once, one per line, LF, a final newline. */
export function serializeBaseline(violations: readonly Violation[]): string {
  const byKey = new Map<string, BaselineEntry>();
  for (const v of violations) for (const e of entriesOf(v)) byKey.set(entryKey(e), e);
  const entries = [...byKey.values()].sort(compareEntries);
  const lines = entries.map((e, i) => `    ${entryLine(e)}${i < entries.length - 1 ? "," : ""}`);
  return entries.length === 0
    ? `{\n  "version": ${BASELINE_VERSION},\n  "violations": []\n}\n`
    : `{\n  "version": ${BASELINE_VERSION},\n  "violations": [\n${lines.join("\n")}\n  ]\n}\n`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isName = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function entryProblem(raw: unknown): { entry: BaselineEntry } | { problem: string } {
  if (!isObject(raw)) return { problem: "is not an object" };
  const { rule, kind } = raw;
  if (!isName(rule)) return { problem: "has no rule" };
  let allowed: string[];
  let entry: BaselineEntry;
  if ((DEPENDENCY_KINDS as readonly unknown[]).includes(kind)) {
    if (!isName(raw.from) || !isName(raw.to)) return { problem: `(kind ${String(kind)}) needs from and to` };
    allowed = ["rule", "kind", "from", "to"];
    entry = { rule, kind: kind as (typeof DEPENDENCY_KINDS)[number], from: raw.from, to: raw.to };
  } else if (kind === "cycle") {
    if (!(LEVELS as readonly unknown[]).includes(raw.level)) return { problem: `(kind cycle) needs level ${LEVELS.join(", ")}` };
    if (!isName(raw.from) || !isName(raw.to)) return { problem: "(kind cycle) needs from and to" };
    allowed = ["rule", "kind", "level", "from", "to"];
    entry = { rule, kind, level: raw.level as (typeof LEVELS)[number], from: raw.from, to: raw.to };
  } else if (kind === "unassigned") {
    if (!(AXES as readonly unknown[]).includes(raw.axis)) return { problem: `(kind unassigned) needs axis ${AXES.join(", ")}` };
    if (!isName(raw.type)) return { problem: "(kind unassigned) needs type" };
    allowed = ["rule", "kind", "axis", "type"];
    entry = { rule, kind, axis: raw.axis as (typeof AXES)[number], type: raw.type };
  } else {
    return { problem: `has an unknown kind ${JSON.stringify(kind)}` };
  }
  const extra = Object.keys(raw).find((k) => !allowed.includes(k));
  if (extra !== undefined) return { problem: `has an unknown field ${JSON.stringify(extra)}` };
  return { entry };
}

/** The file's entries, or its first problem (ADR-0016: a bad file is not used, and the tools say why). */
export function parseBaseline(text: string): BaselineResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { ok: false, problem: `not valid JSON (${(error as Error).message})` };
  }
  if (!isObject(data)) return { ok: false, problem: "not a JSON object" };
  const extra = Object.keys(data).find((k) => k !== "version" && k !== "violations");
  if (extra !== undefined) return { ok: false, problem: `has an unknown field ${JSON.stringify(extra)}` };
  if (data.version !== BASELINE_VERSION) return { ok: false, problem: `version must be ${BASELINE_VERSION}, got ${JSON.stringify(data.version) ?? "none"}` };
  if (!Array.isArray(data.violations)) return { ok: false, problem: "violations must be a list" };
  const entries: BaselineEntry[] = [];
  for (const [i, raw] of data.violations.entries()) {
    const parsed = entryProblem(raw);
    if ("problem" in parsed) return { ok: false, problem: `violations[${i}] ${parsed.problem}` };
    entries.push(parsed.entry);
  }
  return { ok: true, entries };
}

export interface BaselineApplication {
  /** Violations not frozen (a cycle with any unfrozen edge), in report order. */
  fresh: Violation[];
  /** Violations frozen whole. */
  frozen: Violation[];
  /** Entries no violation matches, rules that are off left out (like stale ignores, ADR-0009). */
  stale: BaselineEntry[];
  /** For a fresh cycle that is partly frozen: whether one of its edges is new. */
  isNewEdge: (v: CycleViolation, e: Pick<CycleEdge, "from" | "to">) => boolean;
}

/** Splits the report's violations into new and frozen ones, and finds the entries nothing matches. */
export function applyBaseline(report: RuleReport, entries: readonly BaselineEntry[]): BaselineApplication {
  const frozenKeys = new Set(entries.map(entryKey));
  const matched = new Set<string>();
  const fresh: Violation[] = [];
  const frozen: Violation[] = [];
  for (const v of report.violations) {
    const keys = entriesOf(v).map(entryKey);
    for (const k of keys) if (frozenKeys.has(k)) matched.add(k);
    if (keys.every((k) => frozenKeys.has(k))) frozen.push(v);
    else fresh.push(v);
  }
  const off = new Set(report.rules.filter((r) => r.severity === "off").map((r) => r.id));
  const seen = new Set<string>();
  const stale = entries.filter((e) => {
    const k = entryKey(e);
    if (matched.has(k) || off.has(e.rule) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { fresh, frozen, stale, isNewEdge: (v, e) => !frozenKeys.has(entryKey(edgeEntry(v, e))) };
}
