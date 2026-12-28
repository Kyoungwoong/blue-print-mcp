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
    // A list of packages up to npm 11, an object keyed by package name from npm 12.
    const [pack] = Object.values(JSON.parse(r.stdout) as Record<string, { files: { path: string }[] }>);
    const files = pack!.files.map((f) => f.path);
    assert.ok(files.includes("grammars/tree-sitter-java.wasm"), files.join("\n"));
    assert.ok(files.includes("grammars/tree-sitter-java.LICENSE"), "the grammar's licence notice");
    // Source maps would point to src/, which is not in the package (ADR-0022).
    assert.deepEqual(files.filter((f) => f.endsWith(".map")), []);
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
  test("a second top-level type of the same name in one file is ignored with its references", async () => {
    const files = [
      { path: "p/A.java", content: "package p;\nclass A { B b; }\nclass A { C c; Ghost g; }" },
      { path: "p/B.java", content: "package p;\nclass B {}" },
      { path: "p/C.java", content: "package p;\nclass C {}" },
    ];
    const g = await analyzeJavaSources(files);
    assert.deepEqual(edgesFrom(g, "p.A"), ["p.B [uses]"]);
    assert.deepEqual(diagnostics(g), ["duplicate-type p/A.java:3 p.A"]);
    assert.equal(g.stats.references.total, 1);
  });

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

  test("a deeper member type or a local class hides a top-level type only inside its own scope", async () => {
    const content = [
      "package p;",
      "class A {",
      "  static class X { static class Shared {} Shared inX; }",
      "  Shared inA;",
      "  void m() { class Shared {} Shared local; }",
      "  void n() { Shared other; }",
      "}",
      "enum E { ONE { Shared inConstant; }; static class Shared {} }",
      "class Shared {}",
    ].join("\n");
    const g = await analyzeJavaSources([{ path: "p/A.java", content }]);
    const lines = (from: string) => g.edges.find((e) => e.from === from && e.to === "p.Shared")?.locations.map((l) => l.line);
    assert.deepEqual(lines("p.A"), [4, 6]);
    assert.deepEqual(edgesFrom(g, "p.E"), []);
  });

  // One case per kind of body or block that can declare a type: each fails if its container is not a scope.
  const shadowingCases: [string, string][] = [
    ["class body", "class A { static class Shared {} Shared s; }"],
    ["interface body", "interface A { class Shared {} Shared s(); }"],
    ["enum body", "enum A { ONE; static class Shared {} Shared s; }"],
    ["annotation type body", "@interface A { class Shared {} Shared s(); }"],
    ["method block", "class A { void m() { class Shared {} Shared s; } }"],
    ["constructor body", "class A { A() { class Shared {} Shared s; } }"],
    ["switch statement group", "class A { void m(int i) { switch (i) { case 1: class Shared {} Shared s; } } }"],
  ];
  for (const [where, declaration] of shadowingCases) {
    test(`a type declared in a ${where} shadows the top-level type of the same name there`, async () => {
      const g = await analyzeJavaSources([{ path: "p/A.java", content: `package p;\n${declaration}\nclass Shared {}` }]);
      assert.deepEqual(edgesFrom(g, "p.A"), []);
    });
  }

  test("a local class is in scope only from its declaration on", async () => {
    const content = "package p;\nclass A {\n  void m() {\n    Shared before;\n    class Shared {}\n    Shared after;\n  }\n}\nclass Shared {}";
    const g = await analyzeJavaSources([{ path: "p/A.java", content }]);
    assert.deepEqual(g.edges.find((e) => e.from === "p.A" && e.to === "p.Shared")?.locations.map((l) => l.line), [4]);
  });

  test("a record's member types are in scope in its header, its other clauses are not", async () => {
    const content = [
      "package p;",
      "import java.util.List;",
      "record R(List<Item> items, Item first)",
      "    implements Item.Marker {",
      "  record Item() { interface Marker {} }",
      "}",
      "class Item { interface Marker {} }",
    ].join("\n");
    const g = await analyzeJavaSources([{ path: "p/R.java", content }]);
    // the header (line 3) sees R.Item; the implements clause (line 4) does not, so there Item is p.Item
    const edge = g.edges.find((e) => e.from === "p.R" && e.to === "p.Item");
    assert.deepEqual([edge?.count, edge?.locations.map((l) => l.line)], [1, [4]]);
    assert.deepEqual(diagnostics(g), []);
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

describe("member types inherited from a source supertype (JLS 8.5)", () => {
  // q.Port declares the member types; p has a same-named top-level Item that must not win.
  const port = {
    path: "q/Port.java",
    content: "package q;\nimport java.util.List;\npublic interface Port {\n  record Item(String id) {}\n  enum Kind { A, B }\n  List<Item> all();\n}",
  };
  const sameNamed = { path: "p/Item.java", content: "package p;\npublic class Item {}" };

  test("a class uses a member type of the interface it implements by its simple name", async () => {
    const adapter = {
      path: "p/Adapter.java",
      content: [
        "package p;",
        "import java.util.List;",
        "import q.Port;",
        "class Adapter implements Port {",
        "  public List<Item> all() {",
        "    return List.of(\"x\").stream().map(id -> new Item(id)).toList();",
        "  }",
        "  Kind kind = Kind.A;",
        "}",
      ].join("\n"),
    };
    const g = await analyzeJavaSources([port, sameNamed, adapter]);
    // Item and Kind go to q.Port, never to the same-package p.Item
    assert.deepEqual(edgesFrom(g, "p.Adapter"), ["java.util.List [import,uses]", "q.Port [import,inherits,uses]"]);
    const uses = g.edges.find((e) => e.from === "p.Adapter" && e.to === "q.Port")!;
    // import (3), implements (4), Item (5, 6), Kind (8, and the weak Kind.A on 8)
    assert.equal(uses.count, 6);
    assert.deepEqual(diagnostics(g), []);
  });

  test("through a chain of source supertypes, but not in the class's own extends and implements clauses", async () => {
    const files = [
      port,
      sameNamed,
      { path: "p/Base.java", content: "package p;\nimport q.Port;\nabstract class Base implements Port {}" },
      { path: "p/Child.java", content: "package p;\nabstract class Child extends Base implements Comparable<Item> {\n  Item item;\n}" },
    ];
    const g = await analyzeJavaSources(files);
    const lines = (to: string) => g.edges.find((e) => e.from === "p.Child" && e.to === to)?.locations.map((l) => l.line);
    // line 2: Comparable<Item> is outside Child's body, so Item there is the same-package p.Item
    assert.deepEqual(lines("p.Item"), [2]);
    assert.deepEqual(lines("q.Port"), [3]);
  });

  test("only inside the body of the declaration that inherits it", async () => {
    const outer = {
      path: "p/Outer.java",
      content: "package p;\nimport q.Port;\nclass Outer {\n  abstract static class Impl implements Port { Item inside; }\n  Item outside;\n}",
    };
    const g = await analyzeJavaSources([port, sameNamed, outer]);
    const lines = (to: string) => g.edges.find((e) => e.from === "p.Outer" && e.to === to)?.locations.map((l) => l.line);
    assert.deepEqual(lines("q.Port"), [2, 4, 4]);
    assert.deepEqual(lines("p.Item"), [5]);
  });

  test("a supertype that is a member type of the same file keeps the inherited type inside the file", async () => {
    const content = "package p;\nclass A {\n  interface Port { class Item {} }\n  abstract static class Impl implements Port { Item item; }\n}";
    const g = await analyzeJavaSources([sameNamed, { path: "p/A.java", content }]);
    assert.deepEqual(edgesFrom(g, "p.A"), []);
  });

  test("the nearest declaration that inherits the name wins", async () => {
    const files = [
      port,
      { path: "r/Other.java", content: "package r;\npublic interface Other { class Item {} }" },
      {
        path: "p/Outer.java",
        content: "package p;\nimport q.Port;\nimport r.Other;\nabstract class Outer implements Other {\n  abstract static class Impl implements Port { Item inner; }\n  Item outer;\n}",
      },
    ];
    const g = await analyzeJavaSources(files);
    const lines = (to: string) => g.edges.find((e) => e.from === "p.Outer" && e.to === to)?.locations.map((l) => l.line);
    assert.deepEqual(lines("q.Port"), [2, 5, 5]);
    assert.deepEqual(lines("r.Other"), [3, 4, 6]);
  });

  test("an anonymous class body inherits the member types of the type it instantiates (JLS 15.9.5)", async () => {
    const user = {
      path: "p/User.java",
      content: [
        "package p;",
        "import java.util.List;",
        "import q.Port;",
        "class User {",
        "  Port port = new Port() {",
        "    public List<Item> all() { return List.of(new Item(\"x\")); }",
        "  };",
        "  Item outside;",
        "}",
      ].join("\n"),
    };
    const g = await analyzeJavaSources([port, sameNamed, user]);
    const lines = (to: string) => g.edges.find((e) => e.from === "p.User" && e.to === to)?.locations.map((l) => l.line);
    assert.deepEqual(lines("q.Port"), [3, 5, 5]);
    assert.equal(g.edges.find((e) => e.from === "p.User" && e.to === "q.Port")?.count, 5);
    assert.deepEqual(lines("p.Item"), [8]);
  });

  // Only direct member types are inherited (JLS 8.5). Each case below resolved correctly before
  // inherited member types were followed, and must still: a wrong owner would hide the edge.
  const status = { path: "p/Status.java", content: "package p;\npublic enum Status { A }" };
  const statusTargets = (g: DependencyGraph, from: string) => g.edges.filter((e) => e.from === from && e.to.endsWith("Status")).map((e) => e.to);

  test("a local class in a supertype's method is not inherited", async () => {
    const base = { path: "q/Base.java", content: "package q;\npublic abstract class Base { void run() { class Status {} } }" };
    const child = { path: "p/Child.java", content: "package p;\nimport q.Base;\nclass Child extends Base { Status s; }" };
    assert.deepEqual(statusTargets(await analyzeJavaSources([status, base, child]), "p.Child"), ["p.Status"]);
  });

  test("a member of a supertype's member is not inherited", async () => {
    const base = { path: "q/Base.java", content: "package q;\npublic abstract class Base { public static class Config { enum Status {} } }" };
    const child = { path: "p/Child.java", content: "package p;\nimport q.Base;\nimport x.Status;\nclass Child extends Base { Status s; }" };
    // the use on line 4 goes with the import to x.Status, not into q.Base
    assert.deepEqual(edgesFrom(await analyzeJavaSources([status, base, child]), "p.Child"), ["q.Base [import,inherits]", "x.Status [import,uses]"]);
  });

  test("a nested supertype passes on its own members, not its siblings'", async () => {
    const holder = { path: "q/Holder.java", content: "package q;\npublic class Holder {\n  public interface Port { class Item {} }\n  public enum Status {}\n}" };
    const impl = {
      path: "p/Impl.java",
      content: [
        "package p;",
        "import q.Holder;",
        "abstract class Impl implements Holder.Port {",
        "  Status s;",
        "  Item item;",
        "  Object o = new Holder.Port() { Status t; };",
        "}",
      ].join("\n"),
    };
    const g = await analyzeJavaSources([status, sameNamed, holder, impl]);
    assert.deepEqual(statusTargets(g, "p.Impl"), ["p.Status"]);
    assert.deepEqual(g.edges.find((e) => e.from === "p.Impl" && e.to === "p.Status")?.locations.map((l) => l.line), [4, 6]);
    // Item is Port's own member: it resolves into q.Holder, not to the same-package p.Item
    assert.deepEqual(edgesFrom(g, "p.Impl"), ["java.lang.Object [uses]", "p.Status [uses]", "q.Holder [import,inherits,uses]"]);
  });

  test("a nested supertype imported by name, or through its outer type, passes on its members", async () => {
    const holder = { path: "q/Holder.java", content: "package q;\npublic class Holder {\n  public interface Port { class Item {} }\n  public enum Status {}\n}" };
    const files = [
      status,
      sameNamed,
      holder,
      { path: "p/ByName.java", content: "package p;\nimport q.Holder.Port;\nabstract class ByName implements Port { Item item; Status s; }" },
      { path: "p/ByOuter.java", content: "package p;\nimport q.Holder.*;\nabstract class ByOuter implements Port { Item item; }" },
      { path: "p/Qualified.java", content: "package p;\nabstract class Qualified implements q.Holder.Port { Item item; }" },
    ];
    const g = await analyzeJavaSources(files);
    assert.deepEqual(edgesFrom(g, "p.ByName"), ["p.Status [uses]", "q.Holder [import,inherits,uses]"]);
    assert.deepEqual(edgesFrom(g, "p.ByOuter"), ["q.Holder [inherits,uses]"]);
    assert.deepEqual(edgesFrom(g, "p.Qualified"), ["q.Holder [inherits,uses]"]);
  });

  test("a supertype that is a member type of the same file passes on only its own members", async () => {
    const content = [
      "package p;",
      "class Foo {",
      "  interface Listener { class Event {} }",
      "  static class Impl implements Listener { Status s; Event e; }",
      "  static class Inner { enum Status {} }",
      "}",
    ].join("\n");
    const g = await analyzeJavaSources([status, { path: "p/Foo.java", content }]);
    assert.deepEqual(edgesFrom(g, "p.Foo"), ["p.Status [uses]"]);
    assert.deepEqual(diagnostics(g), []);
  });

  test("a same-file supertype named by a path passes on the members at the end of the path", async () => {
    const content = [
      "package p;",
      "class Foo {",
      "  interface A { interface B { class M {} } }",
      "  abstract static class Impl implements A.B { M m; }",
      "}",
    ].join("\n");
    const g = await analyzeJavaSources([{ path: "p/M.java", content: "package p;\nclass M {}" }, { path: "p/Foo.java", content }]);
    assert.deepEqual(edgesFrom(g, "p.Foo"), []);
  });

  test("a cycle through supertype clauses (broken code) ends", async () => {
    // Resolving B's supertype Item needs what A inherits from X, and X's supertype is A.B itself.
    const files = [
      { path: "p/A.java", content: "package p;\nclass A implements X {\n  static class B extends Item { Ghost g; }\n}" },
      { path: "p/X.java", content: "package p;\ninterface X extends A.B {}" },
    ];
    const g = await analyzeJavaSources(files);
    assert.deepEqual(diagnostics(g), ["unresolved p/A.java:3 Ghost", "unresolved p/A.java:3 Item"]);
  });

  test("a supertype named by an inherited member type is followed too", async () => {
    const files = [
      { path: "q/Port.java", content: "package q;\npublic interface Port { class Item { public class Part {} } }" },
      { path: "p/Item.java", content: "package p;\npublic class Item { public class Part {} }" },
      { path: "p/Outer.java", content: "package p;\nimport q.Port;\nclass Outer implements Port {\n  static class Sub extends Item { Part part; }\n}" },
    ];
    const g = await analyzeJavaSources(files);
    // Item (line 4) is Port's member, and Part is a member of that Item
    assert.deepEqual(edgesFrom(g, "p.Outer"), ["q.Port [import,inherits,uses]"]);
  });

  test("a record's header sees the member types it inherits (JLS 6.3)", async () => {
    const files = [port, { path: "p/Kind.java", content: "package p;\npublic enum Kind {}" }, { path: "p/Ev.java", content: "package p;\nimport q.Port;\nrecord Ev(Kind kind) implements Port {\n  public java.util.List<Item> all() { return null; }\n}" }];
    const g = await analyzeJavaSources(files);
    assert.deepEqual(edgesFrom(g, "p.Ev"), ["java.util.List [uses]", "q.Port [import,inherits,uses]"]);
  });

  // JLS 8.5: only member types that are not private and are accessible are inherited, and a
  // declaration hides a same-named member further up even when it is not inherited itself.
  const childOf = (base: string, extra = "") => [
    status,
    { path: "q/Base.java", content: `package q;\npublic abstract class Base { ${base} }` },
    { path: "p/Child.java", content: `package p;\nimport q.Base;\n${extra}class Child extends Base { Status s; }` },
  ];

  test("a private member type is not inherited", async () => {
    assert.deepEqual(statusTargets(await analyzeJavaSources(childOf("private static class Status {}")), "p.Child"), ["p.Status"]);
    const imported = await analyzeJavaSources(childOf("private enum Status {}", "import x.Status;\n"));
    assert.deepEqual(edgesFrom(imported, "p.Child"), ["q.Base [import,inherits]", "x.Status [import,uses]"]);
  });

  test("a package-private member type is inherited only inside its package", async () => {
    assert.deepEqual(statusTargets(await analyzeJavaSources(childOf("static class Status {}")), "p.Child"), ["p.Status"]);
    const samePackage = [
      { path: "q/Status.java", content: "package q;\npublic enum Status {}" },
      { path: "q/Base.java", content: "package q;\nabstract class Base { static class Status {} private static class Hidden {} }" },
      { path: "q/Hidden.java", content: "package q;\nclass Hidden {}" },
      { path: "q/Child.java", content: "package q;\nclass Child extends Base { Status s; Hidden h; }" },
    ];
    // Status is Base's own (inherited, shadows q.Status); Hidden is private, so it is q.Hidden
    assert.deepEqual(edgesFrom(await analyzeJavaSources(samePackage), "q.Child"), ["q.Base [inherits,uses]", "q.Hidden [uses]"]);
  });

  test("a protected member type is inherited across packages", async () => {
    assert.deepEqual(edgesFrom(await analyzeJavaSources(childOf("protected static class Status {}")), "p.Child"), ["q.Base [import,inherits,uses]"]);
  });

  test("a member type that is not inherited still hides a same-named one further up", async () => {
    const files = [
      status,
      { path: "q/A.java", content: "package q;\npublic class A { public static class Status {} }" },
      { path: "q/B.java", content: "package q;\npublic class B extends A { private static class Status {} }" },
      { path: "p/C.java", content: "package p;\nimport q.B;\nclass C extends B { Status s; }" },
    ];
    assert.deepEqual(statusTargets(await analyzeJavaSources(files), "p.C"), ["p.Status"]);
  });

  test("a package-private member type passes down a chain only while the chain stays in its package", async () => {
    const files = [
      { path: "q/Status.java", content: "package q;\nclass Status {}" },
      { path: "q/A.java", content: "package q;\npublic class A { static class Status {} }" },
      { path: "r/B.java", content: "package r;\npublic class B extends q.A {}" },
      { path: "q/C.java", content: "package q;\nclass C extends r.B { Status s; }" },
    ];
    // B (package r) does not inherit A.Status, so C does not get it through B: Status is q.Status
    assert.deepEqual(edgesFrom(await analyzeJavaSources(files), "q.C"), ["q.Status [uses]", "r.B [inherits]"]);
  });

  test("a supertype cycle in broken code ends, and an external supertype changes nothing", async () => {
    const files = [
      { path: "p/A.java", content: "package p;\nclass A extends B { Ghost g; }" },
      { path: "p/B.java", content: "package p;\nclass B extends A {}" },
      { path: "p/C.java", content: "package p;\nimport org.x.Base;\nclass C extends Base { Member m; }" },
    ];
    const g = await analyzeJavaSources(files);
    assert.deepEqual(diagnostics(g), ["unresolved p/A.java:2 Ghost", "unresolved p/C.java:3 Member"]);
  });
});

describe("markers: annotations on the type declaration itself (ADR-0009)", () => {
  test("only annotations directly on a top-level type become its markers, resolved when possible", async () => {
    const g = await analyzeJavaSources([
      { path: "a/Svc.java", content: "package a;\nimport x.ann.Service;\nimport x.ann.Tx;\nimport x.ann.Inject;\n@Service @lib.Audited @Unknown\nclass Svc {\n  @Inject Object f;\n  @Tx void m(@Inject int p) {}\n  @Service static class Inner {}\n}\n" },
      { path: "a/Local.java", content: "package a;\n@Local.Mark\npublic class Local { @interface Mark {} }\n" },
      { path: "a/Plain.java", content: "package a;\nclass Plain { @x.ann.Tx void m() {} }\n" },
    ]);
    const markers = Object.fromEntries(g.nodes.filter((n) => n.origin === "source").map((n) => [n.id, n.markers]));
    assert.deepEqual(markers, {
      "a.Local": ["a.Local"],
      "a.Plain": undefined,
      "a.Svc": ["Unknown", "lib.Audited", "x.ann.Service"],
    });
    assert.equal(Object.hasOwn(g.nodes.find((n) => n.id === "a.Plain")!, "markers"), false);
    // A marker is still an ordinary annotation dependency.
    assert.deepEqual(edgesFrom(g, "a.Svc"), ["java.lang.Object [uses]", "lib.Audited [annotation]", "x.ann.Inject [import,annotation]", "x.ann.Service [import,annotation]", "x.ann.Tx [import,annotation]"]);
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
      // a package named src next to one named out: below a src directory nothing is a module root
      put("src/main/java/com/acme/src/Src.java", "package com.acme.src;\nclass Src {}");
      put("src/main/java/com/acme/out/Port.java", "package com.acme.out;\nclass Port {}");
      // a Gradle subproject configured only from the root (no build file of its own): src/ marks it
      put("settings.gradle", "include 'core'");
      put("core/src/main/java/com/acme/core/Core.java", "package com.acme.core;\npublic class Core {}");
      put("core/build/generated/sources/delombok/com/acme/core/Core.java", "package com.acme.core;\npublic class Core {}");
      assert.deepEqual(collectJavaSources(root).map((s) => s.path), [
        "core/src/main/java/com/acme/core/Core.java",
        "src/main/java/com/acme/adapter/out/Persistence.java",
        "src/main/java/com/acme/bin/Bin.java",
        "src/main/java/com/acme/out/Port.java",
        "src/main/java/com/acme/port/out/LoadOrderPort.java",
        "src/main/java/com/acme/src/Src.java",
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

describe("test sources (ADR-0013): code that is not a test does not see test types", () => {
  const edges = (g: DependencyGraph) => g.edges.map((e) => `${e.from} -> ${e.to}`).sort();

  test("a test type in a main type's package does not hide the type its wildcard import names", async () => {
    const g = await analyzeJavaSources([
      { path: "src/main/java/a/Repo.java", content: "package a;\nclass Repo {}" },
      { path: "src/main/java/s/Service.java", content: "package s;\nimport a.*;\nclass Service { Repo r; }" },
      { path: "src/test/java/s/Repo.java", content: "package s;\nclass Repo {}", test: true },
    ]);
    assert.deepEqual(edges(g), ["s.Service -> a.Repo"]);
  });

  test("a test type with a main type's simple name does not make a main wildcard import ambiguous", async () => {
    const g = await analyzeJavaSources([
      { path: "src/main/java/a/Repo.java", content: "package a;\nclass Repo {}" },
      { path: "src/main/java/s/Service.java", content: "package s;\nimport a.*;\nimport f.*;\nclass Service { Repo r; }" },
      { path: "src/test/java/f/Repo.java", content: "package f;\nclass Repo {}", test: true },
    ]);
    assert.deepEqual(edges(g), ["s.Service -> a.Repo"]);
    assert.deepEqual(diagnostics(g), []);
  });

  test("a test type named by a main import or a qualified name is unresolved, not an edge to the test", async () => {
    const g = await analyzeJavaSources([
      { path: "src/main/java/s/Service.java", content: "package s;\nimport f.Fake;\nclass Service { Fake a; f.Other b; }" },
      { path: "src/test/java/f/Fake.java", content: "package f;\nclass Fake {}", test: true },
      { path: "src/test/java/f/Other.java", content: "package f;\nclass Other {}", test: true },
    ]);
    assert.deepEqual(edges(g), []);
    assert.deepEqual(diagnostics(g), [
      "unresolved src/main/java/s/Service.java:2 f.Fake",
      "unresolved src/main/java/s/Service.java:3 Fake",
      "unresolved src/main/java/s/Service.java:3 f.Other",
    ]);
  });

  test("test code sees main and test types", async () => {
    const g = await analyzeJavaSources([
      { path: "src/main/java/a/Repo.java", content: "package a;\nclass Repo {}" },
      { path: "src/test/java/a/RepoTest.java", content: "package a;\nimport f.Fake;\nclass RepoTest { Repo r; Fake f; }", test: true },
      { path: "src/test/java/f/Fake.java", content: "package f;\nclass Fake {}", test: true },
    ]);
    assert.deepEqual(edges(g), ["a.RepoTest -> a.Repo", "a.RepoTest -> f.Fake"]);
  });

  test("a type declared in main and in tests keeps the main declaration, whatever the input order", async () => {
    const g = await analyzeJavaSources([
      { path: "src/test/java/a/Repo.java", content: "package a;\nclass Repo {}", test: true },
      { path: "src/main/java/a/Repo.java", content: "package a;\nclass Repo {}" },
    ]);
    assert.equal(g.nodes.find((n) => n.id === "a.Repo")?.file, "src/main/java/a/Repo.java");
    assert.deepEqual(diagnostics(g), ["duplicate-type src/test/java/a/Repo.java:2 a.Repo"]);
  });

  test("a main type does not inherit member types through a test supertype", async () => {
    const g = await analyzeJavaSources([
      { path: "src/main/java/a/Port.java", content: "package a;\nclass Port {}" },
      { path: "src/main/java/a/Impl.java", content: "package a;\nimport f.Base;\nclass Impl extends Base { Port p; }" },
      { path: "src/test/java/f/Base.java", content: "package f;\npublic class Base { public static class Port {} }", test: true },
    ]);
    assert.deepEqual(edges(g), ["a.Impl -> a.Port"]);
  });
});
