// The baseline command (ADR-0016): freeze the violations there are now in blueprint-baseline.json.
// The only code that writes that file: freezing is a person's decision, so the MCP tools and the
// hook only read it.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BASELINE_FILE, entriesOf, entryKey, serializeBaseline } from "../core/rules/baseline.ts";
import { incompleteness } from "../core/output/common.ts";
import { checkRules } from "../core/rules/engine.ts";
import { type AnalysisOptions, analyzeProject, BLUEPRINT_FILE, readBaseline } from "../project.ts";

export interface CommandResult {
  /** 0 when the file was written. */
  code: number;
  /** What to print, one line each. */
  lines: string[];
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** Writes the root's blueprint-baseline.json from its violations now, unless blueprint.yml is missing or has problems. */
export async function writeBaseline(root: string, options: AnalysisOptions = {}): Promise<CommandResult> {
  const project = await analyzeProject(root, options);
  if (!project.blueprint) {
    return { code: 1, lines: [`No ${BLUEPRINT_FILE} in ${root}: there are no rules, so nothing was written.`] };
  }
  const check = project.blueprint.ok ? checkRules(project.graph, project.blueprint.blueprint) : project.blueprint;
  if (!check.ok) {
    return {
      code: 1,
      lines: [
        `${BLUEPRINT_FILE} has ${plural(check.problems.length, "problem")}, so nothing was written (an empty baseline would drop every frozen entry):`,
        ...check.problems.map((p) => `  ${BLUEPRINT_FILE}${p.line !== undefined ? `:${p.line}` : ""}${p.path ? ` ${p.path}` : ""}: ${p.message}`),
      ],
    };
  }
  const violations = check.report.violations;
  const keys = new Set(violations.flatMap(entriesOf).map(entryKey));
  // Read before writing: the counts compare with the file as it was.
  const before = readBaseline(root);
  writeFileSync(join(root, BASELINE_FILE), serializeBaseline(violations), "utf8");

  const written = `Wrote ${BASELINE_FILE}: ${plural(keys.size, "entry", "entries")} freezing ${plural(violations.length, "violation")}.`;
  // An incomplete graph may hide violations that are frozen out of sight: said, not refused.
  const incomplete = incompleteness(project.graph);
  const note = incomplete ? [`${incomplete} Violations the analysis did not see are not frozen.`] : [];
  if (!before) return { code: 0, lines: [written, "It is new: commit it with blueprint.yml.", ...note] };
  if (!before.ok) {
    return { code: 0, lines: [written, `The previous file could not be used (${before.problem}), so it was overwritten and what was added or removed is not counted.`, ...note] };
  }
  const old = new Set(before.entries.map(entryKey));
  const added = [...keys].filter((k) => !old.has(k)).length;
  const removed = [...old].filter((k) => !keys.has(k)).length;
  return { code: 0, lines: [written, `${added} added, ${removed} removed since the previous file.`, ...note] };
}
