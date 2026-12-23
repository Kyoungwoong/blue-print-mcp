// The violation view (ADR-0007, ADR-0010). Expected text is written by hand.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { GraphBuilder } from "../src/core/graph.ts";
import type { DependencyGraph } from "../src/core/graph.ts";
import { EXAMPLE_BLUEPRINT, renderBlueprintProblems, renderMissingBlueprint, renderViolations } from "../src/core/output/violation-view.ts";
import { type Blueprint, parseBlueprint } from "../src/core/rules/config.ts";
import { analyzeProject } from "../src/project.ts";

const yaml = (...lines: string[]) => lines.join("\n") + "\n";
const cursorOf = (text: string) => /cursor="([^"]+)"/.exec(text)?.[1];
/** Heads and items, without source locations. */
const outline = (text: string) =>
  text
    .split("\n")
    .filter((l) => l.startsWith("#") || l.startsWith("- "))
    .map((l) => l.replace(/ \((?:src\/|F\.java)[^)]*\)$/, ""));

function load(text: string): Blueprint {
  const r = parseBlueprint(text);
  assert.ok(r.ok, r.ok ? "" : JSON.stringify(r.problems));
  return r.blueprint;
}

/** Types are ids ("a.b.T"); a leading "!" makes an external type. */
function graph(types: string[], edges: [string, string][]): DependencyGraph {
  const b = new GraphBuilder();
  for (const raw of types) {
    const external = raw.startsWith("!");
    const id = external ? raw.slice(1) : raw;
    const dot = id.lastIndexOf(".");
    b.addNode({ id, name: id.slice(dot + 1), namespace: dot < 0 ? "" : id.slice(0, dot), origin: external ? "external" : "source" });
  }
  edges.forEach(([from, to], i) => b.addEdge(from, to, "uses", { file: "F.java", line: i + 1 }));
  return b.build([], 1, 0, { total: 0, resolvedSource: 0, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
}

describe("violations of fixtures/rules", async () => {
  const project = await analyzeProject(fileURLToPath(new URL("../fixtures/rules", import.meta.url)));
  assert.ok(project.blueprint?.ok);
  const blueprint = project.blueprint.blueprint;

  test("one page: summary, then rules by severity and weight, unassigned and stale exceptions last", () => {
    const result = renderViolations(project.graph, blueprint);
    assert.equal(result.ok, true);
    const lines = result.text.split("\n");
    assert.equal(lines[0], "Architecture check: 6 violations (4 errors, 2 warnings) from 5 rules on 10 source types; 1 suppressed by ignore; 1 outside basePackage; 1 stale ignore.");
    assert.deepEqual(outline(result.text), [
      "## no-package-cycles [error] no-cycles (package): 1 cycle across 2 types. Package cycles block module separation.",
      "### 2 packages: com.shop.member.api -> com.shop.payment.api -> com.shop.member.api",
      "- com.shop.member.api -> com.shop.payment.api (1 type edge)",
      "- com.shop.payment.api -> com.shop.member.api (1 type edge)",
      "## module-boundary [error] modules: 2 violations from 2 types. Other modules use a module only through its api package.",
      "### member -> payment (allowed: none)",
      "- com.shop.member.api.MemberApi -> com.shop.payment.api.PaymentApi [import,uses] x2",
      "### order -> payment: not exposed (use packages: ..api..)",
      "- com.shop.order.core.OrderService -> com.shop.payment.internal.PaymentGateway [import,uses] x2",
      "## layer-direction [error] layers: 1 violation from 1 type. Controllers reach business logic only through services.",
      "### presentation -> infrastructure (allowed: application)",
      "- com.shop.order.controller.OrderController -> com.shop.order.repository.OrderRepository [import,uses] x3",
      "## pure-domain [warning] forbidden: 1 violation from 1 type. The domain model stays framework-free.",
      "### com.shop.order.domain -> jakarta.persistence",
      "- Order -> Entity [import,annotation] x2",
      "## unassigned-class [warning] layer: 1 class in no layer (9 of 10 assigned).",
      '### com.shop.order.helper: 1 class; declare it in a layer, e.g. packages: ["com.shop.order.helper.."]',
      "- OrderHelper",
      "## stale ignores: 1 exception in blueprint.yml silences nothing; remove it or fix its patterns (it may hide the next real violation).",
      "### blueprint.yml ignore entries that matched no violation",
      '- line 63: rule="pure-domain" from="com.shop.gone.." (Package removed long ago.)',
    ]);
  });

  test("narrowed to the package to fix: only violations that start there; stale exceptions hidden", () => {
    const result = renderViolations(project.graph, blueprint, { query: { namespaces: ["com.shop.order.."] } });
    assert.deepEqual(
      outline(result.text).filter((l) => l.startsWith("## ")),
      [
        // One type each now: declaration order decides.
        "## layer-direction [error] layers: 1 violation from 1 type. Controllers reach business logic only through services.",
        "## module-boundary [error] modules: 1 violation from 1 type. Other modules use a module only through its api package.",
        "## pure-domain [warning] forbidden: 1 violation from 1 type. The domain model stays framework-free.",
        "## unassigned-class [warning] layer: 1 class in no layer (9 of 10 assigned).",
      ],
    );
    // The summary keeps the full scale; the scope says what was narrowed.
    assert.match(result.text.split("\n")[0]!, /^Architecture check: 6 violations .* Scope: namespaces=\["com\.shop\.order\.\."\]\.$/);
    // A cycle is shown when any package it spans matches.
    assert.deepEqual(
      outline(renderViolations(project.graph, blueprint, { query: { namespaces: ["com.shop.payment.api"] } }).text).filter((l) => l.startsWith("## ")),
      ["## no-package-cycles [error] no-cycles (package): 1 cycle across 2 types. Package cycles block module separation."],
    );
  });

  test("by rule and by severity", () => {
    const warnings = renderViolations(project.graph, blueprint, { query: { severity: "warning" } });
    assert.deepEqual(outline(warnings.text).filter((l) => l.startsWith("## ")).map((l) => l.split(" ")[1]), ["pure-domain", "unassigned-class"]);
    const one = renderViolations(project.graph, blueprint, { query: { rules: ["pure-domain"] } });
    // Stale exceptions of the selected rule stay: they are about that rule's entries. Other rules' do not.
    assert.deepEqual(outline(one.text).filter((l) => l.startsWith("## ")).map((l) => l.split(" ")[1]), ["pure-domain", "stale"]);
    const other = renderViolations(project.graph, blueprint, { query: { rules: ["layer-direction"] } });
    assert.deepEqual(outline(other.text).filter((l) => l.startsWith("## ")).map((l) => l.split(" ")[1]), ["layer-direction"]);
  });
});

describe("violation view: order, heads and hints", () => {
  const LAYERS = [
    "version: 1",
    "layers:",
    "  a: { packages: ['a..'] }",
    "  b: { packages: ['b..'] }",
    "  c: { packages: ['c..'] }",
  ];

  test("declared rules by related types, then declaration order; unassigned axes after them however large", () => {
    const g = graph(
      ["a.X", "a.Y", "b.Z", "c.W", "u.U1", "u.U2", "u.U3", "u.U4"],
      [["a.X", "b.Z"], ["a.Y", "b.Z"], ["b.Z", "c.W"]],
    );
    const b = load(
      yaml(
        ...LAYERS,
        "rules:",
        "  - { id: first, type: forbidden, from: { layer: b }, to: { layer: c } }",
        "  - { id: second, type: forbidden, from: { layer: a }, to: { layer: b } }",
        "  - { id: third, type: forbidden, from: { packages: ['b..'] }, to: { packages: ['c..'] } }",
      ),
    );
    const heads = outline(renderViolations(g, b).text).filter((l) => l.startsWith("## "));
    assert.deepEqual(heads, [
      "## second [error] forbidden: 2 violations from 2 types.",
      "## first [error] forbidden: 1 violation from 1 type.",
      "## third [error] forbidden: 1 violation from 1 type.",
      "## unassigned-class [warning] layer: 4 classes in no layer (4 of 8 assigned).",
    ]);
  });

  test("a warning rule comes after every error rule, and the layer axis before the module axis on a tie", () => {
    const g = graph(["a.X", "b.Y", "z.U"], [["a.X", "b.Y"]]);
    const b = load(
      yaml(
        ...LAYERS,
        "modules:",
        "  ma: { packages: ['a..', 'b..'] }",
        "rules:",
        "  - { id: soft, type: layers, allow: {}, severity: warning }",
        "  - { id: hard, type: no-cycles, level: package }",
        "  - { id: harder, type: forbidden, from: { packages: ['z..'] }, to: { packages: ['a..'] } }",
      ),
    );
    const heads = outline(renderViolations(g, b).text).filter((l) => l.startsWith("## "));
    assert.deepEqual(heads, [
      "## soft [warning] layers: 1 violation from 1 type.",
      "## unassigned-class [warning] layer: 1 class in no layer (2 of 3 assigned).",
      "## unassigned-class [warning] module: 1 class in no module (2 of 3 assigned).",
      // The notices about the rule file follow the violations: LAYERS has a layer without classes here.
      "## unmatched selectors: 1 selector in blueprint.yml matches no class, so the rules that use it check nothing there. Fix its patterns if a package was renamed or mistyped. Otherwise do not delete it but ask the user: it may be for a package yet to be written, and the rules that use it report nothing for it until then.",
    ]);
    assert.equal(
      renderViolations(g, b).text.split("\n")[0],
      "Architecture check: 3 violations (0 errors, 3 warnings) from 4 rules (2 without violations) on 3 source types; 1 selector matches no class.",
    );
  });

  test("cycles of one rule: more members first, then by member names", () => {
    const g = graph(
      ["a.X", "b.Y", "c.A", "d.B", "e.C", "f.P", "g.Q"],
      [["a.X", "b.Y"], ["b.Y", "a.X"], ["f.P", "g.Q"], ["g.Q", "f.P"], ["c.A", "d.B"], ["d.B", "e.C"], ["e.C", "c.A"]],
    );
    const b = load(yaml("version: 1", "rules:", "  - { id: pc, type: no-cycles, level: package }"));
    assert.deepEqual(outline(renderViolations(g, b).text).filter((l) => l.startsWith("### ")), [
      "### 3 packages: c -> d -> e -> c",
      "### 2 packages: a -> b -> a",
      "### 2 packages: f -> g -> f",
    ]);
  });

  test("allowed targets: none, a few, or the first eight and a count", () => {
    const names = Array.from({ length: 11 }, (_, i) => `l${i}`);
    const g = graph(["x.X", "y.Y", "l0.A"], [["x.X", "y.Y"], ["l0.A", "y.Y"]]);
    const b = load(
      yaml(
        "version: 1",
        "layers:",
        "  x: { packages: ['x..'] }",
        "  y: { packages: ['y..'] }",
        ...names.map((n) => `  ${n}: { packages: ['${n}..'] }`),
        "rules:",
        `  - { id: d, type: layers, allow: { x: [${names.join(", ")}] } }`,
      ),
    );
    assert.deepEqual(outline(renderViolations(g, b).text).filter((l) => l.startsWith("### ")), [
      "### l0 -> y (allowed: none)",
      "### x -> y (allowed: l0, l1, l2, l3, l4, l5, l6, l7, and 3 more)",
      "### blueprint.yml selectors that matched no class", // l1 to l10
    ]);
  });

  test("a class cycle lists its type edges with locations; unassigned classes of the default package get a classNames hint", () => {
    const g = graph(["p.A", "p.B", "Loose"], [["p.A", "p.B"], ["p.B", "p.A"], ["p.B", "p.A"]]);
    const b = load(yaml("version: 1", "layers:", "  p: { packages: ['p..'] }", "rules:", "  - { id: cc, type: no-cycles, level: class }"));
    assert.deepEqual(outline(renderViolations(g, b).text), [
      "## cc [error] no-cycles (class): 1 cycle across 2 types.",
      "### 2 types: p.A -> p.B -> p.A",
      "- p.A -> p.B",
      "- p.B -> p.A x2",
      "## unassigned-class [warning] layer: 1 class in no layer (2 of 3 assigned).",
      "### (default): 1 class; declare it in a layer with classNames",
      "- Loose",
    ]);
    assert.match(renderViolations(g, b).text, /- p\.B -> p\.A x2 \(F\.java:2, :3\)/);
  });
});

describe("violation view: diagnostics (ADR-0011)", () => {
  test("only the counts by code and where to list them, no examples", () => {
    const b = new GraphBuilder();
    b.addNode({ id: "a.X", name: "X", namespace: "a", origin: "source" });
    b.addNode({ id: "b.Y", name: "Y", namespace: "b", origin: "source" });
    b.addEdge("a.X", "b.Y", "uses", { file: "F.java", line: 1 });
    const diagnostics = [
      { code: "unresolved" as const, file: "a/X.java", line: 2, message: "Ghost could not be resolved to a type.", name: "Ghost", count: 3 },
      { code: "external-candidate" as const, file: "a/X.java", line: 4, message: "", name: "Maybe", count: 1 },
      { code: "syntax-error" as const, file: "z/Z.java", line: 5, message: "", count: 1 },
    ];
    const g = b.build(diagnostics, 3, 1, { total: 100, resolvedSource: 96, resolvedExternal: 0, unresolved: 3, ambiguous: 0, externalCandidate: 1 });
    const text = renderViolations(g, load(yaml("version: 1", "rules:", "  - { id: no-b, type: forbidden, from: { packages: ['a..'] }, to: { packages: ['b..'] } }"))).text;
    const lines = text.split("\n");
    assert.match(lines[0]!, / Incomplete: 1 file with syntax errors, 3\.0% of references unresolved\.$/);
    assert.deepEqual(lines.slice(-2), [
      "",
      'Diagnostics: 1 syntax-error, 3 unresolved, 1 external-candidate. List them with get_dependency_graph section="diagnostics".',
    ]);
    assert.ok(!text.includes("Ghost"), "no example names");
  });
});

describe("violation view: narrowing errors", () => {
  const g = graph(["a.X", "b.Y"], [["a.X", "b.Y"]]);
  const b = load(yaml("version: 1", "layers:", "  a: { packages: ['a..'] }", "  b: { packages: ['b..'] }", "rules:", "  - { id: d, type: layers, allow: {} }"));

  test("an unknown rule id lists the rule ids", () => {
    assert.deepEqual(renderViolations(g, b, { query: { rules: ["e"] } }), {
      ok: false,
      text: [
        'Error (invalid-parameter): rules has ids that are not rules of blueprint.yml: "e".',
        "Next: Call again with rule ids from the list below, or omit rules.",
        "",
        "Rule ids (2):",
        '"d"',
        '"unassigned-class"',
      ].join("\n"),
    });
  });

  test("an invalid pattern, and a pattern that matches no package (closest first)", () => {
    assert.deepEqual(renderViolations(g, b, { query: { namespaces: ["a...b"] } }), {
      ok: false,
      text: [
        'Error (invalid-parameter): namespaces has an invalid pattern "a...b": it has an empty segment (use ".." for any segments, "." between names).',
        'Next: Call again with package patterns like "com.shop.order.." ("" is the default package).',
      ].join("\n"),
    });
    assert.deepEqual(renderViolations(g, b, { query: { namespaces: ["bb.."] } }), {
      ok: false,
      text: [
        'Error (invalid-parameter): namespaces has patterns that match no source package in scope: "bb..".',
        "Next: Call again with patterns for the packages below (closest first), or omit namespaces.",
        "",
        "Source packages in scope (2), closest first:",
        '"b"',
        '"a"',
      ].join("\n"),
    });
  });

  test("a bad severity or budget", () => {
    assert.match(renderViolations(g, b, { query: { severity: "fatal" as never } }).text, /^Error \(invalid-parameter\): severity must be one of error, warning, got "fatal"\./);
    assert.match(renderViolations(g, b, { budget: 100 }).text, /^Error \(invalid-parameter\): budget must be an integer from 5000 to 18000/);
  });

  test("overlapping selectors are a blueprint error, not a page", () => {
    const overlap = load(yaml("version: 1", "layers:", "  a: { packages: ['a..'] }", "  all: { packages: ['..'] }", "rules:", "  - { id: d, type: layers, allow: {} }"));
    const result = renderViolations(g, overlap);
    assert.equal(result.ok, false);
    assert.equal(
      result.text,
      [
        "Error (invalid-blueprint): blueprint.yml has 1 problem, so no rule was checked.",
        "Next: Fix the problems below in blueprint.yml (line and key path given), then call again.",
        "",
        "blueprint.yml:3 layers: 1 class matches more than one layer (a, all): a.X. Narrow the selectors so each class matches one layer.",
      ].join("\n"),
    );
  });
});

describe("violation view: pages", () => {
  // 60 violations of one rule with long names: a 5,000 budget needs several pages.
  const long = "Q".repeat(70);
  const types = Array.from({ length: 60 }, (_, i) => `a.${long}${i}`);
  const g = graph([...types, "b.T"], types.map((t) => [t, "b.T"] as [string, string]));
  const b = load(yaml("version: 1", "layers:", "  a: { packages: ['a..'] }", "  b: { packages: ['b..'] }", "rules:", "  - { id: d, type: layers, allow: {} }", "  - { id: other, type: no-cycles, level: package }"));

  test("the omission notice names the rule to narrow to, and the cursor walks every item once", () => {
    const first = renderViolations(g, b, { budget: 5000 });
    assert.ok(first.ok);
    assert.match(first.text, /\nOmitted: d has \d+ more items; narrow with rules=\["d"\]\.\n/);
    // Items only: the overview's group lines also start with "- ".
    const items = (text: string) => outline(text).filter((l) => l.startsWith("- ") && l.includes(" -> b.T"));
    const seen: string[] = items(first.text);
    let cursor = cursorOf(first.text);
    for (let page = 0; cursor && page < 20; page++) {
      const next = renderViolations(g, b, { budget: 5000, cursor });
      assert.ok(next.ok, next.text);
      seen.push(...items(next.text));
      cursor = cursorOf(next.text);
    }
    assert.equal(cursor, undefined);
    assert.equal(seen.length, 60);
    assert.equal(new Set(seen).size, 60);
  });

  test("a cursor with different explicit narrowing is refused; left out, the cursor's own is used", () => {
    const cursor = cursorOf(renderViolations(g, b, { budget: 5000 }).text)!;
    assert.match(renderViolations(g, b, { cursor, query: { severity: "warning" } }).text, /^Error \(invalid-parameter\): the narrowing parameters differ/);
    assert.equal(renderViolations(g, b, { cursor, query: { rules: [] } }).ok, true);
  });
});

describe("blueprint errors", () => {
  test("the example is a valid blueprint", () => {
    assert.equal(parseBlueprint(EXAMPLE_BLUEPRINT.join("\n")).ok, true);
  });

  test("no blueprint: example first, then the packages with the most types", () => {
    const text = renderMissingBlueprint(graph(["b.X", "a.Y", "a.Z", "Top", "!ext.E"], [])).text;
    assert.ok(text.startsWith("Error (no-blueprint): this project has no blueprint.yml, so there are no rules to check.\nNext: Create blueprint.yml at the project root"));
    assert.ok(text.endsWith(['Source packages (3), most types first:', '"a" (2 types)', '"" (1 type)', '"b" (1 type)'].join("\n")));
    assert.ok(text.includes(["Example:", ...EXAMPLE_BLUEPRINT].join("\n")));
  });

  test("problems: line and key path when known", () => {
    assert.equal(
      renderBlueprintProblems([
        { line: 4, path: "rules[0].allow", message: "m1" },
        { path: "project.sourceRoots", message: "m2" },
        { line: 1, path: "", message: "m3" },
      ]).text.split("\n").slice(3).join("\n"),
      ["blueprint.yml:4 rules[0].allow: m1", "blueprint.yml project.sourceRoots: m2", "blueprint.yml:1: m3"].join("\n"),
    );
  });
});
