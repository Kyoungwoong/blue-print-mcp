// The end-of-turn report of the agent hook (ADR-0014): the rule violations that start from the
// changed types, the tests to run, and how many types depend on each changed type, in at most
// HOOK_BUDGET characters. Its own layout: no overview and no cursor, since a hook reader cannot page.
import type { DependencyGraph } from "../graph.ts";
import type { ChangeImpact } from "../impact.ts";
import type { BaselineResult } from "../rules/baseline.ts";
import type { RuleReport, Violation } from "../rules/engine.ts";
import { edgeItem, plural } from "./common.ts";
import { renderItem } from "./render.ts";
import { clip } from "./text.ts";
import { type BaselineMarks, baselineState, ruleGroups } from "./violation-view.ts";

/** Every character of the report, line breaks included. */
export const HOOK_BUDGET = 4_000;
/** One line at most (ADR-0007's item rule at a smaller size). */
const LINE = 300;
/** Room kept for each block's "… and K more" line. */
const OMISSION = 60;

/**
 * The rules as the hook sees them: checked (with the root's blueprint-baseline.json, when there is
 * one, ADR-0016), or not checked because blueprint.yml has problems.
 */
export type HookRules = { ok: true; graph: DependencyGraph; report: RuleReport; baseline?: BaselineResult } | { ok: false; problems: number };

export interface HookReportInput {
  impact: ChangeImpact;
  /** Absent when the root has no blueprint.yml. */
  rules?: HookRules;
  /** Changed files left out over the file limit. */
  skipped?: number;
}

/**
 * The violations a changed type is part of (ADR-0014): dependency violations from it, its own
 * unassigned violations, class cycles with it as a member, and package or module cycles across its
 * package. `namespaceOf` is the rule graph's.
 */
export function violationsOfChangedTypes(violations: readonly Violation[], changed: ReadonlySet<string>, namespaceOf: (id: string) => string | undefined): Violation[] {
  const namespaces = new Set<string>();
  for (const id of changed) {
    const ns = namespaceOf(id);
    if (ns !== undefined) namespaces.add(ns);
  }
  return violations.filter((v) => {
    if (v.kind === "unassigned") return changed.has(v.type);
    if (v.kind === "cycle") return v.level === "class" ? v.members.some((m) => changed.has(m)) : v.namespaces.some((ns) => namespaces.has(ns));
    return changed.has(v.from);
  });
}

const cost = (lines: readonly string[]) => lines.reduce((n, l) => n + l.length + 1, 0);
const line = (text: string) => clip(text, LINE);

interface Unit {
  /** Written whole or not at all: an item with the heads it opens. */
  lines: string[];
  /** How many of the block's things (violations, test types, types) this unit starts: 0 for a cycle's later edges. */
  starts: number;
}

interface Block {
  title: string;
  units: Unit[];
  /** Singular and plural, for the omission line. */
  noun: [string, string];
}

/** The report, or undefined when there is nothing to say (ADR-0014: the agent is then not held). */
export function renderHookReport(input: HookReportInput): string | undefined {
  const { impact, rules } = input;
  const changed = new Set(impact.changedTypes.filter((t) => !t.test).map((t) => t.id));

  const checked = rules?.ok ? rules : undefined;
  // With a usable baseline only the new violations count (ADR-0016); stale entries are not the hook's to say.
  const baseline = checked ? baselineState(checked.report, checked.baseline) : undefined;
  const applied = baseline && "applied" in baseline ? baseline.applied : undefined;
  const marks: BaselineMarks | undefined = applied ? { frozen: () => false, newEdge: applied.isNewEdge } : undefined;
  let violations: Violation[] = [];
  if (checked) {
    const namespaceOf = new Map(checked.graph.nodes.map((n) => [n.id, n.namespace]));
    violations = violationsOfChangedTypes(applied ? applied.fresh : checked.report.violations, changed, (id) => namespaceOf.get(id));
  }

  const changedTests = impact.changedTypes.filter((t) => t.test).map((t) => t.id);
  const impactedTests = impact.impacted.filter((t) => t.test);
  const testCount = changedTests.length + impactedTests.length;
  const directCount = impact.direct.reduce((n, d) => n + d.edges.length, 0);
  if (violations.length === 0 && testCount === 0 && directCount === 0) return undefined;

  const nonTest = impact.impacted.filter((t) => !t.test);
  const nearest = nonTest.filter((t) => t.distance === 1).length;
  const notInGraph = impact.unmapped.reduce((n, u) => n + u.files.length, 0);
  const skipped = input.skipped ?? 0;
  const header = line(
    `blue-print: ${plural(impact.files, "Java file")} changed since the last report (${plural(impact.changedTypes.length, "type")}); ` +
      `${plural(nonTest.length, "non-test type")} ${nonTest.length === 1 ? "depends" : "depend"} on them (${nearest} direct, ${nonTest.length - nearest} indirect); ` +
      `${plural(testCount, "test type")} to run.` +
      (notInGraph > 0 ? ` ${plural(notInGraph, "changed file")} ${notInGraph === 1 ? "is" : "are"} not in the graph.` : "") +
      (skipped > 0 ? ` ${plural(skipped, "more changed file")} not analyzed (only the first ${impact.files} are).` : ""),
  );

  const blocks: Block[] = [];
  if (checked && violations.length > 0) {
    const errors = violations.filter((v) => v.severity === "error").length;
    const units: Unit[] = [];
    const cycleRules = new Set(violations.filter((v) => v.kind === "cycle").map((v) => v.rule));
    for (const { group, rule } of ruleGroups(checked.graph, checked.report, violations, marks)) {
      // A cycle rule has one section per cycle, its items the cycle's edges; other rules one item per violation.
      const cycles = cycleRules.has(rule);
      group.sections.forEach((section, s) =>
        section.items.forEach((item, i) => {
          const lines: string[] = [];
          if (s === 0 && i === 0) lines.push(line(`## ${group.head}`));
          if (i === 0) lines.push(line(`### ${section.head}`));
          lines.push(renderItem(item, LINE));
          units.push({ lines, starts: cycles && i > 0 ? 0 : 1 });
        }),
      );
    }
    blocks.push({
      title: line(
        `Architecture violations from the changed types${applied ? ", new since the baseline" : ""}: ` +
          `${plural(violations.length, "violation")} (${plural(errors, "error")}, ${plural(violations.length - errors, "warning")}). ` +
          (applied
            ? "Fix them, or tell the user why they stay."
            : baseline
              ? "Fix them, or tell the user why they stay (existing ones are listed too: the baseline is not used)."
              : "Fix them, or tell the user why they stay (existing ones are listed too: there is no baseline yet)."),
      ),
      units,
      noun: ["violation", "violations"],
    });
  }
  if (testCount > 0) {
    // Changed ones first, then nearest first, then by id (as impacted is ordered).
    const units = [
      ...changedTests.map((id) => [renderItem({ label: `${id} (changed)` }, LINE)]),
      ...impactedTests.map((t) => [
        renderItem(
          t.distance === 1 ? { label: `${t.id} (direct)`, locations: t.edge ? (edgeItem(t.edge, "", "").locations ?? []) : [] } : { label: `${t.id} (distance ${t.distance} via ${t.via})` },
          LINE,
        ),
      ]),
    ].map((lines) => ({ lines, starts: 1 }));
    blocks.push({ title: line(`Tests to run: ${plural(testCount, "test type")}. Run them, or list them for the user.`), units, noun: ["test type", "test types"] });
  }
  const direct = impact.direct;
  if (direct.length > 0) {
    const units = direct.map((d) => ({
      lines: [
        line(
          `- ${d.changed}: ${d.edges.length === 0 ? "no non-test type depends on it" : plural(d.edges.length, "direct dependent")}` +
            (d.tests > 0 ? ` (and ${plural(d.tests, "test type")})` : ""),
        ),
      ],
      starts: 1,
    }));
    blocks.push({ title: "Direct dependents of the changed types:", units, noun: ["type", "types"] });
  }
  const hint = "For the dependents and the indirect impact, give these files to analyze_change_impact if the blue-print MCP server is available.";

  const problems =
    rules && !rules.ok
      ? line(`blueprint.yml has ${plural(rules.problems, "problem")}, so no rule was checked; detect_architecture_violation shows them.`)
      : baseline && "unusable" in baseline && violations.length > 0
        ? line(baseline.unusable)
        : undefined;

  // Fixed lines first: the header, the rule-file line, each block's blank line, title and omission
  // room, and the hint. Items share what is left, violations first.
  const fixed = [header, ...(problems ? [problems] : []), hint];
  let left = HOOK_BUDGET + 1 - cost(fixed) - blocks.reduce((n, b) => n + cost(["", b.title]) + OMISSION + 1, 0);

  const out = [header];
  if (problems) out.push(problems);
  for (const block of blocks) {
    out.push("", block.title);
    let shown = 0;
    for (const unit of block.units) {
      const c = cost(unit.lines);
      if (c > left) break;
      out.push(...unit.lines);
      left -= c;
      shown++;
    }
    if (shown < block.units.length) {
      // Things not started; a cycle cut after its first edge is one of those shown, so it is said apart.
      const rest = block.units.slice(shown).reduce((n, u) => n + u.starts, 0);
      const cutCycle = block.units[shown]!.starts === 0 ? "the cycle above is cut" : "";
      const more = rest > 0 ? `… and ${plural(rest, `more ${block.noun[0]}`, `more ${block.noun[1]}`)}` : "";
      out.push(more && cutCycle ? `${more}; ${cutCycle}` : more || `… ${cutCycle}`);
    }
  }
  out.push(hint);
  return out.join("\n");
}
