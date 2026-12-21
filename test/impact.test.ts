// analyze_change_impact (ADR-0013): the impact computation and its text, on graphs built by hand.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type Diagnostic, GraphBuilder, type DependencyGraph } from "../src/core/graph.ts";
import { type ChangedFile, computeChangeImpact } from "../src/core/impact.ts";
import { changedFilesError, renderChangeImpact, type ImpactOutputOptions } from "../src/core/output/impact-view.ts";

const M = (pkg: string, name: string) => `src/main/java/${pkg}/${name}.java`;
const T = (pkg: string, name: string) => `src/test/java/${pkg}/${name}.java`;

/**
 * A small project (main types in a, b, c; tests in a and t):
 *   b.Service -> a.Repo        (direct on a.Repo)
 *   b.Other   -> a.Repo, a.Port
 *   c.Api     -> b.Service     (distance 2 via b.Service)
 *   c.Gate    -> b.Other, b.Service (distance 2, via the first by name: b.Other)
 *   a.RepoTest -> a.Repo       (test, direct)
 *   t.Helper  -> b.Service     (test helper, distance 2)
 *   t.ApiTest -> t.Helper      (test, distance 3 via t.Helper)
 *   a.Lonely: nothing depends on it; a.Repo -> java.util.List (external)
 */
function project(diagnostics: Diagnostic[] = []): DependencyGraph {
  const b = new GraphBuilder();
  const type = (pkg: string, name: string, file: string) => b.addNode({ id: `${pkg}.${name}`, name, namespace: pkg, origin: "source", file, line: 1 });
  type("a", "Repo", M("a", "Repo"));
  type("a", "Port", M("a", "Port"));
  type("a", "Lonely", M("a", "Lonely"));
  type("b", "Service", M("b", "Service"));
  type("b", "Other", M("b", "Other"));
  type("c", "Api", M("c", "Api"));
  type("c", "Gate", M("c", "Gate"));
  type("a", "RepoTest", T("a", "RepoTest"));
  type("t", "Helper", T("t", "Helper"));
  type("t", "ApiTest", T("t", "ApiTest"));
  b.addNode({ id: "java.util.List", name: "List", namespace: "java.util", origin: "external" });
  const edge = (from: string, to: string, file: string, line: number) => b.addEdge(from, to, "uses", { file, line });
  edge("b.Service", "a.Repo", M("b", "Service"), 3);
  edge("b.Other", "a.Repo", M("b", "Other"), 4);
  edge("b.Other", "a.Port", M("b", "Other"), 5);
  edge("c.Api", "b.Service", M("c", "Api"), 6);
  edge("c.Gate", "b.Other", M("c", "Gate"), 7);
  edge("c.Gate", "b.Service", M("c", "Gate"), 8);
  edge("a.RepoTest", "a.Repo", T("a", "RepoTest"), 9);
  edge("t.Helper", "b.Service", T("t", "Helper"), 10);
  edge("t.ApiTest", "t.Helper", T("t", "ApiTest"), 11);
  edge("a.Repo", "java.util.List", M("a", "Repo"), 2);
  edge("a.Repo", "a.Repo", M("a", "Repo"), 12);
  return b.build(diagnostics, 10, 0, { total: 10, resolvedSource: 9, resolvedExternal: 1, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
}

const analyzed = (...paths: string[]): ChangedFile[] => paths.map((path) => ({ path, status: "analyzed" }));
const impacted = (graph: DependencyGraph, changed: ChangedFile[]) =>
  computeChangeImpact(graph, changed).impacted.map((t) => `${t.id} ${t.distance}${t.via ? ` via ${t.via}` : ""}${t.test ? " test" : ""}`);

describe("change impact (ADR-0013)", () => {
  test("follows incoming edges to the end, nearest first, through test types, with the via type by name", () => {
    assert.deepEqual(impacted(project(), analyzed(M("a", "Repo"))), [
      "a.RepoTest 1 test",
      "b.Other 1",
      "b.Service 1",
      "c.Api 2 via b.Service",
      "c.Gate 2 via b.Other",
      "t.Helper 2 via b.Service test",
      "t.ApiTest 3 via t.Helper test",
    ]);
  });

  test("changed types are not impacted, even when they depend on each other", () => {
    const impact = computeChangeImpact(project(), analyzed(M("a", "Repo"), M("b", "Service")));
    assert.deepEqual(impact.changedTypes, [{ id: "a.Repo", test: false }, { id: "b.Service", test: false }]);
    assert.ok(!impact.impacted.some((t) => t.id === "a.Repo" || t.id === "b.Service"));
    // c.Api is now direct (on b.Service), t.Helper too.
    assert.deepEqual(impact.impacted.filter((t) => t.distance === 1).map((t) => t.id), ["a.RepoTest", "b.Other", "c.Api", "c.Gate", "t.Helper"]);
  });

  test("direct dependents per changed type that is not a test: edges from types that are neither tests nor changed", () => {
    const impact = computeChangeImpact(project(), analyzed(M("a", "Repo"), M("a", "Lonely"), M("b", "Service")));
    assert.deepEqual(
      impact.direct.map((d) => `${d.changed}: ${d.edges.map((e) => e.from).join(",")} (+${d.tests} tests)`),
      ["a.Lonely:  (+0 tests)", "a.Repo: b.Other (+1 tests)", "b.Service: c.Api,c.Gate (+1 tests)"],
    );
  });

  test("a direct test carries its edge to the first changed type by name", () => {
    const impact = computeChangeImpact(project(), analyzed(M("b", "Service"), M("b", "Other")));
    const gate = impact.impacted.find((t) => t.id === "c.Gate")!;
    assert.deepEqual(gate.edge?.locations, [{ file: M("c", "Gate"), line: 7 }]);
  });

  test("a changed test is a changed type, and only tests can depend on it", () => {
    const impact = computeChangeImpact(project(), analyzed(T("t", "Helper")));
    assert.deepEqual(impact.changedTypes, [{ id: "t.Helper", test: true }]);
    assert.deepEqual(impact.direct, []);
    assert.deepEqual(impacted(project(), analyzed(T("t", "Helper"))), ["t.ApiTest 1 test"]);
  });

  test("two changed files that declare the same type map to it whatever their order", () => {
    const graph = project([{ code: "duplicate-type", file: "other/src/main/java/a/Repo.java", line: 1, message: "", name: "a.Repo", count: 1 }]);
    for (const files of [[M("a", "Repo"), "other/src/main/java/a/Repo.java"], ["other/src/main/java/a/Repo.java", M("a", "Repo")]]) {
      const impact = computeChangeImpact(graph, analyzed(...files));
      assert.deepEqual(impact.changedTypes, [{ id: "a.Repo", test: false }], files.join());
      assert.deepEqual(impact.unmapped, [], files.join());
    }
  });

  test("changed files with no type in the graph, by reason; a duplicate declaration maps to the surviving type", () => {
    const graph = project([
      { code: "syntax-error", file: M("x", "Broken"), line: 3, message: "", count: 1 },
      { code: "duplicate-type", file: T("a", "Repo"), line: 1, message: "", name: "a.Repo", count: 1 },
      { code: "unresolved", file: M("b", "Service"), line: 4, message: "", name: "Gone", count: 2 },
      { code: "unresolved", file: M("c", "Api"), line: 4, message: "", name: "Gone", count: 1 },
    ]);
    const impact = computeChangeImpact(graph, [
      { path: "README.md", status: "not-source" },
      { path: M("x", "Gone"), status: "missing" },
      { path: M("x", "Generated"), status: "outside-scope" },
      { path: M("x", "Broken"), status: "analyzed" },
      { path: M("x", "package-info"), status: "analyzed" },
      { path: T("a", "Repo"), status: "analyzed" },
      { path: M("b", "Service"), status: "analyzed" },
    ]);
    assert.deepEqual(impact.unmapped, [
      { reason: "not-source", files: ["README.md"] },
      { reason: "missing", files: [M("x", "Gone")] },
      { reason: "outside-scope", files: [M("x", "Generated")] },
      { reason: "no-type", files: [M("x", "package-info")] },
      { reason: "syntax-error", files: [M("x", "Broken")] },
    ]);
    assert.deepEqual(impact.changedTypes, [{ id: "a.Repo", test: false }, { id: "b.Service", test: false }]);
    assert.deepEqual(impact.changedFileDiagnostics.map((d) => `${d.code} ${d.file}`), [
      `syntax-error ${M("x", "Broken")}`,
      `duplicate-type ${T("a", "Repo")}`,
      `unresolved ${M("b", "Service")}`,
    ]);
  });
});

const render = (graph: DependencyGraph, changed: ChangedFile[], options: ImpactOutputOptions = {}) => {
  const out = renderChangeImpact(graph, computeChangeImpact(graph, changed), options);
  assert.ok(out.ok, out.text);
  return out.text;
};
const heads = (text: string) => text.split("\n").filter((l) => l.startsWith("## ") || l.startsWith("### "));
const NOTICE = "Impact is per type: each type that depends on a changed type is listed, whatever part of it changed.";

describe("change impact as text (ADR-0013)", () => {
  test("direct dependents with their edges, then the tests to run, then the indirect ones", () => {
    assert.equal(
      render(project(), analyzed(M("a", "Repo"))),
      [
        "Change impact: 1 changed file (1 type); 4 non-test types depend on them (2 direct, 2 indirect) in 2 packages; 3 test types to run.",
        "",
        "## a.Repo: 2 direct dependents",
        "### <- b (2 types)",
        "- Other -> Repo [uses] (src/main/java/b/Other.java:4)",
        "- Service -> Repo [uses] (src/main/java/b/Service.java:3)",
        "",
        "## Tests to run: 3 test types in 2 packages",
        "### t (2 test types)",
        "- Helper (distance 2 via b.Service)",
        "- ApiTest (distance 3 via t.Helper)",
        "### a (1 test type)",
        "- RepoTest (direct) (src/test/java/a/RepoTest.java:9)",
        "",
        "## Indirect: 2 types in 1 package, distance 2",
        "### c (2 types)",
        "- Api (distance 2 via b.Service)",
        "- Gate (distance 2 via b.Other)",
        "",
        `${NOTICE} Rule violations: detect_architecture_violation namespaces=["a"].`,
      ].join("\n"),
    );
  });

  test("changed types by direct dependents, most first; one with none says so", () => {
    const text = render(project(), analyzed(M("a", "Lonely"), M("a", "Port"), M("b", "Service")));
    assert.deepEqual(heads(text), [
      "## b.Service: 2 direct dependents",
      "### <- c (2 types)",
      "## a.Port: 1 direct dependent",
      "### <- b (1 type)",
      "## a.Lonely: no type depends on it",
      "### direct dependents",
      "## Tests to run: 2 test types in 1 package",
      "### t (2 test types)",
    ]);
    assert.match(text, /### direct dependents\n- \(none\)\n/);
  });

  test("a changed type that only tests use says where they are", () => {
    const text = render(project(), analyzed(T("t", "Helper"), M("t", "X")));
    assert.ok(text.startsWith("Change impact: 2 changed files (1 type); 0 non-test types depend on them (0 direct, 0 indirect) in 0 packages; 2 test types to run (1 changed).\n"));
    assert.deepEqual(heads(text), ["## Tests to run: 2 test types in 1 package", "### t (2 test types)"]);
    assert.match(text, /- Helper \(changed\)\n- ApiTest \(direct\) \(src\/test\/java\/t\/ApiTest.java:11\)/);
    const onlyTests = new GraphBuilder();
    onlyTests.addNode({ id: "a.A", name: "A", namespace: "a", origin: "source", file: M("a", "A"), line: 1 });
    onlyTests.addNode({ id: "a.AT", name: "AT", namespace: "a", origin: "source", file: T("a", "AT"), line: 1 });
    onlyTests.addEdge("a.AT", "a.A", "uses", { file: T("a", "AT"), line: 2 });
    const g = onlyTests.build([], 2, 0, { total: 1, resolvedSource: 1, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
    assert.deepEqual(heads(render(g, analyzed(M("a", "A")))).slice(0, 1), ["## a.A: no non-test type depends on it; 1 test type does (see tests)"]);
  });

  test("namespaces pick the affected side in every group, and section one kind of group; the first line keeps the full counts", () => {
    const text = render(project(), analyzed(M("a", "Repo")), { query: { namespaces: ["c"] } });
    assert.ok(text.startsWith("Change impact: 1 changed file (1 type); 4 non-test types depend on them (2 direct, 2 indirect) in 2 packages; 3 test types to run. Scope: namespaces=[\"c\"].\n"));
    assert.deepEqual(heads(text), ["## Indirect: 2 types in 1 package, distance 2", "### c (2 types)"]);
    assert.deepEqual(heads(render(project(), analyzed(M("a", "Repo")), { query: { section: "tests", namespaces: ["a"] } })), [
      "## Tests to run: 1 test type in 1 package",
      "### a (1 test type)",
    ]);
    assert.deepEqual(heads(render(project(), analyzed(M("a", "Repo")), { query: { section: "direct" } })), ["## a.Repo: 2 direct dependents", "### <- b (2 types)"]);
  });

  test("the tail: the notice, the changed files not in the graph, their diagnostics, then the counts", () => {
    const graph = project([
      { code: "syntax-error", file: M("x", "Broken"), line: 3, message: "", count: 1 },
      { code: "unresolved", file: M("b", "Service"), line: 4, message: "", name: "Gone", count: 2 },
      { code: "unresolved", file: T("t", "Helper"), line: 5, message: "", name: "Gone", count: 1 },
    ]);
    const text = render(graph, [
      ...["A", "B", "C", "D"].map((n): ChangedFile => ({ path: `docs/${n}.md`, status: "not-source" })),
      { path: M("x", "Gone"), status: "missing" },
      { path: M("x", "Broken"), status: "analyzed" },
      { path: M("b", "Service"), status: "analyzed" },
    ]);
    const tail = text.slice(text.indexOf(`\n\n${NOTICE}`) + 2).split("\n");
    assert.deepEqual(tail, [
      `${NOTICE} Rule violations: detect_architecture_violation namespaces=["b"].`,
      "Not source files, ignored: docs/A.md, docs/B.md, docs/C.md and 1 more.",
      `Missing (deleted or renamed); former users of their types show as unresolved: ${M("x", "Gone")}.`,
      `Syntax errors hide every type: ${M("x", "Broken")}.`,
      `- ${M("x", "Broken")}:3 syntax-error`,
      `- ${M("b", "Service")}:4 unresolved Gone (x2)`,
      "Diagnostics (tests included): 1 syntax-error, 3 unresolved.",
    ]);
  });

  test("a long path list stays one short line, so the lines after it are not cut", () => {
    const long = `${"deep/".repeat(40)}X.java`;
    const text = render(project(), [{ path: long, status: "outside-scope" }, { path: long + "2", status: "outside-scope" }, { path: long + "3", status: "outside-scope" }, ...analyzed(M("a", "Repo"))]);
    const line = text.split("\n").find((l) => l.startsWith("Outside the analysis scope"))!;
    assert.ok(line.length <= 300, `${line.length}`);
  });

  test("parameter errors: unknown namespaces, section, and the changed files themselves", () => {
    const graph = project();
    const impact = computeChangeImpact(graph, analyzed(M("a", "Repo")));
    const unknown = renderChangeImpact(graph, impact, { query: { namespaces: ["cc"] } });
    assert.equal(unknown.ok, false);
    assert.match(unknown.text, /^Error \(invalid-parameter\): namespaces has names that are not source namespaces: "cc"\./);
    assert.match(unknown.text, /\n"c"\n/); // closest first
    assert.equal(renderChangeImpact(graph, impact, { query: { section: "x" as never } }).ok, false);
    assert.match(changedFilesError([])!.text, /^Error \(invalid-parameter\): files is empty\./);
    assert.match(changedFilesError(Array.from({ length: 201 }, (_, i) => `F${i}.java`))!.text, /files has 201 paths; at most 200/);
    assert.equal(changedFilesError(["a.java"]), undefined);
  });

  test("a cursor goes on with the same files and is stale with others; files are not in it", () => {
    const b = new GraphBuilder();
    b.addNode({ id: "a.Core", name: "Core", namespace: "a", origin: "source", file: M("a", "Core"), line: 1 });
    b.addNode({ id: "a.Side", name: "Side", namespace: "a", origin: "source", file: M("a", "Side"), line: 1 });
    for (let p = 0; p < 30; p++) {
      for (let t = 0; t < 6; t++) {
        const id = `p${p}.${"U".repeat(50)}${t}`;
        b.addNode({ id, name: id.slice(id.indexOf(".") + 1), namespace: `p${p}`, origin: "source", file: `src/main/java/p${p}/U${t}.java`, line: 1 });
        b.addEdge(id, "a.Core", "uses", { file: `src/main/java/p${p}/U${t}.java`, line: 2 });
      }
    }
    const graph = b.build([], 182, 0, { total: 180, resolvedSource: 180, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
    const first = renderChangeImpact(graph, computeChangeImpact(graph, analyzed(M("a", "Core"))), { budget: 5_000 });
    const cursor = /cursor="([^"]+)"/.exec(first.text)?.[1];
    assert.ok(cursor, first.text);
    const again = renderChangeImpact(graph, computeChangeImpact(graph, analyzed(M("a", "Core"), "README.md")), { budget: 5_000, cursor });
    assert.ok(again.ok && again.text.includes("Showing items"), again.text);
    const other = renderChangeImpact(graph, computeChangeImpact(graph, analyzed(M("a", "Side"))), { budget: 5_000, cursor });
    assert.match(other.text, /^Error \(stale-cursor\)/);
  });
});
