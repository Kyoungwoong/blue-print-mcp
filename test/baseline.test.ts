// The violation baseline (ADR-0016): its file, matching the report against it, the rule tool and
// the hook with a baseline, and the command that writes it. Runs on copies of fixtures/hook, whose
// violations are: domain-pure Invoice -> OrderView and Order -> OrderView, the class cycle
// Order <-> OrderView, and Util in no layer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { reportChanges } from "../src/change-report.ts";
import { writeBaseline } from "../src/cli/baseline.ts";
import { renderViolations } from "../src/core/output/violation-view.ts";
import { applyBaseline, type BaselineEntry, parseBaseline, serializeBaseline } from "../src/core/rules/baseline.ts";
import { checkRules, type CycleViolation, type RuleReport } from "../src/core/rules/engine.ts";
import { analyzeProject } from "../src/project.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const fixture = join(repo, "fixtures", "hook");
const FILE = "blueprint-baseline.json";

const ORDER = "com.shop.domain.Order";
const INVOICE = "com.shop.domain.Invoice";
const VIEW = "com.shop.web.OrderView";
const UTIL = "com.shop.misc.Util";

// Written by hand from the fixture's sources: sorted by rule, kind, level or axis, from or type, to.
const LINES = {
  invoice: `{"rule": "domain-pure", "kind": "layer", "from": "${INVOICE}", "to": "${VIEW}"}`,
  order: `{"rule": "domain-pure", "kind": "layer", "from": "${ORDER}", "to": "${VIEW}"}`,
  cycleOut: `{"rule": "no-type-cycles", "kind": "cycle", "level": "class", "from": "${ORDER}", "to": "${VIEW}"}`,
  cycleBack: `{"rule": "no-type-cycles", "kind": "cycle", "level": "class", "from": "${VIEW}", "to": "${ORDER}"}`,
  util: `{"rule": "unassigned-class", "kind": "unassigned", "axis": "layer", "type": "${UTIL}"}`,
};
const fileOf = (lines: readonly string[]) =>
  lines.length === 0 ? `{\n  "version": 1,\n  "violations": []\n}\n` : `{\n  "version": 1,\n  "violations": [\n${lines.map((l) => `    ${l}`).join(",\n")}\n  ]\n}\n`;
const FULL = fileOf([LINES.invoice, LINES.order, LINES.cycleOut, LINES.cycleBack, LINES.util]);

const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
/** A copy of fixtures/hook with this baseline file (none when undefined). */
function project(baseline?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "blue-print-baseline-"));
  temps.push(dir);
  cpSync(fixture, dir, { recursive: true });
  if (baseline !== undefined) writeFileSync(join(dir, FILE), baseline);
  return dir;
}

async function fixtureReport(): Promise<RuleReport> {
  const { graph, blueprint } = await analyzeProject(fixture);
  assert.ok(blueprint?.ok);
  const check = checkRules(graph, blueprint.blueprint);
  assert.ok(check.ok);
  return check.report;
}

const entries = (text: string): BaselineEntry[] => {
  const parsed = parseBaseline(text);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  return parsed.entries;
};

describe("the baseline file (ADR-0016)", () => {
  test("one sorted entry per line, a cycle as its edges, LF and a final newline", async () => {
    const report = await fixtureReport();
    assert.equal(serializeBaseline(report.violations), FULL);
    // The same violations in another order give the same file.
    assert.equal(serializeBaseline([...report.violations].reverse()), FULL);
    assert.equal(serializeBaseline([]), fileOf([]));
  });

  test("what it parses back", () => {
    assert.equal(entries(FULL).length, 5);
    assert.deepEqual(entries(fileOf([LINES.util])), [{ rule: "unassigned-class", kind: "unassigned", axis: "layer", type: UTIL }]);
  });

  test("a file that cannot be used names its first problem", () => {
    const problem = (text: string) => {
      const parsed = parseBaseline(text);
      assert.equal(parsed.ok, false, text);
      return parsed.ok ? "" : parsed.problem;
    };
    assert.match(problem("{"), /^not valid JSON/);
    assert.equal(problem("[]"), "not a JSON object");
    assert.equal(problem('{"version": 2, "violations": []}'), "version must be 1, got 2");
    assert.equal(problem('{"violations": []}'), "version must be 1, got none");
    assert.equal(problem('{"version": 1}'), "violations must be a list");
    assert.equal(problem('{"version": 1, "violations": [], "createdAt": "2026-01-01"}'), 'has an unknown field "createdAt"');
    assert.equal(problem(fileOf([LINES.util, '{"rule": "r", "kind": "layer", "from": "a.B"}'])), "violations[1] (kind layer) needs from and to");
    assert.equal(problem(fileOf(['{"rule": "r", "kind": "cycle", "from": "a", "to": "b"}'])), "violations[0] (kind cycle) needs level class, package, module");
    assert.equal(problem(fileOf(['{"rule": "r", "kind": "unassigned", "axis": "layer"}'])), "violations[0] (kind unassigned) needs type");
    assert.equal(problem(fileOf(['{"rule": "r", "kind": "lyer", "from": "a", "to": "b"}'])), 'violations[0] has an unknown kind "lyer"');
    assert.equal(problem(fileOf(['{"kind": "layer", "from": "a", "to": "b"}'])), "violations[0] has no rule");
    // A severity in an entry would look like it is part of the key; it is not (ADR-0016).
    assert.equal(problem(fileOf(['{"rule": "r", "kind": "layer", "from": "a", "to": "b", "severity": "error"}'])), 'violations[0] has an unknown field "severity"');
  });
});

describe("matching the report against the baseline (ADR-0016)", () => {
  test("every violation frozen", async () => {
    const applied = applyBaseline(await fixtureReport(), entries(FULL));
    assert.deepEqual(applied.fresh, []);
    assert.equal(applied.frozen.length, 4);
    assert.deepEqual(applied.stale, []);
  });

  test("a dependency violation is new when its type pair is not frozen", async () => {
    const applied = applyBaseline(await fixtureReport(), entries(fileOf([LINES.order, LINES.cycleOut, LINES.cycleBack, LINES.util])));
    assert.deepEqual(applied.fresh.map((v) => (v.kind === "layer" ? [v.from, v.to] : v.kind)), [[INVOICE, VIEW]]);
  });

  test("a cycle is new when one of its edges is not frozen, and that edge is marked", async () => {
    const applied = applyBaseline(await fixtureReport(), entries(fileOf([LINES.invoice, LINES.order, LINES.cycleOut, LINES.util])));
    assert.equal(applied.fresh.length, 1);
    const cycle = applied.fresh[0] as CycleViolation;
    assert.equal(cycle.kind, "cycle");
    assert.deepEqual(
      cycle.edges.filter((e) => applied.isNewEdge(cycle, e)).map((e) => [e.from, e.to]),
      [[VIEW, ORDER]],
    );
  });

  test("a cycle that shrank stays frozen, and only the edge it lost is stale", async () => {
    // A frozen cycle through a third type (Order -> OrderView -> Invoice -> Order) lost Invoice.
    const lost = `{"rule": "no-type-cycles", "kind": "cycle", "level": "class", "from": "${VIEW}", "to": "${INVOICE}"}`;
    const applied = applyBaseline(await fixtureReport(), entries(fileOf([LINES.invoice, LINES.order, LINES.cycleOut, LINES.cycleBack, lost, LINES.util])));
    assert.deepEqual(applied.fresh, []);
    assert.equal(applied.frozen.length, 4);
    assert.deepEqual(applied.stale, [{ rule: "no-type-cycles", kind: "cycle", level: "class", from: VIEW, to: INVOICE }]);
  });

  test("an unassigned class is new when its type is not frozen", async () => {
    const applied = applyBaseline(await fixtureReport(), entries(fileOf([LINES.invoice, LINES.order, LINES.cycleOut, LINES.cycleBack])));
    assert.deepEqual(applied.fresh.map((v) => (v.kind === "unassigned" ? v.type : v.kind)), [UTIL]);
  });

  test("entries no violation matches are stale, once each, except for rules that are off", async () => {
    const report = await fixtureReport();
    const gone = `{"rule": "domain-pure", "kind": "layer", "from": "${UTIL}", "to": "${VIEW}"}`;
    const applied = applyBaseline(report, entries(fileOf([LINES.invoice, gone, gone])));
    assert.deepEqual(applied.stale, [{ rule: "domain-pure", kind: "layer", from: UTIL, to: VIEW }]);
    const off: RuleReport = { ...report, rules: report.rules.map((r) => (r.id === "domain-pure" ? { ...r, severity: "off" } : r)) };
    assert.deepEqual(applyBaseline(off, entries(fileOf([gone]))).stale, []);
  });

  test("the same key at another level or under another rule does not match", async () => {
    const report = await fixtureReport();
    const otherLevel = LINES.cycleOut.replace('"class"', '"package"');
    const otherRule = LINES.order.replace("domain-pure", "web-pure");
    const applied = applyBaseline(report, entries(fileOf([LINES.invoice, otherRule, otherLevel, LINES.cycleBack, LINES.util])));
    assert.deepEqual(applied.fresh.map((v) => v.kind).sort(), ["cycle", "layer"]);
    assert.equal(applied.stale.length, 2);
  });
});

describe("detect_architecture_violation with a baseline (ADR-0016)", () => {
  async function render(baseline: string | undefined, query: { baseline?: "new" | "all" } = {}) {
    const root = project(baseline);
    const analysis = await analyzeProject(root);
    assert.ok(analysis.blueprint?.ok);
    const result = renderViolations(analysis.graph, analysis.blueprint.blueprint, { query, ...(analysis.baseline ? { baseline: analysis.baseline } : {}) });
    assert.ok(result.ok, result.text);
    return result.text;
  }
  const firstLine = (text: string) => text.split("\n")[0]!;

  test("all frozen: no violation listed, the frozen ones counted", async () => {
    const text = await render(FULL);
    assert.match(firstLine(text), /^Architecture check: 0 new violations from /);
    assert.match(firstLine(text), /; 4 frozen by blueprint-baseline\.json \(baseline="all" lists them\)\./);
    assert.ok(!text.includes(ORDER), text);
  });

  test('baseline="all" lists the frozen ones, marked', async () => {
    const text = await render(FULL, { baseline: "all" });
    assert.match(text, /domain-pure \[error\] layers: 2 violations from 2 types \(2 frozen\)\./);
    assert.match(text, /Invoice -> com\.shop\.web\.OrderView .*\(frozen\)|com\.shop\.domain\.Invoice -> com\.shop\.web\.OrderView.* \(frozen\)/);
    assert.match(text, /2 types: com\.shop\.domain\.Order -> com\.shop\.web\.OrderView -> com\.shop\.domain\.Order \(frozen\)/);
    assert.match(text, /Util \(frozen\)/);
    assert.match(text, /Scope: baseline="all"\./);
  });

  test("a new violation is listed and counted as new", async () => {
    const text = await render(fileOf([LINES.order, LINES.cycleOut, LINES.cycleBack, LINES.util]));
    assert.match(firstLine(text), /^Architecture check: 1 new violation \(1 error, 0 warnings\) from /);
    assert.match(firstLine(text), /; 3 frozen by blueprint-baseline\.json/);
    assert.match(text, /com\.shop\.domain\.Invoice -> com\.shop\.web\.OrderView/);
    assert.ok(!text.includes("(frozen)"), text);
  });

  test("a partly frozen cycle marks its new edges", async () => {
    const text = await render(fileOf([LINES.invoice, LINES.order, LINES.cycleOut, LINES.util]));
    assert.match(text, /com\.shop\.domain\.Order -> com\.shop\.web\.OrderView -> com\.shop\.domain\.Order \(1 new edge since the baseline\)/);
    assert.match(text, /com\.shop\.web\.OrderView -> com\.shop\.domain\.Order x2 \(new\)/);
    assert.ok(!/com\.shop\.domain\.Order -> com\.shop\.web\.OrderView x2 \(new\)/.test(text), text);
  });

  test("a package cycle is keyed by package edges, and its new edge is marked", async () => {
    const root = project(
      fileOf([
        LINES.invoice,
        LINES.order,
        `{"rule": "no-package-cycles", "kind": "cycle", "level": "package", "from": "com.shop.domain", "to": "com.shop.web"}`,
        LINES.cycleOut,
        LINES.cycleBack,
        LINES.util,
      ]),
    );
    writeFileSync(join(root, "blueprint.yml"), readFileSync(join(root, "blueprint.yml"), "utf8") + "\n  - id: no-package-cycles\n    type: no-cycles\n    level: package\n");
    const analysis = await analyzeProject(root);
    assert.ok(analysis.blueprint?.ok && analysis.baseline);
    const text = renderViolations(analysis.graph, analysis.blueprint.blueprint, { baseline: analysis.baseline }).text;
    assert.match(text, /^Architecture check: 1 new violation \(1 error, 0 warnings\) /);
    assert.match(text, /2 packages: com\.shop\.domain -> com\.shop\.web -> com\.shop\.domain \(1 new edge since the baseline\)/);
    assert.match(text, /- com\.shop\.web -> com\.shop\.domain \(\d+ type edges?\) \(new\)/);
    assert.match(text, /- com\.shop\.domain -> com\.shop\.web \(\d+ type edges?\)\n/);
  });

  test("stale entries are reported with what rerunning the command does", async () => {
    const gone = `{"rule": "domain-pure", "kind": "layer", "from": "${UTIL}", "to": "${VIEW}"}`;
    const text = await render(fileOf([LINES.invoice, LINES.order, LINES.cycleOut, LINES.cycleBack, gone, LINES.util]));
    assert.match(firstLine(text), /; 1 stale baseline entry\./);
    assert.match(text, /stale baseline entries: 1 entry in blueprint-baseline\.json matches no violation/);
    assert.match(text, /freezes every new violation too/);
    assert.match(text, /rule "domain-pure" layer: com\.shop\.misc\.Util -> com\.shop\.web\.OrderView/);
  });

  test("a file that cannot be used: every violation, and one line on why", async () => {
    const text = await render('{"version": 2, "violations": []}');
    assert.match(firstLine(text), /^Architecture check: 4 violations /);
    assert.match(firstLine(text), /blueprint-baseline\.json is not used \(version must be 1, got 2\), so existing violations are shown too\./);
  });

  test("without a file nothing changes", async () => {
    const text = await render(undefined);
    assert.match(firstLine(text), /^Architecture check: 4 violations /);
    assert.ok(!text.includes("baseline"), text);
  });

  test("a byte order mark does not make the file unusable", async () => {
    const text = await render(`\uFEFF${FULL}`);
    assert.match(firstLine(text), /^Architecture check: 0 new violations /);
  });
});

describe("the hook report with a baseline (ADR-0016)", () => {
  const ORDER_FILE = "src/main/java/com/shop/domain/Order.java";

  test("frozen violations of the changed types are not reported", async () => {
    const text = await reportChanges(project(FULL), [ORDER_FILE]);
    assert.ok(text !== undefined);
    assert.ok(!text.includes("Architecture violations"), text);
  });

  test("new ones are, under a title that says so", async () => {
    const text = await reportChanges(project(fileOf([LINES.invoice, LINES.cycleOut, LINES.cycleBack, LINES.util])), [ORDER_FILE]);
    assert.ok(text !== undefined);
    assert.match(text, /Architecture violations from the changed types, new since the baseline: 1 violation \(1 error, 0 warnings\)\. Fix them, or tell the user why they stay\.\n/);
    assert.ok(!text.includes("no baseline yet"), text);
  });

  test("a partly frozen cycle marks its new edge", async () => {
    const text = await reportChanges(project(fileOf([LINES.invoice, LINES.order, LINES.cycleOut, LINES.util])), [ORDER_FILE]);
    assert.ok(text !== undefined);
    assert.match(text, /com\.shop\.web\.OrderView -> com\.shop\.domain\.Order x2 \(new\)/);
  });

  test("stale entries are not the hook's to report", async () => {
    const gone = `{"rule": "domain-pure", "kind": "layer", "from": "${UTIL}", "to": "${VIEW}"}`;
    const text = await reportChanges(project(fileOf([LINES.invoice, LINES.order, LINES.cycleOut, LINES.cycleBack, gone, LINES.util])), [ORDER_FILE]);
    assert.ok(text !== undefined);
    assert.ok(!text.includes("stale"), text);
  });

  test("a file that cannot be used: everything, and one line on why", async () => {
    const text = await reportChanges(project("not json"), [ORDER_FILE]);
    assert.ok(text !== undefined);
    assert.match(text, /\nblueprint-baseline\.json is not used \(not valid JSON/);
    assert.match(text, /existing ones are listed too: the baseline is not used\)/);
    assert.match(text, /: 2 violations \(2 errors, 0 warnings\)/);
  });

  test("without a file the title says there is no baseline", async () => {
    const text = await reportChanges(project(), [ORDER_FILE]);
    assert.ok(text !== undefined);
    assert.match(text, /existing ones are listed too: there is no baseline yet\)/);
  });
});

describe("the baseline command (ADR-0016)", () => {
  test("writes the file, then counts what changed", async () => {
    const root = project();
    const first = await writeBaseline(root);
    assert.deepEqual(first, { code: 0, lines: [`Wrote ${FILE}: 5 entries freezing 4 violations.`, "It is new: commit it with blueprint.yml."] });
    assert.equal(readFileSync(join(root, FILE), "utf8"), FULL);

    assert.deepEqual((await writeBaseline(root)).lines[1], "0 added, 0 removed since the previous file.");

    const gone = `{"rule": "domain-pure", "kind": "layer", "from": "${UTIL}", "to": "${VIEW}"}`;
    writeFileSync(join(root, FILE), fileOf([LINES.invoice, LINES.cycleOut, LINES.cycleBack, gone, LINES.util]));
    assert.deepEqual((await writeBaseline(root)).lines[1], "1 added, 1 removed since the previous file.");
    assert.equal(readFileSync(join(root, FILE), "utf8"), FULL);
  });

  test("overwrites a file it cannot use, and says the counts are missing", async () => {
    const root = project("{ broken");
    const result = await writeBaseline(root);
    assert.equal(result.code, 0);
    assert.match(result.lines[1]!, /^The previous file could not be used \(not valid JSON .*\), so it was overwritten and what was added or removed is not counted\.$/);
    assert.equal(readFileSync(join(root, FILE), "utf8"), FULL);
  });

  test("says when the analysis was incomplete, since what it did not see is not frozen", async () => {
    const root = project();
    writeFileSync(join(root, "src/main/java/com/shop/domain/Broken.java"), "package com.shop.domain;\npublic class Broken {\n");
    const result = await writeBaseline(root);
    assert.equal(result.code, 0);
    assert.match(result.lines[2]!, /^Incomplete: 1 file with syntax errors.* Violations the analysis did not see are not frozen\.$/);
  });

  test("writes nothing without blueprint.yml", async () => {
    const root = project();
    rmSync(join(root, "blueprint.yml"));
    const result = await writeBaseline(root);
    assert.equal(result.code, 1);
    assert.match(result.lines[0]!, /^No blueprint\.yml in .*: there are no rules, so nothing was written\.$/);
    assert.equal(existsSync(join(root, FILE)), false);
  });

  test("writes nothing when blueprint.yml has problems, and keeps the old file", async () => {
    const root = project(FULL);
    writeFileSync(join(root, "blueprint.yml"), "version: 1\nrules:\n  - id: x\n    type: nope\n");
    const result = await writeBaseline(root);
    assert.equal(result.code, 1);
    assert.match(result.lines[0]!, /^blueprint\.yml has 1 problem, so nothing was written/);
    assert.ok(result.lines.length >= 2);
    assert.equal(readFileSync(join(root, FILE), "utf8"), FULL);
  });

  test("the entry point: baseline [--root DIR], usage errors exit 2", () => {
    const main = join(repo, "src", "cli", "main.ts");
    const root = project();
    const ok = spawnSync(process.execPath, [main, "baseline", "--root", root], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, `Wrote ${FILE}: 5 entries freezing 4 violations.\nIt is new: commit it with blueprint.yml.\n`);
    assert.equal(readFileSync(join(root, FILE), "utf8"), FULL);

    const here = spawnSync(process.execPath, [main, "baseline"], { encoding: "utf8", cwd: root });
    assert.equal(here.status, 0, here.stderr);
    assert.equal(here.stdout.split("\n")[1], "0 added, 0 removed since the previous file.");

    for (const args of [[], ["freeze"], ["baseline", "--root"], ["baseline", "--rot", root]]) {
      const bad = spawnSync(process.execPath, [main, ...args], { encoding: "utf8" });
      assert.equal(bad.status, 2, JSON.stringify(args));
      assert.match(bad.stderr, /usage: node dist\/cli\/main\.js baseline \[--root DIR\]/);
    }
  });
});
