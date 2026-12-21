import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { GraphBuilder, type DependencyGraph } from "../src/core/graph.ts";
import { parseBlueprint, type Blueprint, type BlueprintResult } from "../src/core/rules/config.ts";
import { checkRules, type RuleReport, type Violation } from "../src/core/rules/engine.ts";
import { analyzeJavaProject } from "../src/project.ts";
import { nameMatcher, namespaceMatcher, namespacePatternError, pathMatcher, pathPatternError } from "../src/core/rules/pattern.ts";

const problems = (r: BlueprintResult) => (r.ok ? [] : r.problems.map((p) => `${p.line ?? "-"} ${p.path}: ${p.message}`));
const yaml = (...lines: string[]) => lines.join("\n") + "\n";

describe("namespace patterns (ADR-0003 table, ADR-0009 grammar)", () => {
  const cases: [string, string[], string[]][] = [
    ["..service..", ["service", "com.x.order.service", "com.x.order.service.impl"], ["com.x.services", "com.x.order", ""]],
    ["com.x.order..", ["com.x.order", "com.x.order.domain", "com.x.order.a.b"], ["com.x", "com.x.orders", "org.com.x.order"]],
    ["com.x.*.api", ["com.x.order.api"], ["com.x.a.b.api", "com.x.api", "com.x.order.api.v1"]],
    ["com.x", ["com.x"], ["com.x.y", "com"]],
    ["..", ["", "a", "a.b.c"], []],
    ["a..b", ["a.b", "a.x.b", "a.x.y.b"], ["a", "b", "a.b.c", "x.a.b"]],
    ["..impl", ["impl", "a.b.impl"], ["a.impl.b"]],
    ["com.*Svc..", ["com.orderSvc", "com.Svc.x"], ["com.orderSvcs", "com"]],
  ];
  for (const [pattern, yes, no] of cases) {
    test(pattern, () => {
      const m = namespaceMatcher(pattern);
      for (const ns of yes) assert.equal(m(ns), true, `${pattern} should match "${ns}"`);
      for (const ns of no) assert.equal(m(ns), false, `${pattern} should not match "${ns}"`);
    });
  }

  test("invalid patterns are named, not guessed", () => {
    assert.deepEqual(
      ["", "a...b", "a. b", "a.-b", ".a", "a.", "....", "a....b"].map((p) => `${p}: ${namespacePatternError(p) ?? "ok"}`),
      [
        ": is empty",
        'a...b: has an empty segment (use ".." for any segments, "." between names)',
        "a. b: contains whitespace",
        'a.-b: has an invalid segment "-b"',
        '.a: has an empty segment (use ".." for any segments, "." between names)',
        'a.: has an empty segment (use ".." for any segments, "." between names)',
        '....: has an empty segment (use ".." for any segments, "." between names)',
        'a....b: has an empty segment (use ".." for any segments, "." between names)',
      ],
    );
    assert.throws(() => namespaceMatcher("a...b"), /has an empty segment/);
  });

  test("a long pattern against a deep name stays fast", () => {
    const m = namespaceMatcher("..a..a..a..a..a..a..b");
    const deep = Array.from({ length: 60 }, () => "a").join(".");
    const start = performance.now();
    assert.equal(m(deep), false);
    assert.ok(performance.now() - start < 200);
  });
});

describe("name and path globs", () => {
  test("simple names", () => {
    const m = nameMatcher("*RepositoryImpl");
    assert.deepEqual(["OrderRepositoryImpl", "RepositoryImpl", "OrderRepository", "RepositoryImplX"].map(m), [true, true, false, false]);
    assert.deepEqual(["A.B", "A$B"].map(nameMatcher("A.B")), [true, false]);
    // Every fixed part in order, and a middle part may not overlap the required end.
    assert.deepEqual(["AxBxC", "AxC", "ABC", "AxCxB"].map(nameMatcher("A*B*C")), [true, false, true, false]);
    assert.deepEqual(["ab", "abb", "abxb"].map(nameMatcher("*ab*b")), [false, true, true]);
  });

  test("many stars against a long name stay fast (no backtracking blow-up)", () => {
    const name = "a".repeat(60);
    const start = performance.now();
    assert.equal(nameMatcher("*a*a*a*a*a*a*a*b")(name), false);
    assert.equal(nameMatcher("*a*a*a*a*a*a*a*a")(name), true);
    assert.equal(pathMatcher("**/**/**/**/**/x")(Array.from({ length: 40 }, () => "d").join("/")), false);
    assert.ok(performance.now() - start < 100, `took ${performance.now() - start}ms`);
  });

  test("paths", () => {
    assert.deepEqual(["src/main/java", "a/src/main/java", "src/main/java/x"].map(pathMatcher("src/main/java")), [true, false, false]);
    assert.deepEqual(["a/src/main/java", "src/main/java", "a/b/src/main/java"].map(pathMatcher("*/src/main/java")), [true, false, false]);
    assert.deepEqual(["x/generated/A.java", "generated/A.java", "x/gen/A.java"].map(pathMatcher("**/generated/**")), [true, true, false]);
    assert.deepEqual(["/abs", "C:/x", "a\\b", "a/../b", "ok/*"].map((p) => pathPatternError(p) ?? "ok"), [
      "must be relative to the project root",
      "must be relative to the project root",
      'must use "/" as the separator',
      'must not contain ".."',
      "ok",
    ]);
  });
});

const MINIMAL = yaml(
  "version: 1",
  "layers:",
  "  web: { packages: ['..web..'], annotations: [RestController] }",
  "  core: { packages: ['..core..'] }",
  "rules:",
  "  - id: direction",
  "    type: layers",
  "    allow: { web: [core] }",
  "    reason: >",
  "      Web talks to core,",
  "      never the other way.",
);

describe("default project scope (ADR-0012)", () => {
  const projectOf = (project: string) => {
    const r = parseBlueprint(`version: 1\n${project}\nlayers:\n  a: { packages: ["a.."] }\n`);
    assert.ok(r.ok, problems(r).join("\n"));
    return r.blueprint.project;
  };

  test("the two defaults come together: the default exclude only when neither key is written", () => {
    const defaults = { sourceRoots: ["**/src/main/java"], exclude: ["**/src/test/**", "buildSrc/**"], excludeIsDefault: true };
    assert.deepEqual(projectOf("project: { basePackage: com.x }"), { ...defaults, basePackage: "com.x" });
    // Written roots are the user's: a default exclude would drop src/test/java without a word.
    assert.deepEqual(projectOf("project: { sourceRoots: [src/main/java, src/test/java] }"), { sourceRoots: ["src/main/java", "src/test/java"], exclude: [] });
    // A written exclude replaces the default one; an empty list turns it off.
    assert.deepEqual(projectOf("project: { exclude: ['**/gen/**'] }"), { sourceRoots: ["**/src/main/java"], exclude: ["**/gen/**"] });
    assert.deepEqual(projectOf("project: { exclude: [] }"), { sourceRoots: ["**/src/main/java"], exclude: [] });
  });
});

describe("blueprint.yml loading (ADR-0009)", () => {
  test("a valid file with defaults filled in", () => {
    const r = parseBlueprint(MINIMAL);
    assert.ok(r.ok, problems(r).join("\n"));
    const b = r.blueprint;
    // ADR-0012: every depth of src/main/java, without test sources and Gradle build logic.
    assert.deepEqual(b.project, { sourceRoots: ["**/src/main/java"], exclude: ["**/src/test/**", "buildSrc/**"], excludeIsDefault: true });
    assert.equal(b.unassigned, "warning");
    assert.deepEqual(b.layers, [
      { name: "web", selector: { packages: ["..web.."], annotations: ["RestController"], classNames: [] }, line: 3 },
      { name: "core", selector: { packages: ["..core.."], annotations: [], classNames: [] }, line: 4 },
    ]);
    assert.deepEqual(b.rules, [
      { id: "direction", type: "layers", severity: "error", reason: "Web talks to core, never the other way.", line: 6, allow: new Map([["web", ["core"]]]) },
    ]);
    assert.deepEqual(b.modules, []);
    assert.deepEqual(b.ignore, []);
  });

  test("every rule type, endpoint form, project setting and exception", () => {
    const r = parseBlueprint(
      yaml(
        "version: 1",
        "project:",
        "  sourceRoots: ['*/src/main/java']",
        "  basePackage: com.shop",
        "  exclude: ['**/generated/**']",
        "layers:",
        "  domain: { packages: ['..domain..'] }",
        "modules:",
        "  order: { packages: ['com.shop.order..'] }",
        "  pay: { packages: ['com.shop.pay..'] }",
        "unassigned: { severity: off }",
        "rules:",
        "  - { id: mods, type: modules, allow: { order: [pay] }, expose: ['..api..'], severity: warning }",
        "  - { id: pure, type: forbidden, from: { layer: domain }, to: { packages: ['org.springframework..'] } }",
        "  - { id: no-mod-out, type: forbidden, from: { module: pay }, to: { classNames: ['*Impl'] } }",
        "  - { id: cyc, type: no-cycles, level: module }",
        "ignore:",
        "  - { rule: pure, from: 'com.shop.legacy..', reason: legacy }",
        "  - { rule: unassigned-class, from: 'x..', reason: generated }",
      ),
    );
    assert.ok(r.ok, problems(r).join("\n"));
    const b = r.blueprint;
    assert.deepEqual(b.project, { sourceRoots: ["*/src/main/java"], exclude: ["**/generated/**"], basePackage: "com.shop" });
    assert.equal(b.unassigned, "off");
    assert.deepEqual(
      b.rules.map((x) => ({ ...x, line: 0 })),
      [
        { id: "mods", type: "modules", severity: "warning", line: 0, allow: new Map([["order", ["pay"]]]), expose: ["..api.."] },
        { id: "pure", type: "forbidden", severity: "error", line: 0, from: { layer: "domain" }, to: { selector: { packages: ["org.springframework.."], annotations: [], classNames: [] } } },
        { id: "no-mod-out", type: "forbidden", severity: "error", line: 0, from: { module: "pay" }, to: { selector: { packages: [], annotations: [], classNames: ["*Impl"] } } },
        { id: "cyc", type: "no-cycles", severity: "error", line: 0, level: "module" },
      ],
    );
    assert.deepEqual(b.ignore, [
      { rule: "pure", from: "com.shop.legacy..", reason: "legacy", line: 18 },
      { rule: "unassigned-class", from: "x..", reason: "generated", line: 19 },
    ]);
  });

  test("all problems at once, each with its line and key path", () => {
    const r = parseBlueprint(
      yaml(
        "version: 2",
        "layer:",
        "  web: { packages: ['..web..'] }",
        "layers:",
        "  web: { packages: ['..web..', 'a...b'], annotation: [X] }",
        "  core: {}",
        "rules:",
        "  - id: direction",
        "    type: layers",
        "    allow: { web: [core, presentaton] }",
        "    severity: fatal",
        "  - id: direction",
        "    type: forbiden",
        "  - id: f",
        "    type: forbidden",
        "    from: { layer: web, packages: ['x..'] }",
        "    to: { module: order }",
        "  - { id: c, type: no-cycles, level: module, allow: {} }",
        "ignore:",
        "  - { rule: nope, from: 'x..' }",
        "  - { rule: direction, reason: r }",
      ),
    );
    assert.deepEqual(problems(r), [
      "1 version: must be 1.",
      "2 layer: is not a known key here. Known keys: version, project, layers, modules, unassigned, rules, ignore.",
      '5 layers.web.packages[1]: "a...b" has an empty segment (use ".." for any segments, "." between names).',
      "5 layers.web.annotation: is not a known key here. Known keys: packages, annotations, classNames.",
      "6 layers.core: needs at least one of packages, annotations, classNames.",
      '10 rules[0].allow.web[1]: "presentaton" is not a declared layer (declared: web, core).',
      '11 rules[0].severity: must be one of "error", "warning", "off".',
      '12 rules[1].id: "direction" is already the id of rules[0].',
      '13 rules[1].type: must be one of "layers", "modules", "forbidden", "no-cycles".',
      "16 rules[2].from: must be exactly one of: layer: <name>, module: <name>, or a selector (packages, annotations, classNames).",
      '17 rules[2].to.module: "order" is not a declared module (no modules are declared).',
      "18 rules[3].level: module-level cycles need modules to be declared.",
      "18 rules[3].allow: is not a key of a no-cycles rule. Keys: id, type, severity, reason, level.",
      "20 ignore[0]: needs a reason: an exception must say why it exists.",
      '20 ignore[0].rule: "nope" is not a rule id (rules: direction, f, c, unassigned-class).',
      "21 ignore[1]: needs from or to (a package pattern) saying which part of the rule it silences.",
    ]);
  });

  test("YAML-level problems: syntax, duplicate keys, several documents, aliases, empty file", () => {
    // The parser reports an unclosed flow sequence where it notices it: the next line.
    assert.deepEqual(problems(parseBlueprint("version: 1\nlayers: [a\nrules: []\n")).map((p) => p.split(" ")[0]), ["3"]);
    assert.deepEqual(problems(parseBlueprint("version: 1\nversion: 1\n")), ["2 : Map keys must be unique"]);
    assert.deepEqual(problems(parseBlueprint("version: 1\n---\nversion: 1\n")), ["2 : must hold one YAML document (remove the extra ---)."]);
    assert.deepEqual(problems(parseBlueprint("version: 1\nlayers:\n  a: &x { packages: ['a..'] }\n  b: *x\n")), [
      "4 : anchors and aliases (*name) are not supported; write the values out.",
    ]);
    assert.deepEqual(problems(parseBlueprint("")), ["- : is empty; it needs at least version: 1 and some layers or modules with rules."]);
    assert.deepEqual(problems(parseBlueprint("version: 1\n")), ["1 : declares nothing to check: add layers or modules and rules."]);
  });

  test("rules that need declarations, and exceptions with a target where there is none", () => {
    assert.deepEqual(
      problems(
        parseBlueprint(
          yaml(
            "version: 1",
            "rules:",
            "  - { id: l, type: layers, allow: {} }",
            "  - { id: m, type: modules, allow: {} }",
            "  - { id: c, type: no-cycles, level: package }",
            "ignore:",
            "  - { rule: c, from: 'a..', to: 'b..', reason: r }",
            "  - { rule: unassigned-class, to: 'b..', reason: r }",
            "  - { rule: l, from: 'a..', to: 'b..', reason: r }",
          ),
        ),
      ),
      [
        "3 rules[0].type: a layers rule needs layers to be declared.",
        "4 rules[1].type: a modules rule needs modules to be declared.",
        "7 ignore[0].to: cannot be used here: a cycle has no target; match it with from only.",
        "8 ignore[1].to: cannot be used here: an unassigned class has no target; match it with from only.",
      ],
    );
  });

  test("a rejected layer name or selector does not cascade into undeclared-name problems", () => {
    assert.deepEqual(
      problems(
        parseBlueprint(
          yaml(
            "version: 1",
            "layers:",
            "  'web ui': { packages: ['a..'] }",
            "  core: { packages: [] }",
            "  svc: ['a..']",
            "rules:",
            "  - { id: d, type: layers, allow: { 'web ui': [core, svc] } }",
            "  - { id: f, type: forbidden, from: { layer: core }, to: { layer: svc } }",
          ),
        ),
      ),
      [
        "3 layers.web ui: names must not contain whitespace.",
        "4 layers.core: needs at least one of packages, annotations, classNames with a value.",
        "5 layers.svc: must be a mapping (key: value).",
      ],
    );
    // An empty name is rejected, yet the section still declared a layer.
    assert.deepEqual(problems(parseBlueprint(yaml("version: 1", "layers:", "  '': { packages: ['a..'] }", "  core: { packages: ['c..'] }", "rules:", "  - { id: l, type: layers, allow: { core: [x] } }"))), [
      "3 layers: names must not be empty.",
      '6 rules[0].allow.core[0]: "x" is not a declared layer (declared: core).',
    ]);
    assert.deepEqual(problems(parseBlueprint(yaml("version: 1", "layers:", "  '': { packages: ['a..'] }", "rules:", "  - { id: l, type: layers, allow: {} }"))), ["3 layers: names must not be empty."]);
    // Layers alone are something to check; a rejected one is not "nothing declared".
    assert.deepEqual(problems(parseBlueprint(yaml("version: 1", "layers:", "  'web ui': { packages: ['a..'] }"))), ["3 layers.web ui: names must not contain whitespace."]);
  });

  test("an exception that matches everything: told once, and what to narrow", () => {
    assert.deepEqual(
      problems(
        parseBlueprint(
          yaml(
            "version: 1",
            "layers:",
            "  a: { packages: ['a..'] }",
            "rules:",
            "  - { id: d, type: layers, allow: {} }",
            "  - { id: c, type: no-cycles, level: package }",
            "ignore:",
            "  - { rule: d, from: '..', to: 'b...', reason: r }",
            "  - { rule: d, from: 'a...', to: '..', reason: r }",
            "  - { rule: c, from: '..', reason: r }",
            "  - { rule: unassigned-class, from: '..', reason: r }",
            "  - { rule: c, to: '..', reason: r }",
          ),
        ),
      ),
      [
        '8 ignore[0].to: "b..." has an empty segment (use ".." for any segments, "." between names).',
        '9 ignore[1].from: "a..." has an empty segment (use ".." for any segments, "." between names).',
        "10 ignore[2]: matches everything the rule reports; narrow from to the packages the exception is for.",
        "11 ignore[3]: matches everything the rule reports; narrow from to the packages the exception is for.",
        "12 ignore[4].to: cannot be used here: a cycle has no target; match it with from only.",
      ],
    );
  });

  test("selectors and exceptions that could never match, or would match everything", () => {
    assert.deepEqual(
      problems(
        parseBlueprint(
          yaml(
            "version: 1",
            "layers:",
            "  '': { packages: ['a..'] }",
            "  web: { packages: [], annotations: [] }",
            "  app: { annotations: ['@Service', '.Service', 'Service.', 'a..b', 'org.x.Svc'] }",
            "  'a b': { packages: ['ab..'] }",
            "rules:",
            "  - { id: d, type: layers, allow: {} }",
            "ignore:",
            "  - { rule: d, from: '..', reason: r }",
            "  - { rule: d, from: '..', to: '..', reason: r }",
            "  - { rule: d, from: 'a.legacy..', to: '..', reason: narrow by from }",
            "  - { rule: d, from: '..', to: 'b.x..', reason: narrow by to }",
          ),
        ),
      ),
      [
        "3 layers: names must not be empty.",
        "4 layers.web: needs at least one of packages, annotations, classNames with a value.",
        '5 layers.app.annotations[0]: "@Service" must be a name or a qualified name, without @ or wildcards.',
        '5 layers.app.annotations[1]: ".Service" must be a name or a qualified name, without @ or wildcards.',
        '5 layers.app.annotations[2]: "Service." must be a name or a qualified name, without @ or wildcards.',
        '5 layers.app.annotations[3]: "a..b" must be a name or a qualified name, without @ or wildcards.',
        '6 layers.a b: names must not contain whitespace.',
        "10 ignore[0]: matches every dependency of the rule; narrow from or to to the packages the exception is for.",
        "11 ignore[1]: matches every dependency of the rule; narrow from or to to the packages the exception is for.",
      ],
    );
  });

  test("values of the wrong shape", () => {
    assert.deepEqual(
      problems(
        parseBlueprint(
          yaml(
            "version: 1",
            "project: { sourceRoots: [], basePackage: 'com.x..', exclude: '/abs' }",
            "layers:",
            "  web: { packages: '..web..' }",
            "rules:",
            "  - { id: unassigned-class, type: no-cycles, level: package }",
            "  - { id: 'a b', type: forbidden, from: { layer: web } }",
            "  - { id: l, type: layers, allow: { web: [web] }, reason: '' }",
          ),
        ),
      ),
      [
        "2 project.sourceRoots: must name at least one directory.",
        '2 project.basePackage: "com.x.." must be a package name, not a pattern.',
        '2 project.exclude: must be a list of strings, e.g. ["..service.."].',
        '4 layers.web.packages: must be a list of strings, e.g. ["..service.."].',
        '6 rules[0].id: "unassigned-class" is reserved for classes no layer or module matches.',
        "7 rules[1]: a forbidden rule needs to.",
        "7 rules[1].id: must not contain whitespace.",
        "8 rules[2].reason: must be a non-empty string.",
      ],
    );
  });
});

// ---- engine -------------------------------------------------------------------------------

const fixtureDir = (name: string) => fileURLToPath(new URL(`../fixtures/${name}/`, import.meta.url));

function show(v: Violation): string {
  switch (v.kind) {
    case "cycle":
      return `${v.severity} ${v.rule} cycle(${v.level}) ${v.example.join(" -> ")} | ${v.edges.map((e) => `${e.from}->${e.to} x${e.count}`).join(", ")}`;
    case "unassigned":
      return `${v.severity} ${v.rule} ${v.axis} ${v.type}`;
    default:
      return `${v.severity} ${v.rule} ${v.kind} ${v.from} -> ${v.to} (${v.fromGroup} -> ${v.toGroup}; allowed: ${v.allowed.join(", ")})`;
  }
}

function load(text: string): Blueprint {
  const r = parseBlueprint(text);
  assert.ok(r.ok, problems(r).join("\n"));
  return r.blueprint;
}

/** Types are ids ("a.b.T"); a leading "!" makes an external type. Markers after "@". */
function graph(types: string[], edges: [string, string][]): DependencyGraph {
  const b = new GraphBuilder();
  for (const spec of types) {
    const [raw, ...markers] = spec.split("@");
    const external = raw!.startsWith("!");
    const id = external ? raw!.slice(1) : raw!;
    const dot = id.lastIndexOf(".");
    b.addNode({ id, name: id.slice(dot + 1), namespace: dot < 0 ? "" : id.slice(0, dot), origin: external ? "external" : "source" });
    for (const m of markers) b.addMarker(id, m);
  }
  edges.forEach(([from, to], i) => b.addEdge(from, to, "uses", { file: "F.java", line: i + 1 }));
  return b.build([], 1, 0, { total: 0, resolvedSource: 0, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
}

function report(g: DependencyGraph, b: Blueprint): RuleReport {
  const r = checkRules(g, b);
  assert.ok(r.ok, r.ok ? "" : r.problems.map((p) => p.message).join("\n"));
  return r.report;
}

describe("rule engine on fixtures/rules (expected results written by hand)", async () => {
  const g = await analyzeJavaProject(fixtureDir("rules"));
  const b = load(readFileSync(join(fixtureDir("rules"), "blueprint.yml"), "utf8"));
  const r = report(g, b);

  test("every planted violation, in severity and rule order", () => {
    assert.deepEqual(r.violations.map(show), [
      "error layer-direction layer com.shop.order.controller.OrderController -> com.shop.order.repository.OrderRepository (presentation -> infrastructure; allowed: application)",
      "error no-package-cycles cycle(package) com.shop.member.api -> com.shop.payment.api -> com.shop.member.api | com.shop.member.api->com.shop.payment.api x2, com.shop.payment.api->com.shop.member.api x2",
      "error module-boundary module com.shop.member.api.MemberApi -> com.shop.payment.api.PaymentApi (member -> payment; allowed: )",
      "error module-boundary not-exposed com.shop.order.core.OrderService -> com.shop.payment.internal.PaymentGateway (order -> payment; allowed: ..api..)",
      "warning pure-domain forbidden com.shop.order.domain.Order -> jakarta.persistence.Entity (com.shop.order.domain -> jakarta.persistence; allowed: )",
      "warning unassigned-class layer com.shop.order.helper.OrderHelper",
    ]);
  });

  test("scope, coverage, the silenced legacy violation and the stale exception", () => {
    assert.deepEqual(r.scope, { inScope: 10, outOfScope: 1 });
    assert.deepEqual(r.coverage, { layer: { assigned: 9, unassigned: 1 }, module: { assigned: 10, unassigned: 0 } });
    assert.equal(r.suppressed, 1);
    assert.deepEqual(r.staleIgnores, [{ rule: "pure-domain", from: "com.shop.gone..", reason: "Package removed long ago.", line: 63 }]);
    assert.deepEqual(
      r.rules.map((x) => `${x.id} ${x.type} ${x.severity}${x.reason ? " +reason" : ""}`),
      ["layer-direction layers error +reason", "no-package-cycles no-cycles error +reason", "pure-domain forbidden warning +reason", "module-boundary modules error +reason", "unassigned-class unassigned warning"],
    );
  });
});

describe("rule engine semantics (ADR-0003, ADR-0009)", () => {
  test("a module-level cycle is silenced when every class of its modules is inside from", () => {
    const g = graph(["x.a.A", "x.b.B", "y.C"], [["x.a.A", "x.b.B"], ["x.b.B", "x.a.A"], ["x.b.B", "y.C"], ["y.C", "x.b.B"]]);
    const mods = ["version: 1", "modules:", "  ma: { packages: ['x.a..'] }", "  mb: { packages: ['x.b..', 'y..'] }", "  mc: { packages: ['z..'] }", "rules:", "  - { id: mc, type: no-cycles, level: module }"];
    const silenced = report(g, load(yaml(...mods, "ignore:", "  - { rule: mc, from: 'x..', reason: r }")));
    // mb also holds y.C, outside x..: the cycle stays and the exception is stale.
    assert.deepEqual(silenced.violations.map(show), ["error mc cycle(module) ma -> mb -> ma | ma->mb x1, mb->ma x1"]);
    assert.deepEqual(silenced.staleIgnores.map((e) => e.reason), ["r"]);
    const wide = report(g, load(yaml(...mods.map((l) => l.replace("'x.b..', 'y..'", "'x.b..'")), "ignore:", "  - { rule: mc, from: 'x..', reason: r }")));
    // Without y.., mb is only x.b: the cycle is silenced (y.C is now simply unassigned).
    assert.deepEqual(wide.violations.map(show), ["warning unassigned-class module y.C"]);
    assert.equal(wide.suppressed, 1);
    assert.deepEqual(wide.staleIgnores, []);
  });

  test("one large module maps in linear time", () => {
    const types = Array.from({ length: 40000 }, (_, i) => `m.p${i}.T${i}`);
    const g = graph(types, []);
    const b = load(yaml("version: 1", "modules:", "  m: { packages: ['m..'] }", "rules:", "  - { id: mc, type: no-cycles, level: module }", "ignore:", "  - { rule: mc, from: 'm..', reason: r }"));
    const start = performance.now();
    report(g, b);
    assert.ok(performance.now() - start < 1000, `took ${Math.round(performance.now() - start)}ms`);
  });

  test("an exception for a rule that is off is not called stale", () => {
    const g = graph(["a.X", "b.Y", "c.U"], [["a.X", "b.Y"]]);
    const b = load(yaml(...["version: 1", "layers:", "  a: { packages: ['a..'] }", "  b: { packages: ['b..'] }"], "unassigned: { severity: off }", "rules:", "  - { id: d, type: layers, allow: {}, severity: off }", "ignore:", "  - { rule: d, from: 'a..', reason: kept for later }", "  - { rule: unassigned-class, from: 'c..', reason: kept too }"));
    assert.deepEqual(report(g, b).staleIgnores, []);
  });

  const LAYERS = ["version: 1", "layers:", "  a: { packages: ['a..'] }", "  b: { packages: ['b..'] }"];

  test("a class matching two layers is a configuration error naming the selectors and classes", () => {
    const g = graph(["x.ASvc", "x.BSvc", "x.CSvc", "x.DSvc", "x.Plain", "m.One"], []);
    const b = load(yaml("version: 1", "layers:", "  a: { packages: ['x..'] }", "  b: { classNames: ['*Svc'] }", "modules:", "  p: { packages: ['m..'] }", "  q: { classNames: [One] }", "rules: []"));
    assert.deepEqual(checkRules(g, b), {
      ok: false,
      problems: [
        { line: 3, path: "layers", message: "4 classes match more than one layer (a, b): x.ASvc, x.BSvc, x.CSvc and 1 more. Narrow the selectors so each class matches one layer." },
        { line: 6, path: "modules", message: "1 class matches more than one module (p, q): m.One. Narrow the selectors so each class matches one module." },
      ],
    });
  });

  test("annotations match markers by simple name, or by full name when qualified", () => {
    const g = graph(["p.A@b.Web", "p.B@a.Web", "p.C@x.y.Rest"], [["p.A", "p.C"], ["p.B", "p.C"]]);
    const b = load(yaml("version: 1", "layers:", "  web: { annotations: ['a.Web'] }", "  rest: { annotations: ['Rest'] }", "rules:", "  - { id: d, type: layers, allow: {} }"));
    // b.Web is not a.Web; Rest matches x.y.Rest by its simple name.
    assert.deepEqual(report(g, b).violations.map(show), ["error d layer p.B -> p.C (web -> rest; allowed: )", "warning unassigned-class layer p.A"]);
  });

  test("edges to unassigned or external types are not judged by layers; same-layer edges are allowed", () => {
    const g = graph(["a.X", "a.Y", "b.Z", "c.U", "!ext.E"], [["a.X", "a.Y"], ["a.X", "c.U"], ["c.U", "b.Z"], ["a.X", "!ext.E".slice(1)], ["a.X", "b.Z"]]);
    const b = load(yaml(...LAYERS, "rules:", "  - { id: d, type: layers, allow: { b: [a] } }"));
    assert.deepEqual(report(g, b).violations.map(show), ["error d layer a.X -> b.Z (a -> b; allowed: )", "warning unassigned-class layer c.U"]);
  });

  test("severity off turns a rule or the unassigned report off, and stays in the rule list", () => {
    const g = graph(["a.X", "b.Y", "c.U"], [["a.X", "b.Y"]]);
    const b = load(yaml(...LAYERS, "unassigned: { severity: off }", "rules:", "  - { id: d, type: layers, allow: {}, severity: off }"));
    const r = report(g, b);
    assert.deepEqual(r.violations, []);
    assert.deepEqual(r.rules.map((x) => `${x.id} ${x.severity}`), ["d off", "unassigned-class off"]);
    assert.deepEqual(r.coverage, { layer: { assigned: 2, unassigned: 1 } });
  });

  test("basePackage limits what is judged and counted; outside types are counted apart", () => {
    const g = graph(["app.a.X", "app.b.Y", "lib.Z", "app2.Q"], [["lib.Z", "app.b.Y"], ["app.a.X", "app.b.Y"]]);
    const b = load(yaml("version: 1", "project: { basePackage: app }", "layers:", "  a: { packages: ['..a..'] }", "  b: { packages: ['..b..'] }", "rules:", "  - { id: d, type: layers, allow: {} }", "  - { id: f, type: forbidden, from: { packages: ['..'] }, to: { packages: ['app.b..'] } }"));
    const r = report(g, b);
    assert.deepEqual(r.scope, { inScope: 2, outOfScope: 2 });
    assert.deepEqual(r.violations.map(show), ["error d layer app.a.X -> app.b.Y (a -> b; allowed: )", "error f forbidden app.a.X -> app.b.Y (app.a -> app.b; allowed: )"]);
  });

  test("forbidden reaches external types by package or class name; layer and module ends need a source type", () => {
    const g = graph(["a.X", "b.Y", "!org.spring.Bean", "!lib.FooImpl"], [["a.X", "org.spring.Bean"], ["a.X", "lib.FooImpl"], ["a.X", "b.Y"]]);
    const b = load(yaml(...LAYERS, "rules:", "  - { id: f1, type: forbidden, from: { layer: a }, to: { packages: ['org.spring..'] } }", "  - { id: f2, type: forbidden, from: { packages: ['a'] }, to: { classNames: ['*Impl'] } }", "  - { id: f3, type: forbidden, from: { layer: a }, to: { layer: b } }"));
    assert.deepEqual(report(g, b).violations.map(show), [
      "error f1 forbidden a.X -> org.spring.Bean (a -> org.spring; allowed: )",
      "error f2 forbidden a.X -> lib.FooImpl (a -> lib; allowed: )",
      "error f3 forbidden a.X -> b.Y (a -> b; allowed: )",
    ]);
  });

  test("modules: a forbidden direction and an allowed one through a closed package are different violations", () => {
    const g = graph(["o.Svc", "p.api.Api", "p.impl.Impl", "m.Mem"], [["o.Svc", "p.api.Api"], ["o.Svc", "p.impl.Impl"], ["p.api.Api", "o.Svc"], ["o.Svc", "m.Mem"]]);
    const b = load(yaml("version: 1", "modules:", "  o: { packages: ['o..'] }", "  p: { packages: ['p..'] }", "  m: { packages: ['m..'] }", "rules:", "  - { id: mb, type: modules, allow: { o: [p, m] }, expose: ['..api..'] }", "  - { id: open, type: modules, allow: { o: [p, m] } }"));
    assert.deepEqual(report(g, b).violations.map(show), [
      "error mb not-exposed o.Svc -> m.Mem (o -> m; allowed: ..api..)",
      "error mb not-exposed o.Svc -> p.impl.Impl (o -> p; allowed: ..api..)",
      "error mb module p.api.Api -> o.Svc (p -> o; allowed: )",
      "error open module p.api.Api -> o.Svc (p -> o; allowed: )",
    ]);
  });

  test("cycles at class and module level, with the edges inside each cycle", () => {
    const g = graph(["o.A", "o.B", "p.C", "q.D"], [["o.A", "o.B"], ["o.B", "o.A"], ["o.B", "p.C"], ["p.C", "q.D"], ["q.D", "o.A"]]);
    const b = load(yaml("version: 1", "modules:", "  o: { packages: ['o..'] }", "  p: { packages: ['p..'] }", "  q: { packages: ['q..'] }", "rules:", "  - { id: cc, type: no-cycles, level: class }", "  - { id: mc, type: no-cycles, level: module }"));
    assert.deepEqual(report(g, b).violations.map(show), [
      "error cc cycle(class) o.A -> o.B -> o.A | o.A->o.B x1, o.B->o.A x1, o.B->p.C x1, p.C->q.D x1, q.D->o.A x1",
      "error mc cycle(module) o -> p -> q -> o | o->p x1, p->q x1, q->o x1",
    ]);
  });

  test("what each cycle spans: its packages, and the source types on its edges", () => {
    // o.y.Y and o.Z are in module o but on no edge; p.E only depends inside its own package.
    const g = graph(
      ["o.A", "o.sub.B", "o.y.Y", "o.Z", "p.C", "p.E", "q.D"],
      [["o.A", "o.sub.B"], ["o.sub.B", "o.A"], ["o.sub.B", "p.C"], ["p.C", "q.D"], ["q.D", "o.A"], ["p.E", "p.C"]],
    );
    const b = load(
      yaml(
        "version: 1",
        "modules:",
        "  o: { packages: ['o..'] }",
        "  p: { packages: ['p..'] }",
        "  q: { packages: ['q..'] }",
        "rules:",
        "  - { id: cc, type: no-cycles, level: class }",
        "  - { id: pc, type: no-cycles, level: package }",
        "  - { id: mc, type: no-cycles, level: module }",
      ),
    );
    const spans = report(g, b).violations.flatMap((v) => (v.kind === "cycle" ? [`${v.rule} ${v.namespaces.join(",")} ${v.sourceTypes}`] : []));
    assert.deepEqual(spans, ["cc o,o.sub,p,q 4", "pc o,o.sub,p,q 4", "mc o,o.sub,o.y,p,q 4"]);
  });

  test("ignore: edges by from/to packages, cycles only when every member is inside from, stale entries listed", () => {
    const g = graph(["a.X", "a.legacy.L", "b.Y", "c.U"], [["a.X", "b.Y"], ["a.legacy.L", "b.Y"], ["b.Y", "a.X"]]);
    const b = load(
      yaml(
        ...LAYERS,
        "rules:",
        "  - { id: d, type: layers, allow: {} }",
        "  - { id: pc, type: no-cycles, level: package }",
        "ignore:",
        "  - { rule: d, from: 'a.legacy..', reason: r1 }",
        "  - { rule: d, to: 'a..', reason: r2 }",
        "  - { rule: pc, from: 'a', reason: r3 }",
        "  - { rule: unassigned-class, from: 'c..', reason: r4 }",
        "  - { rule: d, from: 'zzz..', reason: r5 }",
      ),
    );
    const r = report(g, b);
    assert.deepEqual(r.violations.map(show), ["error d layer a.X -> b.Y (a -> b; allowed: )", "error pc cycle(package) a -> b -> a | a->b x1, b->a x1"]);
    assert.equal(r.suppressed, 3);
    assert.deepEqual(r.staleIgnores.map((e) => e.reason), ["r3", "r5"]);
  });
});
