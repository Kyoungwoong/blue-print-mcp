// Budgeted, grouped text for LLM readers (ADR-0007). Language-neutral and free of MCP types:
// views turn analysis results into an OutputDocument, this module lays it out within a budget.
import { createHash } from "node:crypto";
import { type CursorState, encodeCursor, FINGERPRINT_BYTES, MAX_PARAMS_BYTES, paramsBytes } from "./cursor.ts";
import { clip, clipMiddle } from "./text.ts";

export const DEFAULT_BUDGET = 12_000;
export const MIN_BUDGET = 5_000;
/** ADR-0011: with the progress overflow (+1,500), 19,500 characters stay under 10,000 tokens. */
export const MAX_BUDGET = 18_000;

/** Per-element caps (ADR-0007 "예산"). Each cap includes the element's own fixed text. */
export const LIMITS = {
  firstLine: 300,
  groupHead: 500,
  sectionHead: 500,
  item: 500,
  overviewShare: 0.4,
  /** The tail: omission notice + diagnostics summary + cursor. Every cap below includes the blank
   *  line before its block (one character more in the joined text), so the tail stays under 1,940. */
  tail: 2_000,
  omission: 600,
  diagnostics: 600,
  cursor: 800,
  error: 8_000,
} as const;

export type OutputResult = { ok: true; text: string } | { ok: false; text: string };

/** The unit that is never split across pages. */
export interface OutputItem {
  label: string;
  /** "file:line" strings (or other trailing details, e.g. candidates); dropped from the end first when the item is too long. */
  locations?: readonly string[];
}

export interface OutputSection {
  head: string;
  items: readonly OutputItem[];
}

export interface OutputGroup {
  /** Short name used in the omission notice. */
  name: string;
  /** One line: shown in the overview and above the group's sections. */
  head: string;
  /** Parameters that would show only this group, changed ones only (e.g. `rule="x"`). */
  narrow?: string;
  sections: readonly OutputSection[];
}

export interface OutputSummary {
  /** Full scale of the analysis, independent of narrowing. */
  scale: string;
  /** Set when the analysis could not see everything (syntax errors, unresolved references). */
  incomplete?: string;
  /** The narrowing the caller applied. Cut first when the first line is too long. */
  scope?: string;
}

/** Groups in priority order, sections and items within them in priority order. */
export interface OutputDocument {
  summary: OutputSummary;
  groups: readonly OutputGroup[];
  /** Diagnostics summary: a count line, then example lines. Cut from the end to fit. */
  diagnostics: readonly string[];
  /** Canonical effective narrowing parameters (cursor.ts canonicalParams). */
  params: string;
}

export interface ErrorReport {
  /** Machine-readable kind, e.g. "invalid-parameter", "stale-cursor". */
  kind: string;
  message: string;
  /** What to do next. Stays in the first paragraph so it survives client truncation. */
  next: string;
  details?: readonly string[];
}

const CONTINUED = " (continued)";
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Error text: kind and next action first, details after, never over LIMITS.error. */
export function renderError(report: ErrorReport): OutputResult {
  const lines = [clip(`Error (${report.kind}): ${report.message}`, 1_000), clip(`Next: ${report.next}`, 1_000)];
  const details = report.details ?? [];
  if (details.length > 0) lines.push("");
  let used = lines.join("\n").length;
  for (let i = 0; i < details.length; i++) {
    const line = clip(details[i]!, 500);
    const rest = details.length - i - 1;
    const tail = rest > 0 ? `… and ${rest} more`.length + 1 : 0;
    if (used + 1 + line.length + tail > LIMITS.error) {
      lines.push(`… and ${details.length - i} more`);
      break;
    }
    lines.push(line);
    used += 1 + line.length;
  }
  return { ok: false, text: lines.join("\n") };
}

export function budgetError(budget: number): OutputResult | undefined {
  if (Number.isInteger(budget) && budget >= MIN_BUDGET && budget <= MAX_BUDGET) return undefined;
  return renderError({
    kind: "invalid-parameter",
    message: `budget must be an integer from ${MIN_BUDGET} to ${MAX_BUDGET} characters, got ${budget}.`,
    next: `Call again with budget between ${MIN_BUDGET} and ${MAX_BUDGET}, or omit it for ${DEFAULT_BUDGET}.`,
  });
}

/** Fingerprint of the narrowed result set before any budget is applied. */
export function fingerprint(doc: OutputDocument): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(doc.groups.map((g) => [g.name, g.head, g.sections.map((s) => [s.head, s.items])])));
  return hash.digest().subarray(0, FINGERPRINT_BYTES).toString("hex");
}

/** "- label (loc, loc, +N)" within `max` (LIMITS.item): locations go first, then the middle of the label. */
export function renderItem(item: OutputItem, max: number = LIMITS.item): string {
  const locations = item.locations ?? [];
  const line = (shown: number) => {
    const parts = locations.slice(0, shown);
    if (shown < locations.length) parts.push(`+${locations.length - shown}`);
    return parts.length > 0 ? ` (${parts.join(", ")})` : "";
  };
  for (let shown = locations.length; shown >= 0; shown--) {
    const text = `- ${item.label}${line(shown)}`;
    if (text.length <= max) return text;
  }
  const suffix = line(0);
  return `- ${clipMiddle(item.label, max - 2 - suffix.length)}${suffix}`;
}

const head = (prefix: string, text: string, max: number, continued: boolean) =>
  continued ? `${prefix}${clip(text, max - prefix.length - CONTINUED.length)}${CONTINUED}` : `${prefix}${clip(text, max - prefix.length)}`;

interface Position {
  group: number;
  section: number;
  item: number;
}

const flatten = (groups: readonly OutputGroup[]): Position[] =>
  groups.flatMap((g, group) => g.sections.flatMap((s, section) => s.items.map((_, item) => ({ group, section, item }))));

const cost = (lines: readonly string[]) => lines.reduce((n, l) => n + l.length + 1, 0);

/** Detail lines from `start`, stopping before the first item that does not fit (but never empty). */
function details(doc: OutputDocument, flat: readonly Position[], start: number, avail: number) {
  const lines: string[] = [];
  let used = 0;
  let k = start;
  for (; k < flat.length; k++) {
    const p = flat[k]!;
    const prev = k > start ? flat[k - 1] : undefined;
    const group = doc.groups[p.group]!;
    const section = group.sections[p.section]!;
    const add: string[] = [];
    if (!prev || prev.group !== p.group) {
      add.push("", head("## ", group.head, LIMITS.groupHead, !prev && (p.section > 0 || p.item > 0)));
    }
    if (!prev || prev.group !== p.group || prev.section !== p.section) {
      add.push(head("### ", section.head, LIMITS.sectionHead, !prev && p.item > 0));
    }
    add.push(renderItem(section.items[p.item]!));
    const c = cost(add);
    // Progress guarantee: the first item of a page is written even if it does not fit.
    if (k > start && used + c > avail) break;
    lines.push(...add);
    used += c;
  }
  return { lines, next: k };
}

function firstLine(summary: OutputSummary, start: number, next: number, total: number): string {
  const partial = start > 0 || next < total ? `Showing items ${start + 1}-${next} of ${total}.` : undefined;
  return clip([summary.scale, summary.incomplete, partial, summary.scope].filter(Boolean).join(" "), LIMITS.firstLine);
}

function diagnosticsBlock(lines: readonly string[]): string[] {
  if (lines.length === 0) return [];
  const out = ["", clip(lines[0]!, LIMITS.diagnostics - 2)];
  for (const line of lines.slice(1)) {
    if (cost(out) - 1 + 1 + line.length > LIMITS.diagnostics) break;
    out.push(line);
  }
  return out;
}

function overview(doc: OutputDocument, total: number, cap: number): string[] {
  const lines = ["", `Overview: ${plural(doc.groups.length, "group")}, ${plural(total, "item")}.`];
  const groups = doc.groups;
  for (let i = 0; i < groups.length; i++) {
    const line = `- ${clip(groups[i]!.head, LIMITS.groupHead - 2)}`;
    const rest = groups.length - i - 1;
    // Room for the "and N more" line, with a spare digit: N may be one larger when it is used.
    const more = rest > 0 ? `- … and ${rest + 1} more groups`.length + 1 : 0;
    if (cost(lines) + line.length + 1 + more > cap) {
      lines.push(`- … and ${plural(groups.length - i, "more group")}`);
      break;
    }
    lines.push(line);
  }
  return lines;
}

function omission(doc: OutputDocument, flat: readonly Position[], next: number): string[] {
  const at = flat[next]!.group;
  const group = doc.groups[at]!;
  const remaining = flat.slice(next).filter((p) => p.group === at).length;
  const stopped = `Omitted: ${clip(group.name, 200)} has ${plural(remaining, "more item")}`;
  const narrow = group.narrow ? `; narrow with ${group.narrow}` : "";
  const others = doc.groups.slice(at + 1).map((g) => clip(g.name, 100));
  const max = LIMITS.omission - 1;
  const build = (withNarrow: boolean, names: number) => {
    let text = `${stopped}${withNarrow ? narrow : ""}.`;
    if (others.length > 0) {
      const listed = others.slice(0, names);
      text += ` ${plural(others.length, "more group")}${listed.length > 0 ? `: ${listed.join(", ")}${names < others.length ? ", …" : ""}` : ""}.`;
    }
    return text;
  };
  // Names are cut before the narrowing parameters; parameters are never cut, only dropped.
  for (const withNarrow of narrow ? [true, false] : [false]) {
    for (let names = Math.min(5, others.length); names >= 0; names--) {
      const text = build(withNarrow, names);
      if (text.length <= max) return ["", text];
    }
  }
  return ["", clip(build(false, 0), max)];
}

/**
 * Lay out a document within `budget` characters (LIMITS.tail and the first line reserved up front).
 * The result never exceeds budget + 1,500: the only overflow is the first item of a page with its heads.
 * `cursor` must already be checked against the caller's parameters (doc.params).
 */
export function renderDocument(doc: OutputDocument, budget: number, cursor?: CursorState): OutputResult {
  const invalid = budgetError(budget);
  if (invalid) return invalid;
  if (paramsBytes(doc.params) > MAX_PARAMS_BYTES) {
    return renderError({
      kind: "invalid-parameter",
      message: `the narrowing parameters are longer than ${MAX_PARAMS_BYTES} bytes.`,
      next: "Call again with fewer or shorter narrowing parameters.",
    });
  }
  const flat = flatten(doc.groups);
  const total = flat.length;
  const print = fingerprint(doc);
  let start = 0;
  if (cursor) {
    if (cursor.params !== doc.params || cursor.fingerprint !== print || cursor.position <= 0 || cursor.position >= total) {
      return renderError({
        kind: "stale-cursor",
        message: "The results changed since this cursor was issued, so the next page would not continue the previous one.",
        next: "Call again without cursor to start from the first page.",
      });
    }
    start = cursor.position;
  }
  const diagnostics = diagnosticsBlock(doc.diagnostics);
  if (total === 0) {
    return { ok: true, text: [firstLine(doc.summary, 0, 0, 0), "", "Nothing to show for this scope.", ...diagnostics].join("\n") };
  }

  // Everything left fits? Lay it out against the whole budget and stop at the first overflow.
  const top = firstLine(doc.summary, start, total, total);
  const all = details(doc, flat, start, budget - top.length - cost(diagnostics));
  if (all.next === total) {
    const whole = [top, ...all.lines, ...diagnostics].join("\n");
    if (whole.length <= budget) return { ok: true, text: whole };
  }

  const intro = start === 0 ? overview(doc, total, Math.floor(budget * LIMITS.overviewShare)) : [];
  const avail = budget - (LIMITS.firstLine + 1) - cost(intro) - LIMITS.tail;
  const page = details(doc, flat, start, avail);
  const tail: string[] = [];
  if (page.next < total) tail.push(...omission(doc, flat, page.next));
  tail.push(...diagnostics);
  if (page.next < total) {
    const token = encodeCursor({ position: page.next, fingerprint: print, params: doc.params });
    tail.push("", `Next page: call again with cursor="${token}".`);
  }
  return { ok: true, text: [firstLine(doc.summary, start, page.next, total), ...intro, ...page.lines, ...tail].join("\n") };
}
