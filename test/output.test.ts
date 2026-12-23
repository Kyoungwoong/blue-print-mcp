import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { GraphBuilder } from "../src/core/graph.ts";
import { canonicalParams, decodeCursor, encodeCursor } from "../src/core/output/cursor.ts";
import { renderDependencyGraph } from "../src/core/output/graph-view.ts";
import { LIMITS, type OutputDocument, type OutputGroup, renderDocument, renderError, renderItem } from "../src/core/output/render.ts";
import { clip, clipMiddle } from "../src/core/output/text.ts";
import { analyzeJavaProject } from "../src/project.ts";

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}/`, import.meta.url));
const cursorOf = (text: string) => /cursor="([^"]+)"/.exec(text)?.[1];
const FP = "00112233445566778899aabbccddeeff";

/** `groups` items per section and sections per group, with unique, ordered labels. */
function doc(shape: readonly (readonly number[])[], extra: Partial<OutputDocument> = {}, label = (id: string) => id): OutputDocument {
  const groups: OutputGroup[] = shape.map((sections, g) => ({
    name: `group${g}`,
    head: `group ${g}`,
    narrow: `group=${g}`,
    sections: sections.map((items, s) => ({
      head: `section ${g}.${s}`,
      items: Array.from({ length: items }, (_, i) => ({ label: label(`item ${g}.${s}.${i}`) })),
    })),
  }));
  return { summary: { scale: "Test: everything." }, groups, diagnostics: [], params: "{}", ...extra };
}

/** Follow cursors to the end; every page is checked against the ADR-0007 guarantee. */
function pages(d: OutputDocument, budget: number): string[] {
  const out: string[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < 1_000; n++) {
    const state = cursor === undefined ? undefined : decodeCursor(cursor);
    const r = renderDocument(d, budget, state);
    assert.equal(r.ok, true, r.text);
    assert.ok(r.text.length <= budget + 1_500, `page ${n} is ${r.text.length} long`);
    out.push(r.text);
    const next = cursorOf(r.text);
    if (!next) return out;
    assert.notEqual(next, cursor, "a cursor must never repeat");
    cursor = next;
  }
  throw new Error("pages never ended");
}
const itemsOf = (text: string) => text.split("\n").filter((l) => l.startsWith("- item"));

describe("text helpers", () => {
  test("clip keeps the start and marks the cut", () => {
    assert.equal(clip("abcdef", 6), "abcdef");
    assert.equal(clip("abcdef", 4), "abc…");
  });
  test("clipMiddle keeps both ends", () => {
    assert.equal(clipMiddle("com.shop.order.OrderService", 11), "com.s…rvice");
  });
  test("a surrogate pair is never split", () => {
    assert.equal(clip("ab😀cd", 4), "ab…");
    assert.equal(clipMiddle("😀😀😀😀", 4), "😀…");
  });
});

describe("items (ADR-0007: 500 characters, locations go first)", () => {
  test("a short item is written whole", () => {
    assert.equal(renderItem({ label: "A -> B", locations: ["A.java:3", ":9"] }), "- A -> B (A.java:3, :9)");
  });
  test("locations are dropped from the end and counted", () => {
    const path = "x".repeat(200);
    const line = renderItem({ label: "A -> B", locations: [`${path}:1`, `${path}:2`, `${path}:3`] });
    assert.equal(line, `- A -> B (${path}:1, ${path}:2, +1)`);
  });
  test("then the middle of the label is cut", () => {
    const line = renderItem({ label: `${"a".repeat(300)} -> ${"b".repeat(300)}`, locations: ["F.java:1"] });
    assert.equal(line, `- ${"a".repeat(246)}…${"b".repeat(246)} (+1)`);
    assert.equal(line.length, LIMITS.item);
  });
});

describe("cursor", () => {
  test("round trip", () => {
    const state = { position: 42, fingerprint: FP, params: '{"section":"all"}' };
    assert.deepEqual(decodeCursor(encodeCursor(state)), state);
  });
  test("with 500 bytes of parameters the cursor stays under 800 characters", () => {
    const params = JSON.stringify({ n: "가".repeat(160) });
    assert.ok(Buffer.byteLength(params) <= 500);
    assert.ok(encodeCursor({ position: 2 ** 32 - 1, fingerprint: FP, params }).length <= LIMITS.cursor - 40);
  });
  test("anything else is not a cursor", () => {
    for (const text of ["", "not a cursor!", "AAAA", Buffer.from([2, 0, 0, 0, 1]).toString("base64url")]) {
      assert.equal(decodeCursor(text), undefined, text);
    }
  });
  test("canonical parameters: sorted keys, sorted and deduplicated lists", () => {
    assert.equal(canonicalParams({ b: ["y", "x", "y"], a: "v" }), '{"a":"v","b":["x","y"]}');
  });
});

describe("layout", () => {
  test("a result that fits is written whole, without overview or cursor", () => {
    const r = renderDocument(doc([[2], [1]], { diagnostics: ["Diagnostics: 1 unresolved.", "- A.java:1 unresolved X"] }), 12_000);
    assert.equal(
      r.text,
      [
        "Test: everything.",
        "",
        "## group 0",
        "### section 0.0",
        "- item 0.0.0",
        "- item 0.0.1",
        "",
        "## group 1",
        "### section 1.0",
        "- item 1.0.0",
        "",
        "Diagnostics: 1 unresolved.",
        "- A.java:1 unresolved X",
      ].join("\n"),
    );
  });

  test("an empty result says so", () => {
    assert.equal(renderDocument(doc([]), 12_000).text, "Test: everything.\n\nNothing to show for this scope.");
  });

  test("over budget: overview, details, omission notice and cursor, within the budget", () => {
    const d = doc([[400], [10], [10]], {}, (id) => `${id} ${"x".repeat(40)}`);
    const r = renderDocument(d, 5_000);
    const lines = r.text.split("\n");
    assert.ok(r.text.length <= 5_000);
    assert.match(lines[0]!, /^Test: everything\. Showing items 1-\d+ of 420\.$/);
    assert.deepEqual(lines.slice(1, 6), ["", "Overview: 3 groups, 420 items.", "- group 0", "- group 1", "- group 2"]);
    assert.ok(lines.includes("## group 0"));
    const omission = lines.find((l) => l.startsWith("Omitted:"))!;
    assert.match(omission, /^Omitted: group0 has \d+ more items; narrow with group=0\. 2 more groups: group1, group2\.$/);
    assert.match(lines.at(-1)!, /^Next page: call again with cursor="[A-Za-z0-9_-]+"\.$/);
  });

  test("pages cover every item exactly once, in order, and the next page continues the open group", () => {
    const d = doc([[30, 30], [5], [60]], {}, (id) => `${id} ${"y".repeat(100)}`);
    const all = pages(d, 5_000);
    assert.ok(all.length > 2);
    const expected = d.groups.flatMap((g) => g.sections.flatMap((s) => s.items.map((i) => `- ${i.label}`)));
    assert.deepEqual(all.flatMap(itemsOf), expected);
    const second = all[1]!.split("\n");
    assert.ok(!second.some((l) => l.startsWith("Overview:")), "the overview is not repeated");
    assert.ok(second.some((l) => l.endsWith(" (continued)")), "the open group is named again");
  });

  test("progress: the first item of a page is written even if it alone exceeds what is left", () => {
    const big = "z".repeat(600);
    const d: OutputDocument = {
      ...doc([[3], [3]]),
      // Six long heads fill the overview's 40%, leaving less than one item with its heads.
      groups: [0, 1, 2, 3, 4, 5].map((g) => ({
        name: `g${g}`,
        head: `${big} ${g}`,
        sections: [{ head: big, items: [0, 1, 2].map((i) => ({ label: `item ${g}.${i} ${big}` })) }],
      })),
    };
    const all = pages(d, 5_000);
    assert.equal(itemsOf(all[0]!).length, 1, "the first page holds only the item that did not fit");
    assert.equal(all.flatMap(itemsOf).length, 18);
  });

  test("the first line is cut from its end, so the scope goes first", () => {
    const r = renderDocument(doc([[1]], { summary: { scale: "S".repeat(280), incomplete: "Incomplete: 1 file.", scope: "Scope: x." } }), 12_000);
    const first = r.text.split("\n")[0]!;
    assert.equal(first.length, LIMITS.firstLine);
    assert.ok(first.includes("Incomplete") && !first.includes("Scope"));
  });

  test("the omission notice drops group names before the narrowing parameters, and never cuts them", () => {
    const d = doc([[400], [1], [1], [1]], {}, (id) => `${id} ${"x".repeat(40)}`);
    const groups = d.groups.map((g, i) => (i === 0 ? { ...g, narrow: `rule="${"r".repeat(400)}"` } : { ...g, name: "n".repeat(90) }));
    const omission = renderDocument({ ...d, groups }, 5_000).text.split("\n").find((l) => l.startsWith("Omitted:"))!;
    assert.ok(omission.length <= LIMITS.omission);
    assert.ok(omission.includes(`rule="${"r".repeat(400)}"`));
    assert.match(omission, /3 more groups: n+, …\.$/);
  });

  test("a parameter that cannot fit is left out, not cut", () => {
    const d = doc([[400], [1]], {}, (id) => `${id} ${"x".repeat(40)}`);
    const groups = d.groups.map((g, i) => (i === 0 ? { ...g, narrow: `rule="${"r".repeat(700)}"` } : g));
    const omission = renderDocument({ ...d, groups }, 5_000).text.split("\n").find((l) => l.startsWith("Omitted:"))!;
    assert.equal(omission, `Omitted: group0 has ${omission.match(/has (\d+)/)![1]} more items. 1 more group: group1.`);
  });
});

describe("errors", () => {
  test("budget outside 5,000-18,000 is an invalid parameter (ADR-0011)", () => {
    for (const budget of [4_999, 18_001, 12_000.5]) {
      const r = renderDocument(doc([[1]]), budget);
      assert.equal(r.ok, false);
      assert.match(r.text, /^Error \(invalid-parameter\): budget must be/);
    }
    for (const budget of [5_000, 18_000]) assert.equal(renderDocument(doc([[1]]), budget).ok, true, String(budget));
  });
  test("narrowing parameters over 500 bytes are rejected by the renderer too", () => {
    const r = renderDocument(doc([[1]], { params: JSON.stringify({ n: "x".repeat(500) }) }), 12_000);
    assert.match(r.text, /^Error \(invalid-parameter\): the narrowing parameters are longer than 500 bytes/);
  });
  test("a cursor for different results is stale", () => {
    const d = doc([[300]], {}, (id) => `${id} ${"x".repeat(40)}`);
    const state = decodeCursor(cursorOf(renderDocument(d, 5_000).text)!)!;
    const changed = { ...d, groups: [{ ...d.groups[0]!, head: "renamed" }] };
    const r = renderDocument(changed, 5_000, state);
    assert.equal(r.ok, false);
    assert.match(r.text, /^Error \(stale-cursor\): .*\nNext: Call again without cursor/);
  });
  test("error text never exceeds 8,000 characters and keeps the next action first", () => {
    const r = renderError({ kind: "config", message: "overlap", next: "Fix the selectors.", details: Array.from({ length: 500 }, (_, i) => `detail ${i} ${"d".repeat(80)}`) });
    assert.ok(r.text.length <= LIMITS.error);
    assert.deepEqual(r.text.split("\n").slice(0, 2), ["Error (config): overlap", "Next: Fix the selectors."]);
    assert.match(r.text.split("\n").at(-1)!, /^… and \d+ more$/);
  });
});

describe("dependency graph view", async () => {
  const g = await analyzeJavaProject(fixture("cycles"));
  const order = "src/main/java/com/shop/order";
  const payment = "src/main/java/com/shop/payment";
  const inventory = "src/main/java/com/shop/inventory";

  test("fixture: cycles first, then packages by dependency count", () => {
    const r = renderDependencyGraph(g);
    assert.equal(
      r.text,
      [
        "Dependency graph: 8 files, 8 source types in 4 packages, 5 type edges between packages, 1 package cycle, 2 type cycles.",
        "",
        "## Package cycles: 1",
        "### 2 packages: com.shop.order -> com.shop.payment -> com.shop.order",
        "- com.shop.order -> com.shop.payment (1 type edge)",
        "- com.shop.payment -> com.shop.order (2 type edges)",
        "",
        "## Type cycles: 2",
        "### 3 types: com.shop.inventory.Location -> com.shop.inventory.Stock -> com.shop.inventory.Warehouse -> com.shop.inventory.Location",
        `- com.shop.inventory.Location -> com.shop.inventory.Stock [uses] (${inventory}/Location.java:4)`,
        `- com.shop.inventory.Stock -> com.shop.inventory.Warehouse [uses] (${inventory}/Stock.java:4)`,
        `- com.shop.inventory.Warehouse -> com.shop.inventory.Location [uses] (${inventory}/Warehouse.java:4)`,
        "### 2 types: com.shop.order.OrderService -> com.shop.payment.PaymentService -> com.shop.order.OrderService",
        `- com.shop.order.OrderService -> com.shop.payment.PaymentService [import,uses] x3 (${order}/OrderService.java:3, :9, :11)`,
        `- com.shop.payment.PaymentService -> com.shop.order.OrderService [import,uses] x2 (${payment}/PaymentService.java:5, :8)`,
        "",
        "## com.shop.order: 3 types, 2 out, 2 in, 1 external",
        "### -> com.shop.common (1 type edge)",
        `- Order -> Money [import,uses] x2 (${order}/Order.java:3, :7)`,
        "### -> com.shop.payment (1 type edge)",
        `- OrderService -> PaymentService [import,uses] x3 (${order}/OrderService.java:3, :9, :11)`,
        "",
        "## com.shop.payment: 1 type, 3 out, 1 in, 0 external",
        "### -> com.shop.order (2 type edges)",
        `- PaymentService -> Order [import,uses] x2 (${payment}/PaymentService.java:4, :10)`,
        `- PaymentService -> OrderService [import,uses] x2 (${payment}/PaymentService.java:5, :8)`,
        "### -> com.shop.common (1 type edge)",
        `- PaymentService -> Money [import,uses] x3 (${payment}/PaymentService.java:3, :10, :12)`,
        "",
        "## com.shop.common: 1 type, 0 out, 2 in, 0 external",
        "### no outgoing dependencies; used by",
        "- <- com.shop.order (1 type edge)",
        "- <- com.shop.payment (1 type edge)",
        "",
        "## com.shop.inventory: 3 types, 0 out, 0 in, 0 external",
        "### no dependencies on other packages",
        "- (none)",
      ].join("\n"),
    );
  });

  test("narrowing: section and namespaces, stated in the first line", () => {
    const cycles = renderDependencyGraph(g, { query: { section: "cycles", namespaces: ["com.shop.inventory"] } }).text.split("\n");
    assert.match(cycles[0]!, / Scope: namespaces=\["com\.shop\.inventory"\] section="cycles"\.$/);
    assert.deepEqual(cycles.filter((l) => l.startsWith("#")), [
      "## Type cycles: 1",
      "### 3 types: com.shop.inventory.Location -> com.shop.inventory.Stock -> com.shop.inventory.Warehouse -> com.shop.inventory.Location",
    ]);
    const deps = renderDependencyGraph(g, { query: { section: "dependencies", namespaces: ["com.shop.payment", "com.shop.payment"] } }).text;
    assert.deepEqual(deps.split("\n").filter((l) => l.startsWith("## ")), ["## com.shop.payment: 1 type, 3 out, 1 in, 0 external"]);
  });

  test("an unknown namespace is an invalid parameter that lists the known ones", () => {
    const r = renderDependencyGraph(g, { query: { namespaces: ["com.shop.common", "com.shop.nope", "org.springframework.stereotype"] } });
    assert.equal(r.ok, false);
    assert.equal(
      r.text,
      [
        'Error (invalid-parameter): namespaces has names that are not source namespaces: "com.shop.nope", "org.springframework.stereotype".',
        "Next: Call again with namespaces from the list below (closest first), or omit namespaces.",
        "",
        "Source namespaces (4), closest first:",
        '"com.shop.common"',
        '"com.shop.inventory"',
        '"com.shop.order"',
        '"com.shop.payment"',
      ].join("\n"),
    );
  });

  test("names in the error are the values the tool takes, so the default package is \"\"", () => {
    const d = new GraphBuilder();
    d.addNode({ id: "A", name: "A", namespace: "", origin: "source" });
    d.addNode({ id: "a.B", name: "B", namespace: "a", origin: "source" });
    const graph = d.build([], 2, 0, { total: 0, resolvedSource: 0, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
    assert.equal(
      renderDependencyGraph(graph, { query: { namespaces: ["(default)"] } }).text,
      [
        'Error (invalid-parameter): namespaces has names that are not source namespaces: "(default)".',
        "Next: Call again with namespaces from the list below (closest first), or omit namespaces.",
        "",
        "Source namespaces (2), closest first:",
        '""',
        '"a"',
      ].join("\n"),
    );
    assert.equal(renderDependencyGraph(graph, { query: { namespaces: [""] } }).ok, true);
  });

  test("the closest names come first, so a typo's neighbour survives a long list", () => {
    const d = new GraphBuilder();
    for (const ns of ["a.x", "b.y", "b.z"]) d.addNode({ id: `${ns}.T`, name: "T", namespace: ns, origin: "source" });
    const graph = d.build([], 3, 0, { total: 0, resolvedSource: 0, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
    const lines = renderDependencyGraph(graph, { query: { namespaces: ["b.q"] } }).text.split("\n");
    assert.deepEqual(lines.slice(3), ["Source namespaces (3), closest first:", '"b.y"', '"b.z"', '"a.x"']);
    const none = renderDependencyGraph(new GraphBuilder().build([], 0, 0, { total: 0, resolvedSource: 0, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 }), { query: { namespaces: ["x"] } });
    assert.deepEqual(none.text.split("\n").slice(3), ["Source namespaces (0), closest first:", "(none)"]);
  });

  test("the budget is checked before the namespaces", () => {
    assert.match(renderDependencyGraph(g, { query: { namespaces: ["nope"] }, budget: 1 }).text, /^Error \(invalid-parameter\): budget must be/);
  });

  test("a package others only depend on is still shown", () => {
    const r = renderDependencyGraph(g, { query: { namespaces: ["com.shop.common"] } }).text.split("\n");
    assert.match(r[0]!, / Scope: namespaces=\["com\.shop\.common"\]\.$/);
    assert.deepEqual(r.slice(1), [
      "",
      "## com.shop.common: 1 type, 0 out, 2 in, 0 external",
      "### no outgoing dependencies; used by",
      "- <- com.shop.order (1 type edge)",
      "- <- com.shop.payment (1 type edge)",
    ]);
  });

  test("incoming (ADR-0011): packages by how much others use them, each with who uses it", () => {
    const r = renderDependencyGraph(g, { query: { section: "dependencies", direction: "incoming" } });
    assert.equal(
      r.text,
      [
        'Dependency graph: 8 files, 8 source types in 4 packages, 5 type edges between packages, 1 package cycle, 2 type cycles. Scope: section="dependencies" direction="incoming".',
        "",
        "## com.shop.common: 1 type, 2 in, 0 out",
        "### <- com.shop.order (1 type edge)",
        `- Order -> Money [import,uses] x2 (${order}/Order.java:3, :7)`,
        "### <- com.shop.payment (1 type edge)",
        `- PaymentService -> Money [import,uses] x3 (${payment}/PaymentService.java:3, :10, :12)`,
        "",
        "## com.shop.order: 3 types, 2 in, 2 out",
        "### <- com.shop.payment (2 type edges)",
        `- PaymentService -> Order [import,uses] x2 (${payment}/PaymentService.java:4, :10)`,
        `- PaymentService -> OrderService [import,uses] x2 (${payment}/PaymentService.java:5, :8)`,
        "",
        "## com.shop.payment: 1 type, 1 in, 3 out",
        "### <- com.shop.order (1 type edge)",
        `- OrderService -> PaymentService [import,uses] x3 (${order}/OrderService.java:3, :9, :11)`,
        "",
        "## com.shop.inventory: 3 types, 0 in, 0 out",
        "### not used by other packages",
        "- (none)",
      ].join("\n"),
    );
  });

  test("incoming: namespaces picks the packages being used; cycles do not depend on the direction", () => {
    const users = renderDependencyGraph(g, { query: { namespaces: ["com.shop.order"], direction: "incoming" } }).text.split("\n");
    assert.match(users[0]!, / Scope: namespaces=\["com\.shop\.order"\] direction="incoming"\.$/);
    assert.deepEqual(users.filter((l) => l.startsWith("## ")), ["## Package cycles: 1", "## Type cycles: 1", "## com.shop.order: 3 types, 2 in, 2 out"]);
    const cycles = (direction: "incoming" | "outgoing") =>
      renderDependencyGraph(g, { query: { section: "cycles", direction } }).text.split("\n").slice(1);
    assert.deepEqual(cycles("incoming"), cycles("outgoing"));
  });

  test("the first line says when the analysis is incomplete", async () => {
    const broken = await analyzeJavaProject(fixture("broken"));
    assert.match(renderDependencyGraph(broken).text.split("\n")[0]!, / type cycles\. Incomplete: 2 files with syntax errors\.$/);
  });

  test("invalid parameters are errors with the next action", () => {
    const r = renderDependencyGraph(g, { query: { section: "everything" as never } });
    assert.equal(r.ok, false);
    assert.match(r.text, /^Error \(invalid-parameter\): section must be one of all, cycles, dependencies, diagnostics/);
    assert.match(renderDependencyGraph(g, { query: { direction: "up" as never } }).text, /^Error \(invalid-parameter\): direction must be one of outgoing, incoming/);
    assert.equal(renderDependencyGraph(g, { cursor: "nope!" }).ok, false);
    // A cursor is only bytes: parameters read back from it are validated like explicit ones.
    for (const params of ["{}", "null", '{"namespaces":[],"section":"bogus"}', '{"namespaces":[1],"section":"all"}']) {
      const forged = encodeCursor({ position: 1, fingerprint: FP, params });
      assert.match(renderDependencyGraph(g, { cursor: forged }).text, /^Error \(invalid-parameter\): cursor is not a cursor this tool issued/, params);
    }
  });
});

describe("dependency graph view: ordering and pages", () => {
  // Every expected order here is the opposite of plain name order, so dropping a rule fails the test.
  const b = new GraphBuilder();
  const types = ["p0.A", "p0.B", "p1.C", "p1.D", "p1.H", "p2.E", "p2.F", "p3.G"];
  for (const id of types) b.addNode({ id, name: id, namespace: id.slice(0, 2), origin: "source" });
  const edge = (from: string, to: string) => b.addEdge(from, to, "uses", { file: `${from}.java`, line: 1 });
  edge("p0.A", "p0.B");
  edge("p0.B", "p0.A");
  edge("p1.C", "p1.D");
  edge("p1.D", "p1.H");
  edge("p1.H", "p1.C");
  edge("p2.E", "p0.A");
  edge("p2.E", "p3.G");
  edge("p2.F", "p3.G");
  edge("p0.B", "p2.F");
  const empty = { total: 0, resolvedSource: 0, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 };
  const graph = b.build([], 8, 0, empty);

  test("package cycles, then type cycles by size, then packages by in + out and targets by type edges", () => {
    const heads = renderDependencyGraph(graph).text.split("\n").filter((l) => l.startsWith("#"));
    assert.deepEqual(heads, [
      "## Package cycles: 1",
      "### 2 packages: p0 -> p2 -> p0",
      "## Type cycles: 2",
      "### 3 types: p1.C -> p1.D -> p1.H -> p1.C",
      "### 2 types: p0.A -> p0.B -> p0.A",
      "## p2: 2 types, 3 out, 1 in, 0 external",
      "### -> p3 (2 type edges)",
      "### -> p0 (1 type edge)",
      "## p0: 2 types, 1 out, 1 in, 0 external",
      "### -> p2 (1 type edge)",
      "## p3: 1 type, 0 out, 2 in, 0 external",
      "### no outgoing dependencies; used by",
      "## p1: 3 types, 0 out, 0 in, 0 external",
      "### no dependencies on other packages",
    ]);
  });

  test("incoming: packages by incoming type edges, users by their type edges, ties by name", () => {
    const heads = renderDependencyGraph(graph, { query: { section: "dependencies", direction: "incoming" } }).text.split("\n").filter((l) => l.startsWith("#"));
    assert.deepEqual(heads, [
      "## p3: 1 type, 2 in, 0 out",
      "### <- p2 (2 type edges)",
      "## p0: 2 types, 1 in, 1 out",
      "### <- p2 (1 type edge)",
      "## p2: 2 types, 1 in, 3 out",
      "### <- p0 (1 type edge)",
      "## p1: 3 types, 0 in, 0 out",
      "### not used by other packages",
    ]);
    const u = new GraphBuilder();
    for (const id of ["a.A", "z.Z1", "z.Z2", "t.T"]) u.addNode({ id, name: id, namespace: id.slice(0, 1), origin: "source" });
    for (const from of ["a.A", "z.Z1", "z.Z2"]) u.addEdge(from, "t.T", "uses", { file: `${from}.java`, line: 1 });
    const users = renderDependencyGraph(u.build([], 4, 0, empty), { query: { namespaces: ["t"], direction: "incoming" } }).text;
    assert.deepEqual(users.split("\n").filter((l) => l.startsWith("### ")), ["### <- z (2 type edges)", "### <- a (1 type edge)"]);
  });

  test("the first line says how many of the source types are test code (ADR-0019)", async () => {
    // Without blueprint.yml's scope the graph covers the whole root: App, Gen and lib's Util, and the two under src/test/java.
    const whole = renderDependencyGraph(await analyzeJavaProject(fixture("scope"))).text;
    assert.match(whole, /^Dependency graph: 5 files, 5 source types \(2 in test code\) in 3 packages, /);
    const t = new GraphBuilder();
    const add = (name: string, file: string) => t.addNode({ id: `a.${name}`, name, namespace: "a", origin: "source", file });
    add("Main", "src/main/java/a/Main.java");
    add("MainTest", "m/src/test/java/a/MainTest.java");
    add("Fixture", "src/test/resources/p/src/test/java/a/Fixture.java"); // not test code: ADR-0013's rule
    add("Slow", "src/integrationTest/java/a/Slow.java"); // analyzed, but only src/test/java counts
    t.addNode({ id: "org.junit.Test", name: "Test", namespace: "org.junit", origin: "external" });
    const g = t.build([], 4, 0, empty);
    const first = (query: object) => renderDependencyGraph(g, { query }).text.split("\n")[0]!;
    assert.match(first({}), /^Dependency graph: 4 files, 4 source types \(1 in test code\) in 1 package, /);
    // The scale is of the whole analysis, so narrowing does not change it (ADR-0007).
    assert.match(first({ section: "cycles", namespaces: ["a"] }), / 4 source types \(1 in test code\) in 1 package, .* Scope: /);
  });

  test("unresolved share and diagnostics: counts summed per code, codes in fixed order, three examples", () => {
    const d = new GraphBuilder();
    d.addNode({ id: "a.A", name: "A", namespace: "a", origin: "source" });
    const diagnostics = [
      { code: "unresolved" as const, file: "b/B.java", line: 2, message: "", name: "Ghost", count: 3 },
      // The syntax error sorts last by file, so only the code order puts it first among the examples.
      { code: "syntax-error" as const, file: "z/Z.java", line: 5, message: "", count: 1 },
      { code: "ambiguous" as const, file: "a/A.java", line: 9, message: "", name: "Shared", count: 2 },
      { code: "unresolved" as const, file: "c/C.java", line: 1, message: "", name: "Nope", count: 1 },
      { code: "external-candidate" as const, file: "c/C.java", line: 4, message: "", name: "Maybe", count: 1 },
    ];
    const stats = { ...empty, total: 200, unresolved: 3, ambiguous: 1 };
    const lines = renderDependencyGraph(d.build(diagnostics, 3, 1, stats)).text.split("\n");
    assert.match(lines[0]!, / Incomplete: 1 file with syntax errors, 2\.0% of references unresolved\.$/);
    assert.deepEqual(lines.slice(-4), [
      "Diagnostics: 1 syntax-error, 2 ambiguous, 4 unresolved, 1 external-candidate.",
      "- z/Z.java:5 syntax-error",
      "- a/A.java:9 ambiguous Shared",
      "- b/B.java:2 unresolved Ghost",
    ]);
    const tiny = renderDependencyGraph(d.build([], 1, 0, { ...empty, total: 2_000, unresolved: 1 })).text.split("\n")[0]!;
    assert.match(tiny, / Incomplete: <0\.1% of references unresolved\.$/);
  });

  test("a cursor carries the narrowing; repeating it is fine, changing it is an error", () => {
    const big = new GraphBuilder();
    for (let i = 0; i < 400; i++) {
      big.addNode({ id: `a.T${i}`, name: `T${i}`, namespace: "a", origin: "source" });
      big.addNode({ id: `b.U${i}`, name: `U${i}`, namespace: "b", origin: "source" });
      big.addEdge(`a.T${i}`, `b.U${i}`, "uses", { file: `a/T${i}.java`, line: 1 });
    }
    const huge = big.build([], 800, 0, empty);
    const query = { section: "dependencies" as const };
    const first = renderDependencyGraph(huge, { query, budget: 5_000 }).text;
    assert.match(first, /narrow with namespaces=\["a"\]\./);
    const cursor = cursorOf(first)!;
    const omitted = renderDependencyGraph(huge, { cursor, budget: 5_000 });
    const repeated = renderDependencyGraph(huge, { cursor, query, budget: 8_000 });
    assert.equal(omitted.ok, true);
    assert.equal(repeated.ok, true);
    assert.match(omitted.text.split("\n")[0]!, /Showing items \d+-\d+ of 401\. Scope: section="dependencies"\.$/);
    const changed = renderDependencyGraph(huge, { cursor, query: { section: "all" }, budget: 5_000 });
    assert.equal(changed.ok, false);
    assert.match(changed.text, /^Error \(invalid-parameter\): the narrowing parameters differ/);
    const incoming = renderDependencyGraph(huge, { query: { section: "dependencies", direction: "incoming" }, budget: 5_000 }).text;
    assert.match(incoming, /narrow with namespaces=\["b"\]\./);
    const flipped = renderDependencyGraph(huge, { cursor: cursorOf(incoming)!, query: { direction: "outgoing" }, budget: 5_000 });
    assert.match(flipped.text, /^Error \(invalid-parameter\): the narrowing parameters differ/);
    const narrowed = cursorOf(renderDependencyGraph(huge, { query: { namespaces: ["a"] }, budget: 5_000 }).text)!;
    const gone = renderDependencyGraph(graph, { cursor: narrowed, budget: 5_000 });
    assert.equal(gone.text, "Error (stale-cursor): namespaces in this cursor no longer exist: \"a\".\nNext: Call again without cursor to start from the first page.");
  });
});

describe("dependency graph view: diagnostics (ADR-0011)", () => {
  const b = new GraphBuilder();
  for (const [id, file] of [["a.A", "a/A.java"], ["b.B", "b/B.java"], ["c.C", "c/C.java"]] as const) {
    b.addNode({ id, name: id.slice(2), namespace: id.slice(0, 1), origin: "source", file, line: 1 });
  }
  // A package cycle, so a diagnostics listing that let cycles in would show it.
  b.addEdge("a.A", "b.B", "uses", { file: "a/A.java", line: 2 });
  b.addEdge("b.B", "a.A", "uses", { file: "b/B.java", line: 2 });
  const unresolved = (file: string, line: number, name: string, count = 1) =>
    ({ code: "unresolved" as const, file, line, message: `${name} could not be resolved to a type.`, name, count });
  // Input order is the opposite of every expected order: code, file weight, path, line.
  const diagnostics = [
    { code: "external-candidate" as const, file: "c/C.java", line: 4, message: "Maybe is not in the sources.", name: "Maybe", count: 1 },
    unresolved("c/C.java", 1, "Nope"),
    unresolved("a/A.java", 3, "Zed"),
    unresolved("b/B.java", 7, "Other"),
    unresolved("b/B.java", 2, "Ghost", 3),
    { code: "ambiguous" as const, file: "a/A.java", line: 9, message: "Shared matches more than one type.", name: "Shared", candidates: ["x.Shared", "y.Shared"], count: 2 },
    { code: "duplicate-type" as const, file: "b/Dup.java", line: 1, message: "Type b.B is also declared in b/B.java; this declaration is ignored.", name: "b.B", count: 1 },
    { code: "syntax-error" as const, file: "z/Z.java", line: 5, message: "File has syntax errors.", count: 1 },
  ];
  const empty = { total: 0, resolvedSource: 0, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 };
  const graph = b.build(diagnostics, 5, 1, empty);

  test("by code, then files by how many, then lines; no summary of themselves in the tail", () => {
    const lines = renderDependencyGraph(graph, { query: { section: "diagnostics" } }).text.split("\n");
    assert.match(lines[0]!, / Scope: section="diagnostics"\.$/);
    assert.deepEqual(lines.slice(1), [
      "",
      "## syntax-error: 1 in 1 file",
      "### z/Z.java (1)",
      "- line 5: File has syntax errors.",
      "",
      "## duplicate-type: 1 in 1 file",
      "### b/Dup.java (1)",
      "- line 1: Type b.B is also declared in b/B.java; this declaration is ignored.",
      "",
      "## ambiguous: 2 in 1 file",
      "### a/A.java (2)",
      "- line 9 (x2): Shared matches more than one type. (x.Shared, y.Shared)",
      "",
      "## unresolved: 6 in 3 files",
      "### b/B.java (4)",
      "- line 2 (x3): Ghost could not be resolved to a type.",
      "- line 7: Other could not be resolved to a type.",
      "### a/A.java (1)",
      "- line 3: Zed could not be resolved to a type.",
      "### c/C.java (1)",
      "- line 1: Nope could not be resolved to a type.",
      "",
      "## external-candidate: 1 in 1 file",
      "### c/C.java (1)",
      "- line 4: Maybe is not in the sources.",
    ]);
  });

  test("namespaces picks the files of those packages, and says how many are in files of no package", () => {
    const lines = renderDependencyGraph(graph, { query: { section: "diagnostics", namespaces: ["a"] } }).text.split("\n");
    assert.deepEqual(lines.slice(1), [
      "",
      "## ambiguous: 2 in 1 file",
      "### a/A.java (2)",
      "- line 9 (x2): Shared matches more than one type. (x.Shared, y.Shared)",
      "",
      "## unresolved: 1 in 1 file",
      "### a/A.java (1)",
      "- line 3: Zed could not be resolved to a type.",
      "",
      "2 diagnostics are in files that belong to no package; call without namespaces to see them.",
    ]);
    const clean = new GraphBuilder();
    clean.addNode({ id: "a.A", name: "A", namespace: "a", origin: "source", file: "a/A.java", line: 1 });
    assert.deepEqual(renderDependencyGraph(clean.build([], 1, 0, empty), { query: { section: "diagnostics" } }).text.split("\n").slice(1), [
      "",
      "Nothing to show for this scope.",
    ]);
  });

  test("other sections keep the summary with examples, and list no diagnostics", () => {
    const text = renderDependencyGraph(graph).text;
    assert.ok(!text.includes("## unresolved"));
    assert.match(text, /\nDiagnostics: 1 syntax-error, 1 duplicate-type, 2 ambiguous, 6 unresolved, 1 external-candidate\.\n- z\/Z\.java:5 syntax-error\n/);
  });
});
