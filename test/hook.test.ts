// The agent hook (ADR-0014): choosing the violations of the changed types, the report layout and
// its length guarantee, the report on fixtures/hook, and the Claude Code adapter.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { reportChanges } from "../src/change-report.ts";
import type { DependencyGraph, Dependency } from "../src/core/graph.ts";
import type { ChangeImpact } from "../src/core/impact.ts";
import { HOOK_BUDGET, renderHookReport, violationsOfChangedTypes } from "../src/core/output/hook-view.ts";
import type { CycleViolation, DependencyViolation, RuleReport, UnassignedViolation, Violation } from "../src/core/rules/engine.ts";
import { analysisRoot, record, RECORD_MAX_AGE_MS, recordFile, report } from "../src/hook/claude.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const fixture = join(repo, "fixtures", "hook");
const MAIN = "src/main/java/com/shop";

const dep = (from: string, to: string): Dependency => ({ from, to, kinds: ["uses"], count: 1, locations: [{ file: `${from}.java`, line: 1 }] });
const layerViolation = (from: string, to: string, rule = "layers"): DependencyViolation => ({
  rule,
  severity: "error",
  kind: "layer",
  from,
  to,
  fromGroup: "domain",
  toGroup: "web",
  allowed: [],
  dependency: dep(from, to),
});
const cycle = (level: CycleViolation["level"], members: string[], namespaces: string[]): CycleViolation => ({
  rule: "cycles",
  severity: "error",
  kind: "cycle",
  level,
  members,
  example: [...members, members[0]!],
  edges: [],
  namespaces,
  sourceTypes: members.length,
});
const unassigned = (type: string, namespace: string): UnassignedViolation => ({ rule: "unassigned-class", severity: "warning", kind: "unassigned", axis: "layer", type, namespace });

describe("violations of the changed types (ADR-0014)", () => {
  const namespaces: Record<string, string> = { "p.A": "p", "p.B": "p", "q.C": "q", "r.D": "r" };
  const of = (id: string) => namespaces[id];
  const changed = new Set(["p.A"]);

  test("each kind by its own rule", () => {
    const cases: [Violation, boolean, string][] = [
      [layerViolation("p.A", "q.C"), true, "a dependency from the changed type"],
      [layerViolation("q.C", "p.A"), false, "a dependency into the changed type: the fix is elsewhere"],
      [layerViolation("p.B", "q.C"), false, "a dependency from an unchanged type of the same package"],
      [unassigned("p.A", "p"), true, "the changed type in no layer"],
      [unassigned("p.B", "p"), false, "another type of its package in no layer"],
      [cycle("class", ["p.A", "q.C"], ["p", "q"]), true, "a class cycle through the changed type"],
      [cycle("class", ["p.B", "q.C"], ["p", "q"]), false, "a class cycle through its package but not through it"],
      [cycle("package", ["p", "q"], ["p", "q"]), true, "a package cycle across its package"],
      [cycle("module", ["m1", "m2"], ["q", "r"]), false, "a module cycle across other packages only"],
      [cycle("module", ["m1", "m2"], ["p", "r"]), true, "a module cycle across its package"],
    ];
    for (const [violation, chosen, why] of cases) {
      assert.deepEqual(violationsOfChangedTypes([violation], changed, of), chosen ? [violation] : [], why);
    }
  });

  test("a changed type the rule graph does not know (excluded from it) brings no package", () => {
    assert.deepEqual(violationsOfChangedTypes([cycle("package", ["p", "q"], ["p", "q"])], new Set(["x.Gone"]), of), []);
  });
});

describe("report on fixtures/hook (ADR-0014)", () => {
  test("a changed domain type: its violations, not its neighbour's; tests; direct dependents", async () => {
    const text = await reportChanges(fixture, [`${MAIN}/domain/Order.java`]);
    assert.ok(text);
    const lines = text.split("\n");
    // Order <- OrderView (direct); Invoice -> OrderView (distance 2); tests: OrderTest (direct), OrderViewTest (distance 2).
    assert.equal(
      lines[0],
      "blue-print: 1 Java file changed since the last report (1 type); 2 non-test types depend on them (1 direct, 1 indirect); 2 test types to run.",
    );
    // domain-pure: Order -> OrderView only (Invoice -> OrderView is not about the change); the class cycle Order <-> OrderView.
    assert.ok(lines.includes("Architecture violations from the changed types: 2 violations (2 errors, 0 warnings). Fix them, or tell the user why they stay (existing ones are listed too: there is no baseline yet)."));
    assert.ok(lines.some((l) => l.startsWith("- com.shop.domain.Order -> com.shop.web.OrderView [import,uses]")));
    assert.ok(lines.includes("### 2 types: com.shop.domain.Order -> com.shop.web.OrderView -> com.shop.domain.Order"));
    assert.ok(!text.includes("Invoice"));
    assert.ok(!text.includes("unassigned"));
    const tests = lines.indexOf("Tests to run: 2 test types. Run them, or list them for the user.");
    assert.ok(tests > 0);
    assert.ok(lines[tests + 1]!.startsWith("- com.shop.domain.OrderTest (direct) (src/test/java/com/shop/domain/OrderTest.java:4"));
    assert.equal(lines[tests + 2], "- com.shop.web.OrderViewTest (distance 2 via com.shop.web.OrderView)");
    assert.deepEqual(lines.slice(-3), [
      "Direct dependents of the changed types:",
      "- com.shop.domain.Order: 1 direct dependent (and 1 test type)",
      "For the dependents and the indirect impact, give these files to analyze_change_impact if the blue-print MCP server is available.",
    ]);
    // The rules come first, errors before warnings: violations, then tests, then dependents.
    assert.ok(lines.indexOf("Direct dependents of the changed types:") > tests);
  });

  test("a changed type in no layer: its own unassigned warning", async () => {
    const text = await reportChanges(fixture, [`${MAIN}/misc/Util.java`]);
    assert.ok(text);
    assert.ok(text.includes("1 violation (0 errors, 1 warning)"));
    assert.ok(text.split("\n").includes("- Util"));
    assert.ok(!text.includes("domain-pure"));
    assert.ok(text.includes("- com.shop.misc.Util: no non-test type depends on it"));
  });

  test("nothing to say: no Java type changed, or no violation, test or dependent", async () => {
    assert.equal(await reportChanges(fixture, ["README.md", `${MAIN}/domain/Gone.java`]), undefined);
    assert.equal(await reportChanges(join(repo, "fixtures", "impact"), ["src/main/java/com/shop/web/OrderController.java"]), undefined);
  });

  test("paths outside the root are dropped, the rest reported", async () => {
    const text = await reportChanges(fixture, [join(repo, "fixtures", "impact", "x.java"), join(fixture, MAIN, "domain", "Order.java")]);
    assert.ok(text?.startsWith("blue-print: 1 Java file changed"));
    assert.equal(await reportChanges(fixture, ["../impact/x.java"]), undefined);
  });

  test("over the file limit: the first 200 files, each once, and the rest counted", async () => {
    const missing = Array.from({ length: 201 }, (_, i) => `${MAIN}/gone/Gone${i}.java`);
    const text = await reportChanges(fixture, [`${MAIN}/domain/Order.java`, `${MAIN}/domain/Order.java`, ...missing]);
    assert.ok(text);
    assert.match(text.split("\n")[0]!, /^blue-print: 200 Java files changed since the last report \(1 type\);.* 199 changed files are not in the graph\. 2 more changed files not analyzed \(only the first 200 are\)\.$/);
  });
});

describe("report layout (ADR-0014)", () => {
  const graph = { nodes: [], edges: [], diagnostics: [], stats: {} } as unknown as DependencyGraph;
  const impact = (tests: number, direct: number): ChangeImpact => ({
    files: 1,
    changedTypes: [{ id: "p.A", test: false }],
    unmapped: [],
    impacted: Array.from({ length: tests }, (_, i) => ({ id: `t.T${String(i).padStart(3, "0")}`, distance: 2, via: "p.B", test: true })),
    direct: [{ changed: "p.A", edges: Array.from({ length: direct }, (_, i) => dep(`q.U${i}`, "p.A")), tests: 0 }],
    changedFileDiagnostics: [],
  });
  const rules = (count: number, ruleCount = 40): { ok: true; graph: DependencyGraph; report: RuleReport } => ({
    ok: true,
    graph,
    report: {
      violations: Array.from({ length: count }, (_, i) => layerViolation("p.A", `q.Target${String(i).padStart(3, "0")}${"x".repeat(150)}`, `rule${i % ruleCount}`)),
      rules: Array.from({ length: ruleCount }, (_, i) => ({ id: `rule${i}`, type: "layers" as const, severity: "error" as const })),
      scope: { inScope: 1, outOfScope: 0 },
      coverage: {},
      suppressed: 0,
      staleIgnores: [],
      unmatchedSelectors: [],
    },
  });

  test(`never more than ${HOOK_BUDGET} characters; every block ends with its omission line, and the hint stays`, () => {
    const text = renderHookReport({ impact: impact(500, 3), rules: rules(400) });
    assert.ok(text);
    assert.ok(text.length <= HOOK_BUDGET, `${text.length}`);
    const lines = text.split("\n");
    assert.ok(lines.every((l) => l.length <= 300));
    const cut = lines.find((l) => /^… and \d+ more violations$/.test(l));
    assert.ok(cut);
    // Each layer violation is one item line: shown plus omitted is all 400.
    const block = lines.slice(lines.findIndex((l) => l.startsWith("Architecture violations")), lines.indexOf(cut));
    assert.equal(block.filter((l) => l.startsWith("- ")).length + Number(/\d+/.exec(cut)![0]), 400);
    assert.ok(lines.some((l) => /^… and \d+ more test types$/.test(l)));
    assert.equal(lines.at(-1), "For the dependents and the indirect impact, give these files to analyze_change_impact if the blue-print MCP server is available.");
    // A rule head is written only with its first item: no head is the last line of its block.
    for (let i = 0; i < lines.length - 1; i++) {
      if (lines[i]!.startsWith("## ") || lines[i]!.startsWith("### ")) assert.ok(lines[i + 1]!.startsWith("### ") || lines[i + 1]!.startsWith("- "), lines[i]);
    }
  });

  test("a rule head never closes a block: it is written with its rule's first item or not at all", () => {
    // One violation per rule, so every item opens a rule: a block cut before an item cuts its heads too.
    const text = renderHookReport({ impact: impact(0, 1), rules: rules(80, 80) });
    assert.ok(text);
    const lines = text.split("\n");
    const cut = lines.findIndex((l) => /^… and \d+ more violations$/.test(l));
    assert.ok(cut > 0);
    assert.ok(lines[cut - 1]!.startsWith("- "), lines[cut - 1]);
    assert.ok(text.length <= HOOK_BUDGET);
  });

  test("the omission line counts violations, not lines: a cut cycle is one violation, said once", () => {
    // One class cycle through the changed type with 60 long edges: far more lines than fit.
    const members = Array.from({ length: 60 }, (_, i) => (i === 0 ? "p.A" : `q.Member${String(i).padStart(2, "0")}${"y".repeat(120)}`));
    const big: CycleViolation = {
      ...cycle("class", members, ["p", "q"]),
      edges: members.map((from, i) => ({ from, to: members[(i + 1) % members.length]!, typeEdges: 1, count: 1, locations: [{ file: `${from}.java`, line: 1 }] })),
    };
    const layered = Array.from({ length: 3 }, (_, i) => layerViolation("p.A", `q.Layer${i}`, "zz-layers"));
    const report: RuleReport = {
      violations: [big, ...layered],
      rules: [
        { id: "cycles", type: "no-cycles", severity: "error" },
        { id: "zz-layers", type: "layers", severity: "error" },
      ],
      scope: { inScope: 1, outOfScope: 0 },
      coverage: {},
      suppressed: 0,
      staleIgnores: [],
      unmatchedSelectors: [],
    };
    const text = renderHookReport({ impact: impact(0, 1), rules: { ok: true, graph, report } });
    assert.ok(text);
    assert.ok(text.includes("4 violations (4 errors, 0 warnings)"));
    // The cycle (60 edges) is ranked first and is cut; the three layer violations after it never start.
    assert.ok(text.split("\n").includes("… and 3 more violations; the cycle above is cut"), text);
    assert.ok(text.length <= HOOK_BUDGET);
  });

  test("a cycle cut with no violation after it: the cut is said alone", () => {
    const members = Array.from({ length: 60 }, (_, i) => (i === 0 ? "p.A" : `q.Member${String(i).padStart(2, "0")}${"y".repeat(120)}`));
    const big: CycleViolation = {
      ...cycle("class", members, ["p", "q"]),
      edges: members.map((from, i) => ({ from, to: members[(i + 1) % members.length]!, typeEdges: 1, count: 1, locations: [{ file: `${from}.java`, line: 1 }] })),
    };
    const report: RuleReport = {
      violations: [big],
      rules: [{ id: "cycles", type: "no-cycles", severity: "error" }],
      scope: { inScope: 1, outOfScope: 0 },
      coverage: {},
      suppressed: 0,
      staleIgnores: [],
      unmatchedSelectors: [],
    };
    const text = renderHookReport({ impact: impact(0, 1), rules: { ok: true, graph, report } });
    assert.ok(text);
    assert.ok(text.includes("1 violation (1 error, 0 warnings)"));
    assert.ok(text.split("\n").includes("… the cycle above is cut"), text);
  });

  test("blueprint.yml with problems and long lines: still within the budget", () => {
    const text = renderHookReport({ impact: impact(500, 3), rules: { ok: false, problems: 99 } });
    assert.ok(text);
    assert.ok(text.length <= HOOK_BUDGET, `${text.length}`);
    assert.equal(text.split("\n")[1], "blueprint.yml has 99 problems, so no rule was checked; detect_architecture_violation shows them.");
  });

  test("blueprint.yml with problems: one line, no violations block", () => {
    const text = renderHookReport({ impact: impact(1, 0), rules: { ok: false, problems: 2 } });
    assert.ok(text);
    assert.equal(text.split("\n")[1], "blueprint.yml has 2 problems, so no rule was checked; detect_architecture_violation shows them.");
    assert.ok(!text.includes("Architecture violations"));
  });

  test("nothing to say: no violation, no test, no non-test dependent", () => {
    assert.equal(renderHookReport({ impact: impact(0, 0), rules: rules(0) }), undefined);
    assert.equal(renderHookReport({ impact: impact(0, 0) }), undefined);
    assert.ok(renderHookReport({ impact: impact(0, 1) }));
  });
});

describe("Claude Code adapter (ADR-0014)", () => {
  const dirs: string[] = [];
  const fresh = () => {
    const dir = mkdtempSync(join(tmpdir(), "bp-hook-test-"));
    dirs.push(dir);
    return dir;
  };
  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const edit = (file: string, extra: Record<string, unknown> = {}) => ({ session_id: "s/1", cwd: "/work", tool_input: { file_path: file }, ...extra });

  test("record: .java files only, relative ones against cwd, one line each, in a file-name-safe session file", () => {
    const dir = fresh();
    record(edit("src/A.java"), dir);
    record(edit("README.md"), dir);
    record(edit("/abs/B.JAVA"), dir);
    record({ session_id: "s/1" }, dir);
    const file = recordFile(dir, "s/1");
    assert.equal(file, join(dir, "s_1.txt"));
    assert.deepEqual(readFileSync(file, "utf8").split("\n"), [resolve("/work", "src/A.java"), "/abs/B.JAVA", ""]);
  });

  test("record removes record files older than seven days", () => {
    const dir = fresh();
    mkdirSync(dir, { recursive: true });
    const old = join(dir, "old.txt");
    const recent = join(dir, "recent.txt.123.reporting");
    writeFileSync(old, "x\n");
    writeFileSync(recent, "x\n");
    const now = Date.now();
    utimesSync(old, new Date(now - RECORD_MAX_AGE_MS - 1000), new Date(now - RECORD_MAX_AGE_MS - 1000));
    record(edit("A.java"), dir, now);
    assert.deepEqual(readdirSync(dir).sort(), ["recent.txt.123.reporting", "s_1.txt"]);
  });

  test("report: takes the record once and holds the agent with the report", async () => {
    const dir = fresh();
    record(edit("/w/A.java"), dir);
    record(edit("/w/B.java"), dir);
    const seen: { root: string; files: readonly string[] }[] = [];
    const out = await report({ session_id: "s/1" }, dir, "/w", async (root, files) => (seen.push({ root, files }), "the report"));
    assert.deepEqual(JSON.parse(out!), { decision: "block", reason: "the report" });
    assert.deepEqual(seen, [{ root: "/w", files: ["/w/A.java", "/w/B.java"] }]);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(await report({ session_id: "s/1" }, dir, "/w", async () => assert.fail("no record, no analysis")), undefined);
  });

  test("report on a continuation does nothing and leaves the record for the next report", async () => {
    const dir = fresh();
    record(edit("/w/A.java"), dir);
    assert.equal(await report({ session_id: "s/1", stop_hook_active: true }, dir, "/w", async () => assert.fail("no analysis")), undefined);
    assert.ok(existsSync(recordFile(dir, "s/1")));
    assert.equal(await report({ session_id: "s/1" }, dir, "/w", async () => undefined), undefined);
    assert.deepEqual(readdirSync(dir), []);
  });

  test("the analysis root: --root, then CLAUDE_PROJECT_DIR, then the hook's cwd", () => {
    assert.equal(analysisRoot({ cwd: "/c" }, "/arg", { CLAUDE_PROJECT_DIR: "/env" }), resolve("/arg"));
    assert.equal(analysisRoot({ cwd: "/c" }, undefined, { CLAUDE_PROJECT_DIR: "/env" }), resolve("/env"));
    assert.equal(analysisRoot({ cwd: "/c" }, undefined, { CLAUDE_PROJECT_DIR: "" }), resolve("/c"));
  });

  test("the command: record then report through stdin and stdout; a bad input exits 0 with one stderr line", () => {
    const temp = fresh();
    // BLUEPRINT_CACHE=off: the report analyzes a fixture in place, which must stay free of caches (ADR-0017).
    const env = { ...process.env, TMP: temp, TEMP: temp, TMPDIR: temp, BLUEPRINT_CACHE: "off" };
    const run = (args: string[], input: string) => spawnSync(process.execPath, [join(repo, "src", "hook", "main.ts"), ...args], { input, env, encoding: "utf8", timeout: 120_000 });
    const rec = run(["record"], JSON.stringify({ session_id: "e2e", cwd: fixture, tool_input: { file_path: `${MAIN}/domain/Order.java` } }));
    assert.deepEqual([rec.status, rec.stdout, rec.stderr], [0, "", ""]);
    const rep = run(["report", "--root", fixture], JSON.stringify({ session_id: "e2e", cwd: temp, stop_hook_active: false }));
    assert.equal(rep.status, 0, rep.stderr);
    const output = JSON.parse(rep.stdout) as { decision: string; reason: string };
    assert.equal(output.decision, "block");
    assert.ok(output.reason.startsWith("blue-print: 1 Java file changed since the last report"));
    const bad = run(["record"], "{");
    assert.equal(bad.status, 0);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /^blue-print-hook: .+\n$/);
    const noRoot = run(["report", "--root"], "{}");
    assert.deepEqual([noRoot.status, noRoot.stdout], [0, ""]);
    assert.match(noRoot.stderr, /^blue-print-hook: --root needs a directory\n$/);
    const unknown = run(["nope"], "{}");
    assert.equal(unknown.status, 0);
    assert.match(unknown.stderr, /^blue-print-hook: unknown command "nope"/);
  });
});
