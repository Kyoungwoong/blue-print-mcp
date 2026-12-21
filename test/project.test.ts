// The project as both tools see it (ADR-0010): blueprint.yml first, then the files in its scope.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_SOURCE_ROOTS } from "../src/core/rules/config.ts";
import { scopeFiles } from "../src/core/rules/scope.ts";
import { analyzeProject, listJavaFiles } from "../src/project.ts";

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const sourceTypes = (ids: { id: string; origin: string }[]) => ids.filter((n) => n.origin === "source").map((n) => n.id);
const project = (sourceRoots: string[], exclude: string[] = []) => ({ sourceRoots, exclude });

describe("scope of a blueprint (ADR-0010)", () => {
  test("files under a source root, minus the excluded ones", () => {
    const paths = ["a/src/main/java/x/A.java", "a/src/main/java/x/gen/G.java", "a/src/test/java/x/T.java", "b/src/main/java/y/B.java", "README.java"];
    assert.deepEqual(scopeFiles(paths, project(["*/src/main/java"], ["**/gen/**"])), { files: ["a/src/main/java/x/A.java", "b/src/main/java/y/B.java"] });
    // "." is the project root itself; the default roots are src/main/java at any depth.
    assert.deepEqual(scopeFiles(["x/A.java", "B.java"], project(["."])), { files: ["x/A.java", "B.java"] });
    assert.deepEqual(scopeFiles(["src/main/java/x/A.java", "src/test/java/x/T.java"], project([...DEFAULT_SOURCE_ROOTS])), { files: ["src/main/java/x/A.java"] });
  });

  test("no file in scope is a problem that says where the sources are", () => {
    assert.deepEqual(scopeFiles(["a/src/main/java/x/A.java", "b/src/main/java/y/B.java"], project(["src/main/java"])), {
      problems: [{ path: "project.sourceRoots", message: 'no .java file is under ["src/main/java"]. Sources are in a/src/main/java, b/src/main/java: try sourceRoots: ["*/src/main/java"].' }],
    });
    assert.deepEqual(scopeFiles(["a/src/main/java/x/A.java", "a/b/src/main/java/y/B.java"], project(["src/main/java"])), {
      problems: [{ path: "project.sourceRoots", message: 'no .java file is under ["src/main/java"]. Sources are in a/b/src/main/java, a/src/main/java: try sourceRoots: ["a/b/src/main/java","a/src/main/java"].' }],
    });
    assert.deepEqual(scopeFiles(["com/x/A.java", "lib/y/B.java"], project(["src/main/java"])), {
      problems: [{ path: "project.sourceRoots", message: 'no .java file is under ["src/main/java"]. The .java files are under com, lib; set sourceRoots to the directories where packages start ("." for the project root).' }],
    });
    assert.deepEqual(scopeFiles(["src/main/java/gen/A.java"], project(["src/main/java"], ["**/gen/**"])), {
      problems: [{ path: "project.exclude", message: 'excludes every .java file under sourceRoots ["src/main/java"]. Narrow the exclude globs.' }],
    });
    // When the default exclude takes every file, say so: the user wrote neither key (ADR-0012).
    const defaults = { sourceRoots: ["**/src/main/java"], exclude: ["**/src/test/**", "buildSrc/**"] };
    assert.deepEqual(scopeFiles(["buildSrc/src/main/java/b/B.java"], { ...defaults, excludeIsDefault: true as const }), {
      problems: [
        {
          path: "project.sourceRoots",
          message:
            'is not set, and the default exclude ["**/src/test/**","buildSrc/**"] removes every .java file under the default ["**/src/main/java"]. Set sourceRoots to the directories to analyze; the default exclude then no longer applies.',
        },
      ],
    });
    assert.deepEqual(scopeFiles(["buildSrc/src/main/java/b/B.java"], defaults), {
      problems: [{ path: "project.exclude", message: 'excludes every .java file under sourceRoots ["**/src/main/java"]. Narrow the exclude globs.' }],
    });
    // No .java file at all is not a scope problem: there is simply nothing to analyze.
    assert.deepEqual(scopeFiles([], project(["src/main/java"])), { files: [] });
  });

  test("each source root must name a directory with sources, or a mistyped one drops a module unnoticed", () => {
    const paths = ["app/src/main/java/a/A.java", "lib/src/main/java/b/B.java", "tool/x/C.java"];
    assert.deepEqual(scopeFiles(paths, project(["app/src/main/java", "lbi/src/main/java", "nope"])), {
      problems: [
        {
          path: "project.sourceRoots[1]",
          message: '"lbi/src/main/java" matches no directory with .java files, so nothing under it is analyzed. Sources outside the scope are in lib/src/main/java.',
        },
        {
          path: "project.sourceRoots[2]",
          message: '"nope" matches no directory with .java files, so nothing under it is analyzed. Sources outside the scope are in lib/src/main/java.',
        },
      ],
    });
    // With every module covered, there is nothing to suggest.
    assert.deepEqual(scopeFiles(paths, project(["*/src/main/java", "gone/src/main/java"])), {
      problems: [{ path: "project.sourceRoots[1]", message: '"gone/src/main/java" matches no directory with .java files, so nothing under it is analyzed. Fix it or remove it.' }],
    });
  });
});

describe("analyzeProject (ADR-0010)", () => {
  const temp = mkdtempSync(join(tmpdir(), "bp-project-"));
  after(() => rmSync(temp, { recursive: true, force: true }));
  const write = (root: string, files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    return root;
  };

  test("with a valid blueprint, only its scope is read", async () => {
    const result = await analyzeProject(fixture("scope"));
    assert.equal(result.blueprint?.ok, true);
    assert.deepEqual(sourceTypes(result.graph.nodes), ["app.App", "lib.Util"]);
    assert.equal(result.graph.stats.files, 2);
    // Every .java file is still listed when asked for directly.
    assert.equal(listJavaFiles(fixture("scope")).length, 5);
  });

  test("without a blueprint, the whole root", async () => {
    const result = await analyzeProject(fixture("cycles"));
    assert.equal(result.blueprint, undefined);
    assert.equal(result.graph.stats.files, listJavaFiles(fixture("cycles")).length);
  });

  test("with an invalid blueprint, the problems and the whole root", async () => {
    const root = write(join(temp, "invalid"), {
      "blueprint.yml": "version: 2\nlayers:\n  a: { packages: ['a..'] }\n",
      "src/main/java/a/A.java": "package a; class A {}",
      "src/test/java/a/T.java": "package a; class T {}",
    });
    const result = await analyzeProject(root);
    assert.deepEqual(result.blueprint, { ok: false, problems: [{ line: 1, path: "version", message: "must be 1." }] });
    assert.deepEqual(sourceTypes(result.graph.nodes), ["a.A", "a.T"]);
  });

  test("a scope with no file is a problem, and the whole root is analyzed", async () => {
    const root = write(join(temp, "elsewhere"), {
      "blueprint.yml": "version: 1\nlayers:\n  a: { packages: ['a..'] }\n",
      "a/A.java": "package a; class A {}",
    });
    const result = await analyzeProject(root);
    assert.equal(result.blueprint?.ok, false);
    assert.deepEqual(result.blueprint?.ok === false && result.blueprint.problems.map((p) => p.path), ["project.sourceRoots"]);
    assert.deepEqual(sourceTypes(result.graph.nodes), ["a.A"]);
  });

  test("without project, sources at any depth are analyzed, minus test sources and buildSrc (ADR-0012)", async () => {
    const root = write(join(temp, "defaults"), {
      "blueprint.yml": "version: 1\nlayers:\n  a: { packages: ['a..'] }\n",
      "src/main/java/r/R.java": "package r; public class R {}",
      "app/src/main/java/a/A.java": "package a; class A {}",
      "svc/order/src/main/java/o/O.java": "package o; class O {}",
      "app/src/test/java/a/AT.java": "package a; class AT {}",
      "app/src/test/resources/p/src/main/java/f/F.java": "package f; class F {}",
      "buildSrc/src/main/java/b/B.java": "package b; class B {}",
      "tools/x/X.java": "package x; class X {}",
    });
    const result = await analyzeProject(root);
    assert.equal(result.blueprint?.ok, true);
    assert.deepEqual(sourceTypes(result.graph.nodes).sort(), ["a.A", "o.O", "r.R"]);
  });

  test("written source roots are analyzed whole: no default exclude takes a test root away (ADR-0012)", async () => {
    const root = write(join(temp, "with-tests"), {
      "blueprint.yml": "version: 1\nproject:\n  sourceRoots: [src/main/java, src/test/java]\nlayers:\n  a: { packages: ['a..'] }\n",
      "src/main/java/a/A.java": "package a; class A {}",
      "src/test/java/a/AT.java": "package a; class AT {}",
    });
    const result = await analyzeProject(root);
    assert.equal(result.blueprint?.ok, true);
    assert.deepEqual(sourceTypes(result.graph.nodes).sort(), ["a.A", "a.AT"]);
  });

  test("a mistyped source root is a problem, not a module silently missing from the analysis", async () => {
    const root = write(join(temp, "typo"), {
      "blueprint.yml": "version: 1\nproject:\n  sourceRoots: [app/src/main/java, lbi/src/main/java]\nlayers:\n  a: { packages: ['app..'] }\n",
      "app/src/main/java/app/App.java": "package app; import lib.Util; class App { Util u; }",
      "lib/src/main/java/lib/Util.java": "package lib; public class Util {}",
    });
    const result = await analyzeProject(root);
    assert.deepEqual(result.blueprint?.ok === false && result.blueprint.problems.map((p) => p.path), ["project.sourceRoots[1]"]);
    assert.deepEqual(sourceTypes(result.graph.nodes), ["app.App", "lib.Util"]);
  });

  test("a directory named blueprint.yml is no blueprint", async () => {
    const root = write(join(temp, "dir"), { "blueprint.yml/x.txt": "", "A.java": "class A {}" });
    assert.equal((await analyzeProject(root)).blueprint, undefined);
  });
});
