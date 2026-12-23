// Selectors that match no class, and a basePackage that holds none (ADR-0021). Runs on copies of
// fixtures/selectors, whose correct blueprint.yml has two violations: dir OrderController ->
// OrderRepository and pure Order -> Component. Each test breaks the file in one place. Expected
// results are written by hand.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { reportChanges } from "../src/change-report.ts";
import { writeBaseline } from "../src/cli/baseline.ts";
import { type ViolationQuery, renderViolations } from "../src/core/output/violation-view.ts";
import { checkRules } from "../src/core/rules/engine.ts";
import { analyzeProject } from "../src/project.ts";

const fixture = fileURLToPath(new URL("../fixtures/selectors", import.meta.url));
const RULES = readFileSync(join(fixture, "blueprint.yml"), "utf8").replace(/\r\n/g, "\n");
const CONTROLLER = "src/main/java/com/shop/order/controller/OrderController.java";

const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function project(rules: string): string {
  const dir = mkdtempSync(join(tmpdir(), "blue-print-selectors-"));
  temps.push(dir);
  cpSync(fixture, dir, { recursive: true });
  writeFileSync(join(dir, "blueprint.yml"), rules);
  return dir;
}
/** The fixture's rules with each `from` replaced; a `from` that is not there fails the test. */
function edited(...changes: [from: string, to: string][]): string {
  return changes.reduce((text, [from, to]) => {
    assert.ok(text.includes(from), `blueprint.yml has no ${from}`);
    return text.replace(from, to);
  }, RULES);
}
const LAYER_TYPO: [string, string] = ["..repository..", "..repositry.."];
const OFF: [string, string] = ["rules:\n", "unassigned: { severity: off }\nrules:\n"];

async function check(rules: string) {
  const { graph, blueprint } = await analyzeProject(project(rules));
  assert.ok(blueprint?.ok, JSON.stringify(blueprint));
  return checkRules(graph, blueprint.blueprint);
}
/** `kind name (rules)` of each unmatched selector. */
async function unmatched(rules: string): Promise<string[]> {
  const r = await check(rules);
  assert.ok(r.ok, JSON.stringify(r));
  return r.report.unmatchedSelectors.map((s) => `${s.line} ${s.kind} ${s.name} (${s.rules.join(", ")})`);
}
async function render(root: string, query: ViolationQuery = {}): Promise<string> {
  const p = await analyzeProject(root);
  assert.ok(p.blueprint?.ok, JSON.stringify(p.blueprint));
  return renderViolations(p.graph, p.blueprint.blueprint, { query, ...(p.baseline ? { baseline: p.baseline } : {}) }).text;
}
const outline = (text: string) =>
  text
    .split("\n")
    .filter((l) => l.startsWith("#") || l.startsWith("- "))
    .map((l) => l.replace(/ \(src\/[^)]*\)$/, ""));
const firstLine = (text: string) => text.split("\n")[0]!;

describe("selectors that match no class (ADR-0021)", () => {
  test("the correct file has none", async () => {
    assert.deepEqual(await unmatched(RULES), []);
  });

  test("a layer, with the rules that use it, whether unassigned classes are reported or not", async () => {
    assert.deepEqual(await unmatched(edited(LAYER_TYPO)), ["8 layer infrastructure (dir)"]);
    assert.deepEqual(await unmatched(edited(LAYER_TYPO, OFF)), ["8 layer infrastructure (dir)"]);
  });

  test("a selector written in forbidden.from, at its rule's line", async () => {
    assert.deepEqual(await unmatched(edited(['from: { packages: ["..domain.."]', 'from: { packages: ["..domian.."]'])), ["11 from pure (pure)"]);
  });

  test("never one written in forbidden.to: nothing to match is what the rule asks for", async () => {
    assert.deepEqual(await unmatched(edited(["org.springframework..", "org.springframwork.."])), []);
  });

  test("not one dead pattern among live ones", async () => {
    assert.deepEqual(await unmatched(edited(['["..repository.."]', '["..repository..", "..persistence.."]'])), []);
  });

  test("a layer a forbidden rule names on either side is used by it", async () => {
    const rules = edited(LAYER_TYPO, ['from: { packages: ["..domain.."] }, to: { packages: ["org.springframework.."] }', "from: { layer: domain }, to: { layer: infrastructure }"]);
    assert.deepEqual(await unmatched(rules), ["8 layer infrastructure (dir, pure)"]);
    const from = edited(LAYER_TYPO, ['from: { packages: ["..domain.."] }', "from: { layer: infrastructure }"]);
    assert.deepEqual(await unmatched(from), ["8 layer infrastructure (dir, pure)"]);
  });

  test("a forbidden rule that names a layer does not use the module of the same name", async () => {
    const modules = 'modules:\n  infrastructure: { packages: ["com.shop.infra.."] }\nrules:\n';
    const named = (end: string) => edited(["rules:\n", modules], ['from: { packages: ["..domain.."] }', `from: { ${end}: infrastructure }`]);
    assert.deepEqual(await unmatched(named("layer")), []);
    assert.deepEqual(await unmatched(named("module")), ["10 module infrastructure (pure)"]);
  });

  test("a rule that is off uses nothing, and reporting unassigned classes is no use", async () => {
    assert.deepEqual(await unmatched(edited(LAYER_TYPO, ["id: dir,", "id: dir, severity: off,"])), []);
    assert.deepEqual(await unmatched(edited(['from: { packages: ["..domain.."]', 'from: { packages: ["..domian.."]'], ["id: pure,", "id: pure, severity: off,"])), []);
  });

  test("a module is used by modules rules and module-level cycles, not by other cycles", async () => {
    const modules = 'modules:\n  order: { packages: ["com.shop.order.."] }\n  payment: { packages: ["com.shop.payment.."] }\nrules:\n';
    const withRule = (rule: string) => edited(["rules:\n", `${modules}  - ${rule}\n`]);
    assert.deepEqual(await unmatched(withRule("{ id: m, type: modules, allow: {} }")), ["11 module payment (m)"]);
    assert.deepEqual(await unmatched(withRule("{ id: c, type: no-cycles, level: module }")), ["11 module payment (c)"]);
    assert.deepEqual(await unmatched(withRule("{ id: c, type: no-cycles, level: package }")), []);
  });

  test("a class outside basePackage does not count as a match", async () => {
    const rules = edited(["basePackage: com.shop", "basePackage: com.shop.order.service"]);
    assert.deepEqual(await unmatched(rules), ["5 layer presentation (dir)", "7 layer domain (dir)", "8 layer infrastructure (dir)", "11 from pure (pure)"]);
  });

  test("a project without source types reports none", async () => {
    const { blueprint } = await analyzeProject(project(RULES));
    assert.ok(blueprint?.ok);
    const empty = { nodes: [], edges: [], diagnostics: [] } as unknown as Parameters<typeof checkRules>[0];
    const r = checkRules(empty, blueprint.blueprint);
    assert.ok(r.ok);
    assert.deepEqual(r.report.unmatchedSelectors, []);
  });
});

describe("unmatched selectors in detect_architecture_violation (ADR-0021)", () => {
  const HEAD =
    "## unmatched selectors: 1 selector in blueprint.yml matches no class, so the rules that use it check nothing there. " +
    "Fix its patterns if a package was renamed or mistyped. Otherwise do not delete it but ask the user: it may be for a package yet to be written, and the rules that use it report nothing for it until then.";

  test("counted in the first line and listed after the violations", async () => {
    const text = await render(project(edited(LAYER_TYPO)));
    assert.equal(firstLine(text), "Architecture check: 2 violations (1 error, 1 warning) from 3 rules (1 without violations) on 4 source types; 1 selector matches no class.");
    assert.deepEqual(outline(text), [
      "## pure [error] forbidden: 1 violation from 1 type.",
      "### com.shop.order.domain -> org.springframework.stereotype",
      "- Order -> Component [import,annotation] x2",
      "## unassigned-class [warning] layer: 1 class in no layer (3 of 4 assigned).",
      '### com.shop.order.repository: 1 class; declare it in a layer, e.g. packages: ["com.shop.order.repository.."]',
      "- OrderRepository",
      HEAD,
      "### blueprint.yml selectors that matched no class",
      '- line 8: layer "infrastructure" packages=["..repositry.."] (used by: dir)',
    ]);
  });

  test("without a violation left, the notice is what is shown", async () => {
    const text = await render(project(edited(LAYER_TYPO, OFF, ['from: { packages: ["..domain.."]', 'from: { packages: ["..domian.."], classNames: ["*Entity"]'])));
    assert.equal(firstLine(text), "Architecture check: 0 violations from 2 rules (2 without violations) on 4 source types; 2 selectors match no class.");
    assert.deepEqual(outline(text), [
      "## unmatched selectors: 2 selectors in blueprint.yml match no class, so the rules that use them check nothing there. " +
        "Fix their patterns if a package was renamed or mistyped. Otherwise do not delete them but ask the user: they may be for packages yet to be written, and the rules that use them report nothing for them until then.",
      "### blueprint.yml selectors that matched no class",
      '- line 8: layer "infrastructure" packages=["..repositry.."] (used by: dir)',
      '- line 12: from of rule "pure" packages=["..domian.."] classNames=["*Entity"]',
    ]);
  });

  test("an only module without classes does change the result: the notice must not say otherwise", async () => {
    // With modules declared, every class in none of them is reported. The notice speaks of the rules that use it.
    const text = await render(project(edited(["rules:\n", 'modules:\n  payment: { packages: ["..payment.."] }\nrules:\n  - { id: m, type: modules, allow: {} }\n'])));
    assert.match(text, /^## unassigned-class \[warning\] module: 4 classes in no module \(0 of 4 assigned\)\.$/m);
    assert.ok(text.includes(HEAD), text);
    assert.doesNotMatch(text, /no result/);
  });

  test("with classes outside basePackage, the head says where none was matched", async () => {
    // The controller package exists, but outside basePackage: neither renamed nor yet to be written.
    const text = await render(project(edited(["basePackage: com.shop", "basePackage: com.shop.order.service"])));
    assert.match(firstLine(text), /; 3 outside basePackage; 4 selectors match no class\.$/);
    assert.ok(
      text.includes(
        "## unmatched selectors: 4 selectors in blueprint.yml match no class inside basePackage, so the rules that use them check nothing there. " +
          "Fix their patterns if a package was renamed or mistyped, or basePackage if it leaves the package out. Otherwise do not delete them but ask the user: they may be for packages yet to be written, and the rules that use them report nothing for them until then.",
      ),
      text,
    );
  });

  test("narrowing: hidden by packages and severity, and by rules that do not use it", async () => {
    const root = project(edited(LAYER_TYPO));
    const shows = async (query: ViolationQuery) => (await render(root, query)).includes("## unmatched selectors");
    assert.equal(await shows({ rules: ["dir"] }), true);
    assert.equal(await shows({ rules: ["pure"] }), false);
    assert.equal(await shows({ rules: ["unassigned-class"] }), false);
    assert.equal(await shows({ severity: "error" }), false);
    assert.equal(await shows({ namespaces: ["com.shop.."] }), false);
  });

  const BASELINE_NOTE = "Check the unmatched selectors first, and do not have the baseline command run again before that";
  test("a frozen violation that a mistyped layer hides is not called fixed without a warning", async () => {
    const root = project(RULES);
    assert.equal((await writeBaseline(root)).code, 0);
    writeFileSync(join(root, "blueprint.yml"), edited(LAYER_TYPO, OFF));
    const text = await render(root);
    assert.match(firstLine(text), /; 1 selector matches no class; 1 frozen by blueprint-baseline\.json .*; 1 stale baseline entry\.$/);
    assert.ok(text.includes(`${BASELINE_NOTE}: it belongs to a rule that uses one, so its violation may still be there.`), text);
    assert.ok(text.indexOf("## unmatched selectors") < text.indexOf("## stale baseline entries"));
  });

  test("a stale entry of a rule without unmatched selectors gets no such warning", async () => {
    const root = project(RULES);
    assert.equal((await writeBaseline(root)).code, 0);
    // dir uses the empty layer, but the stale entry is pure's.
    writeFileSync(join(root, "blueprint.yml"), edited(['["..repository.."]', '["..repository.."] }\n  batch: { packages: ["..batch.."]'], ["org.springframework..", "org.hibernate.."]));
    const text = await render(root);
    assert.match(text, /## unmatched selectors: 1 selector/);
    assert.match(text, /## stale baseline entries: 1 entry/);
    assert.ok(!text.includes(BASELINE_NOTE), text);
  });

  test("a stale exception of a rule that uses one: check the selector before removing it", async () => {
    const ignore = 'ignore:\n  - { rule: dir, to: "..repository..", reason: planned }\n  - { rule: pure, from: "..gone..", reason: old }\n';
    const NOTE = "Check the unmatched selectors first: 1 of these belongs to a rule that uses one, and may only look stale.";
    const broken = await render(project(edited(LAYER_TYPO) + ignore));
    assert.match(broken, /## stale ignores: 2 exceptions/);
    assert.ok(broken.includes(NOTE), broken);
    assert.ok(broken.indexOf("## unmatched selectors") < broken.indexOf("## stale ignores"));
    const correct = await render(project(RULES + ignore));
    assert.match(correct, /## stale ignores: 1 exception/);
    assert.ok(!correct.includes("unmatched selectors"), correct);
  });
});

describe("unmatched selectors elsewhere (ADR-0021)", () => {
  test("the baseline command writes the file and says so in one line", async () => {
    const one = await writeBaseline(project(edited(LAYER_TYPO, OFF)));
    assert.equal(one.code, 0);
    assert.deepEqual(one.lines.slice(2), [
      '1 selector in blueprint.yml matches no class: layer "infrastructure" (line 8). Its rules check nothing there, so violations it would show are not frozen; check it before committing the file.',
    ]);
    const correct = await writeBaseline(project(RULES));
    assert.equal(correct.lines.length, 2);
    const outside = await writeBaseline(project(edited(["basePackage: com.shop", "basePackage: com.shop.order.service"], OFF)));
    assert.match(outside.lines[2]!, /^4 selectors in blueprint\.yml match no class inside basePackage: layer "presentation" \(line 5\), layer "domain" \(line 7\), layer "infrastructure" \(line 8\) and 1 more\. Their rules/);
  });

  test("the hook says nothing about them", async () => {
    // The controller's only violation was with the layer that is empty now.
    const root = project(edited(LAYER_TYPO));
    assert.equal(await reportChanges(root, [join(root, CONTROLLER)]), undefined);
    const correct = project(RULES);
    assert.match((await reportChanges(correct, [join(correct, CONTROLLER)])) ?? "", /dir \[error\]/);
  });
});

describe("a basePackage that holds no source type (ADR-0021)", () => {
  const TYPO: [string, string] = ["basePackage: com.shop", "basePackage: com.shpo"];

  test("is a configuration problem naming packages there are", async () => {
    assert.deepEqual(await check(edited(TYPO)), {
      ok: false,
      problems: [
        {
          path: "project.basePackage",
          message:
            '"com.shpo" holds none of the 4 source types, so no rule would check anything. Set it to a package that holds them, or remove it. ' +
            "Source packages: com.shop.order.controller, com.shop.order.domain, com.shop.order.repository and 1 more.",
        },
      ],
    });
  });

  test("the tool answers with an error, the hook with one line, and the command writes nothing", async () => {
    const root = project(edited(TYPO));
    const text = await render(root);
    assert.match(text, /^Error \(invalid-blueprint\): blueprint\.yml has 1 problem, so no rule was checked\./);
    assert.match(text, /blueprint\.yml project\.basePackage: "com\.shpo" holds none/);
    // A changed type with a direct dependent, so that the hook has something to report on.
    const repository = join(root, "src/main/java/com/shop/order/repository/OrderRepository.java");
    assert.match((await reportChanges(root, [repository])) ?? "", /blueprint\.yml has 1 problem, so no rule was checked/);
    const written = await writeBaseline(root);
    assert.equal(written.code, 1);
    assert.match(written.lines[0]!, /^blueprint\.yml has 1 problem, so nothing was written/);
  });

  test("nothing to say in a project without source types, or when the caller allows it", async () => {
    const { graph, blueprint } = await analyzeProject(project(edited(TYPO)));
    assert.ok(blueprint?.ok);
    const empty = { nodes: [], edges: [], diagnostics: [] } as unknown as typeof graph;
    assert.equal(checkRules(empty, blueprint.blueprint).ok, true);
    const allowed = checkRules(graph, blueprint.blueprint, { allowEmptyBasePackage: true });
    assert.ok(allowed.ok);
    assert.deepEqual([allowed.report.violations, allowed.report.scope], [[], { inScope: 0, outOfScope: 4 }]);
  });
});
