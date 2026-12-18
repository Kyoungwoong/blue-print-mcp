import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  analyzeJavaProject,
  analyzeJavaSources,
  collectJavaSources,
  namespaceCycles,
  typeCycles,
  type DependencyGraph,
} from "../src/index.ts";

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}/`, import.meta.url));
const edgesFrom = (g: DependencyGraph, from: string) =>
  g.edges.filter((e) => e.from === from).map((e) => `${e.to} [${e.kinds.join(",")}]`);
const diagnostics = (g: DependencyGraph) => g.diagnostics.map((d) => `${d.code} ${d.file}:${d.line} ${d.name ?? ""}`.trim());

describe("grammar and runtime (ADR-0004)", () => {
  test("the bundled .wasm loads into the pinned web-tree-sitter and parses modern Java", async () => {
    const source = [
      "package p;",
      "public sealed interface Shape permits Circle {}",
      "record Circle(double r) implements Shape {}",
      'class S { String f(Object o) { return switch (o) { case Circle(double r) when r > 0 -> "c"; default -> """\n  x\n  """; }; } }',
    ].join("\n");
    const g = await analyzeJavaSources([{ path: "p/Shape.java", content: source }]);
    assert.equal(g.stats.filesWithSyntaxErrors, 0);
    assert.deepEqual(g.nodes.filter((n) => n.origin === "source").map((n) => `${n.id}:${n.kind}`), [
      "p.Circle:record",
      "p.S:class",
      "p.Shape:interface",
    ]);
  });

  test("npm pack includes the grammar (npx users get the package, not the repository)", { skip: !process.env.npm_execpath && "run through `npm test`" }, () => {
    const r = spawnSync(process.execPath, [process.env.npm_execpath!, "pack", "--dry-run", "--json"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    const files: string[] = JSON.parse(r.stdout)[0].files.map((f: { path: string }) => f.path);
    assert.ok(files.includes("grammars/tree-sitter-java.wasm"), files.join("\n"));
  });
});

describe("fixture: cycles", async () => {
  const g = await analyzeJavaProject(fixture("cycles"));

  test("edges between types, with their kinds", () => {
    assert.deepEqual(edgesFrom(g, "com.shop.order.OrderService"), [
      "com.shop.order.Order [uses]",
      "com.shop.payment.PaymentService [import,uses]",
      "org.springframework.stereotype.Service [import,annotation]",
    ]);
    assert.deepEqual(edgesFrom(g, "com.shop.payment.PaymentService"), [
      "com.shop.common.Money [import,uses]",
      "com.shop.order.Order [import,uses]",
      "com.shop.order.OrderService [import,uses]",
    ]);
    assert.deepEqual(edgesFrom(g, "com.shop.order.Order"), ["com.shop.common.Money [import,uses]", "com.shop.order.OrderStatus [uses]"]);
  });

  test("type-level cycles, largest first, each with a concrete path", () => {
    assert.deepEqual(typeCycles(g), [
      {
        members: ["com.shop.inventory.Location", "com.shop.inventory.Stock", "com.shop.inventory.Warehouse"],
        example: ["com.shop.inventory.Location", "com.shop.inventory.Stock", "com.shop.inventory.Warehouse", "com.shop.inventory.Location"],
      },
      {
        members: ["com.shop.order.OrderService", "com.shop.payment.PaymentService"],
        example: ["com.shop.order.OrderService", "com.shop.payment.PaymentService", "com.shop.order.OrderService"],
      },
    ]);
  });

  test("package-level cycles: the inventory cycle stays inside one package", () => {
    assert.deepEqual(namespaceCycles(g).map((c) => c.members), [["com.shop.order", "com.shop.payment"]]);
  });

  test("everything resolves", () => {
    assert.deepEqual(g.diagnostics, []);
    assert.deepEqual(g.stats.references, { total: 20, resolvedSource: 18, resolvedExternal: 2, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
    assert.equal(g.stats.sourceTypes, 8);
  });

  test("output is JSON-serializable and deterministic", async () => {
    const again = await analyzeJavaProject(fixture("cycles"));
    assert.equal(JSON.stringify(again), JSON.stringify(g));
  });
});

describe("fixture: resolution", async () => {
  const g = await analyzeJavaProject(fixture("resolution"));

  test("every resolution rule, from one file", () => {
    assert.deepEqual(edgesFrom(g, "com.res.app.Main"), [
      "com.res.app.Base [inherits]", // same package
      "com.res.audit.Auditor [uses]", // fully qualified source type
      "com.res.model.Customer [uses]", // on-demand import of a source package
      "com.res.model.Outer [import,uses]", // nested type folded into its top-level type
      "com.res.model.Status [uses]", // on-demand import; Status.ACTIVE is a weak use of the same type
      "com.res.util.Constants [import]", // single static import
      "com.res.util.Strings [import,uses]", // single import; Strings.trim() is a weak use
      "java.lang.Deprecated [annotation]",
      "java.lang.Integer [uses]",
      "java.lang.Runnable [inherits]", // java.lang beats nothing else on-demand
      "java.lang.String [uses]",
      "java.util.List [import,uses]",
      "java.util.Map [import,uses]", // Map.Entry folds into java.util.Map
      "javax.sql.DataSource [uses]", // fully qualified external type
    ]);
  });

  test("a source type is matched by exact id, even with an uppercase package segment", () => {
    assert.deepEqual(edgesFrom(g, "com.res.app.UsesVendor"), ["com.res.Vendor.api.Client [import,uses]"]);
  });

  test("names that do not resolve are diagnostics, never edges", () => {
    assert.deepEqual(diagnostics(g), [
      "ambiguous src/com/res/app/Amb.java:7 Shared",
      "unresolved src/com/res/app/Lonely.java:4 Ghost",
      "external-candidate src/com/res/app/Main.java:19 Mystery",
      "duplicate-type src/com/res/model/Customer.java:3 com.res.model.Customer",
    ]);
    assert.deepEqual(g.diagnostics[0]!.candidates, ["com.res.model.Shared", "com.res.util.Shared"]);
    assert.equal(g.edges.filter((e) => e.from === "com.res.app.Amb" || e.from === "com.res.app.Lonely").length, 0);
  });

  test("a type parameter, a type of the same file and a weak unknown name leave no trace", () => {
    const ids = g.nodes.map((n) => n.id);
    for (const name of ["T", "Helper", "Calculator"]) assert.ok(!ids.some((id) => id.endsWith(`.${name}`) || id === name), name);
    assert.ok(!diagnostics(g).some((d) => d.endsWith("Calculator")));
  });

  test("the first declaration of a duplicated type wins", () => {
    assert.equal(g.nodes.find((n) => n.id === "com.res.model.Customer")?.file, "other/com/res/model/Customer.java");
  });
});

describe("fixture: broken (a file left half-edited)", async () => {
  const g = await analyzeJavaProject(fixture("broken"));

  test("dependencies of the broken file are still extracted", () => {
    assert.deepEqual(edgesFrom(g, "com.broken.Editing"), ["com.broken.dep.Dependency [import,uses]"]);
  });

  test("a type that tree-sitter did not place at the top level is still found", () => {
    assert.deepEqual(edgesFrom(g, "com.broken.StrayBrace"), ["com.broken.dep.Dependency [import,uses]"]);
  });

  test("the file is reported as partially analyzed", () => {
    assert.equal(g.stats.filesWithSyntaxErrors, 2);
    assert.deepEqual(g.diagnostics.map((d) => `${d.code} ${d.file}`), [
      "syntax-error src/com/broken/Editing.java",
      "syntax-error src/com/broken/StrayBrace.java",
    ]);
  });
});

describe("scopes inside one file", () => {
  test("a nested type is visible only inside its own top-level type", async () => {
    const content = "package p;\nclass A { static class Inner {} }\nclass B { Inner x; }";
    const g = await analyzeJavaSources([{ path: "p/A.java", content }]);
    assert.deepEqual(edgesFrom(g, "p.B"), []);
    assert.deepEqual(diagnostics(g), ["unresolved p/A.java:3 Inner"]);
  });

  test("inside its top-level type, a nested type hides a same-named top-level type of the file", async () => {
    const content = "package p;\nclass A { static class Shared {} Shared s; }\nclass Shared {}\nclass B { Shared s; }";
    const g = await analyzeJavaSources([{ path: "p/A.java", content }]);
    assert.deepEqual(edgesFrom(g, "p.A"), []);
    assert.deepEqual(edgesFrom(g, "p.B"), ["p.Shared [uses]"]);
  });

  test("a type parameter hides a type only inside the declaration that declares it", async () => {
    const files = [
      { path: "p/Order.java", content: "package p;\npublic class Order {}" },
      { path: "p/Svc.java", content: "package p;\nclass Svc {\n  <Order> void generic(Order o) {}\n  void real(Order o) {}\n}" },
      { path: "p/Box.java", content: "package p;\nclass Box<Order> { Order item; }" },
    ];
    const g = await analyzeJavaSources(files);
    const edge = g.edges.find((e) => e.from === "p.Svc" && e.to === "p.Order");
    assert.deepEqual(edge?.locations.map((l) => l.line), [4]);
    assert.deepEqual(edgesFrom(g, "p.Box"), []);
  });
});

describe("project loader", () => {
  test("a package named like a build directory is still analyzed", async () => {
    const root = mkdtempSync(join(tmpdir(), "bpm-"));
    const put = (path: string, content: string) => {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), content);
    };
    try {
      put("pom.xml", "<project/>");
      put("target/generated-sources/Gen.java", "package gen;\nclass Gen {}");
      put("build/Old.java", "package old;\nclass Old {}");
      put("module-a/build.gradle", "");
      put("module-a/build/generated/G2.java", "package gen2;\nclass G2 {}");
      put("src/main/java/com/acme/port/out/LoadOrderPort.java", "package com.acme.port.out;\npublic interface LoadOrderPort {}");
      put("src/main/java/com/acme/adapter/out/Persistence.java", "package com.acme.adapter.out;\nclass Persistence {}");
      put("src/main/java/com/acme/target/Target.java", "package com.acme.target;\nclass Target {}");
      put("src/main/java/com/acme/bin/Bin.java", "package com.acme.bin;\nclass Bin {}");
      // a Gradle subproject configured only from the root (no build file of its own): src/ marks it
      put("settings.gradle", "include 'core'");
      put("core/src/main/java/com/acme/core/Core.java", "package com.acme.core;\npublic class Core {}");
      put("core/build/generated/sources/delombok/com/acme/core/Core.java", "package com.acme.core;\npublic class Core {}");
      assert.deepEqual(collectJavaSources(root).map((s) => s.path), [
        "core/src/main/java/com/acme/core/Core.java",
        "src/main/java/com/acme/adapter/out/Persistence.java",
        "src/main/java/com/acme/bin/Bin.java",
        "src/main/java/com/acme/port/out/LoadOrderPort.java",
        "src/main/java/com/acme/target/Target.java",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });


  test("reads only .java files and uses /-separated relative paths", async () => {
    const g = await analyzeJavaProject(fixture("broken"));
    assert.deepEqual(g.nodes.filter((n) => n.origin === "source").map((n) => n.file), [
      "src/com/broken/Editing.java",
      "src/com/broken/StrayBrace.java",
      "src/com/broken/dep/Dependency.java",
    ]);
  });

  test("a UTF-8 BOM does not hide the package declaration, and other files are not read", async () => {
    const root = mkdtempSync(join(tmpdir(), "bpm-"));
    try {
      mkdirSync(join(root, "a", "b"), { recursive: true });
      mkdirSync(join(root, "build"));
      writeFileSync(join(root, "a", "b", "X.java"), "\uFEFFpackage a.b;\nclass X {}");
      writeFileSync(join(root, "build", "Y.java"), "package gen;\nclass Y {}");
      writeFileSync(join(root, "secret.json"), "{}");
      const sources = collectJavaSources(root);
      assert.deepEqual(sources.map((s) => s.path), ["a/b/X.java"]);
      const g = await analyzeJavaSources(sources);
      assert.equal(g.nodes[0]!.id, "a.b.X");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
