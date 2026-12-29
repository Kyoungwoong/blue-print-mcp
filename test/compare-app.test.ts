// The picture of compare_architecture (ADR-0023): its data, how it travels over MCP, and the page's
// own scripts. The graphs are built by hand, so no git runs here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import vm from "node:vm";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { BaseComparison } from "../src/compare.ts";
import { compareArchitecture } from "../src/core/compare.ts";
import { type DependencyGraph, GraphBuilder } from "../src/core/graph.ts";
import { comparisonPicture, PICTURE_LIMITS } from "../src/core/output/compare-picture.ts";
import { renderComparison } from "../src/core/output/compare-view.ts";
import { parseBlueprint } from "../src/core/rules/config.ts";
import { checkRules } from "../src/core/rules/engine.ts";
import { COMPARE_APP_DATA, COMPARE_APP_URI } from "../src/mcp/compare-app.ts";
import { createServer } from "../src/mcp/server.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REASON = "The domain knows nothing of the application.";
const RULES = `version: 1
project:
  basePackage: com.shop
layers:
  domain:
    packages: ["..domain.."]
  app:
    packages: ["..app.."]
  util:
    packages: ["..util.."]
rules:
  - id: layer-direction
    type: layers
    allow:
      app: [domain, util]
      domain: []
      util: []
    reason: ${REASON}
`;

/** "pkg.Type -> pkg.Type" lines; every type named is a source type, and line n is the nth reference. */
function graph(...edges: string[]): DependencyGraph {
  const b = new GraphBuilder();
  const seen = new Set<string>();
  const node = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const dot = id.lastIndexOf(".");
    b.addNode({ id, name: id.slice(dot + 1), namespace: id.slice(0, Math.max(0, dot)), origin: "source", file: `${id.replaceAll(".", "/")}.java`, line: 1 });
  };
  for (const [i, edge] of edges.entries()) {
    const [from, to] = edge.split(" -> ") as [string, string | undefined];
    node(from);
    if (to === undefined) continue;
    node(to);
    b.addEdge(from, to, "uses", { file: `${from.replaceAll(".", "/")}.java`, line: i + 1 });
  }
  return b.build([], seen.size, 0, { total: edges.length, resolvedSource: edges.length, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
}

function comparison(baseGraph: DependencyGraph, currentGraph: DependencyGraph, rules = RULES): BaseComparison {
  const parsed = parseBlueprint(rules);
  if (!parsed.ok) assert.fail(JSON.stringify(parsed.problems));
  const check = (g: DependencyGraph) => checkRules(g, parsed.blueprint);
  return {
    base: "main",
    commit: COMMIT,
    baseCommit: COMMIT,
    mergeBases: 1,
    changedFiles: 4,
    blueprint: "same",
    baseGraph,
    currentGraph,
    comparison: compareArchitecture(baseGraph, currentGraph, check(baseGraph), check(currentGraph)),
  };
}
const pictureOf = (c: BaseComparison, namespaces?: string[]) => comparisonPicture(c, c.baseGraph, c.currentGraph, c.comparison, namespaces);

/**
 * app -> util is gone, app -> domain gained a type dependency, and domain -> app is new and breaks
 * layer-direction twice, over two type dependencies.
 */
const shop = () =>
  comparison(
    graph("com.shop.app.OrderService -> com.shop.domain.Order", "com.shop.app.Legacy -> com.shop.util.Util"),
    graph(
      "com.shop.app.OrderService -> com.shop.domain.Order",
      "com.shop.app.OrderService -> com.shop.domain.Price",
      "com.shop.domain.Price -> com.shop.app.OrderService",
      "com.shop.domain.Order -> com.shop.app.OrderService",
      "com.shop.util.Util",
    ),
  );

describe("comparisonPicture", () => {
  test("the changed package dependencies, the violated one first, and the new violations with their reason", () => {
    const p = pictureOf(shop());
    assert.deepEqual(p.counts, { violations: { new: 2, gone: 0, already: 0 }, packages: { added: 1, removed: 1, changed: 1 }, types: { added: 1, removed: 1 } });
    assert.equal(p.commit, "0123456");
    assert.deepEqual(p.pairs, [
      {
        from: "com.shop.domain",
        to: "com.shop.app",
        state: "added",
        plus: 2,
        minus: 0,
        violations: 2,
        types: [
          { from: "com.shop.domain.Order", to: "com.shop.app.OrderService", at: "com/shop/domain/Order.java:4" },
          { from: "com.shop.domain.Price", to: "com.shop.app.OrderService", at: "com/shop/domain/Price.java:3" },
        ],
        moreTypes: 0,
      },
      {
        from: "com.shop.app",
        to: "com.shop.util",
        state: "removed",
        plus: 0,
        minus: 1,
        violations: 0,
        types: [{ from: "com.shop.app.Legacy", to: "com.shop.util.Util", at: "com/shop/app/Legacy.java:2" }],
        moreTypes: 0,
      },
      { from: "com.shop.app", to: "com.shop.domain", state: "changed", plus: 1, minus: 0, violations: 0, types: [], moreTypes: 0 },
    ]);
    assert.deepEqual(p.violations, [
      { rule: "layer-direction", severity: "error", reason: REASON, what: "com.shop.domain.Order -> com.shop.app.OrderService", at: "com/shop/domain/Order.java:4" },
      { rule: "layer-direction", severity: "error", reason: REASON, what: "com.shop.domain.Price -> com.shop.app.OrderService", at: "com/shop/domain/Price.java:3" },
    ]);
  });

  test("its numbers are the text's, narrowed by namespaces too", () => {
    const c = shop();
    for (const namespaces of [[], ["com.shop.util"]]) {
      const p = pictureOf(c, namespaces);
      const first = renderComparison(c, c.baseGraph, c.currentGraph, c.comparison, { query: { namespaces } }).text.split("\n")[0]!;
      assert.ok(first.includes(`violations +${p.counts.violations!.new} new`), first);
      assert.ok(first.includes(`package dependencies +${p.counts.packages.added} -${p.counts.packages.removed}`), first);
      assert.ok(first.includes(`types +${p.counts.types.added} -${p.counts.types.removed}`), first);
    }
    const util = pictureOf(c, ["com.shop.util"]);
    assert.deepEqual(util.pairs.map((x) => `${x.from} -> ${x.to}`), ["com.shop.app -> com.shop.util"]);
    assert.deepEqual(util.namespaces, ["com.shop.util"]);
    assert.equal(util.counts.violations!.new, 0);
  });

  test("a new package cycle marks only its new edge, and counts once", () => {
    const rules = "version: 1\nproject:\n  basePackage: com.shop\nrules:\n  - id: no-cycles\n    type: no-cycles\n    level: package\n    reason: No cycles.\n";
    const p = pictureOf(comparison(graph("com.shop.a.A -> com.shop.b.B", "com.shop.b.C"), graph("com.shop.a.A -> com.shop.b.B", "com.shop.b.C -> com.shop.a.A"), rules));
    // Neither edge was in a cycle at the base, so both are new to the rule; only b -> a is a new dependency.
    assert.deepEqual(p.pairs.map((x) => [x.from, x.to, x.state, x.violations]), [
      ["com.shop.b", "com.shop.a", "added", 1],
      ["com.shop.a", "com.shop.b", "same", 1],
    ]);
    assert.equal(p.violations.length, 1);
    assert.match(p.violations[0]!.what, /^com\.shop\.a -> com\.shop\.b -> com\.shop\.a$/);
  });

  // A cycle stays in the selection when one of its packages is wanted, so its other edges are drawn too.
  test("narrowed to one package of a new cycle, its other dependencies keep what really changed", () => {
    for (const level of ["package", "class"]) {
      const rules = `version: 1\nproject:\n  basePackage: com.shop\nrules:\n  - id: no-cycles\n    type: no-cycles\n    level: ${level}\n    reason: No cycles.\n`;
      const c = comparison(
        graph("com.shop.c.C -> com.shop.a.A", "com.shop.b.B -> com.shop.c.C", "com.shop.b.B"),
        graph("com.shop.c.C -> com.shop.a.A", "com.shop.b.B -> com.shop.c.C", "com.shop.a.A -> com.shop.b.B", "com.shop.a.A -> com.shop.b.B2"),
        rules,
      );
      const p = pictureOf(c, ["com.shop.c"]);
      assert.deepEqual(p.pairs.map((x) => [x.from, x.to, x.state, x.plus, x.types.length, x.violations]), [
        ["com.shop.a", "com.shop.b", "added", 2, 2, 1],
        ["com.shop.b", "com.shop.c", "same", 0, 0, 1],
        ["com.shop.c", "com.shop.a", "same", 0, 0, 1],
      ], level);
      // The counts stay the narrowed text's: a -> b touches no wanted package.
      assert.equal(p.counts.packages.added, 0);

      // The same edge when both points have it, but with other type dependencies.
      const shifted = comparison(
        graph("com.shop.a.A -> com.shop.b.B", "com.shop.b.B -> com.shop.c.C"),
        graph("com.shop.a.A -> com.shop.b.B", "com.shop.a.A -> com.shop.b.B2", "com.shop.b.B -> com.shop.c.C", "com.shop.c.C -> com.shop.a.A"),
        rules,
      );
      const inside = pictureOf(shifted, ["com.shop.c"]).pairs.find((x) => x.from === "com.shop.a")!;
      assert.deepEqual([inside.state, inside.plus, inside.minus], ["changed", 1, 0], level);
    }
  });

  test("without rules the violations are absent, not zero", () => {
    const c = shop();
    const off = pictureOf({ ...c, comparison: compareArchitecture(c.baseGraph, c.currentGraph, undefined, undefined) });
    assert.equal(off.counts.violations, undefined);
    assert.deepEqual(off.violations, []);
  });

  test("every list is capped, and says how many it left out", () => {
    const edges: string[] = [];
    for (let i = 0; i < PICTURE_LIMITS.pairs + 3; i++) edges.push(`com.shop.domain.p${i}.A -> com.shop.app.B`);
    for (let i = 0; i < PICTURE_LIMITS.types + 2; i++) edges.push(`com.shop.app.many.T${i} -> com.shop.util.U`);
    const p = pictureOf(comparison(graph("com.shop.app.B", "com.shop.util.U"), graph(...edges)));
    assert.equal(p.pairs.length, PICTURE_LIMITS.pairs);
    assert.equal(p.morePairs, 4);
    assert.equal(p.violations.length, PICTURE_LIMITS.violations);
    assert.equal(p.moreViolations, PICTURE_LIMITS.pairs + 3 - PICTURE_LIMITS.violations);
    const many = pictureOf(comparison(graph("com.shop.util.U"), graph(...edges.slice(-PICTURE_LIMITS.types - 2))));
    assert.deepEqual([many.pairs[0]!.types.length, many.pairs[0]!.moreTypes], [PICTURE_LIMITS.types, 2]);
  });
});

async function connect(compare: () => Promise<BaseComparison | { error: { kind: "no-git"; detail: string } }>) {
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  const server = createServer({ root: ".", compare });
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverEnd);
  await client.connect(clientEnd);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
const html = readFileSync(new URL("../views/compare.html", import.meta.url), "utf8");

describe("compare_architecture's page over MCP", () => {
  test("only compare_architecture names the page, and the page can be read", async () => {
    const { client, close } = await connect(async () => shop());
    const { tools } = await client.listTools();
    const pages = tools.map((t) => [t.name, (t._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri]);
    assert.deepEqual(pages, [
      ["get_dependency_graph", undefined],
      ["detect_architecture_violation", undefined],
      ["analyze_change_impact", undefined],
      ["compare_architecture", COMPARE_APP_URI],
    ]);
    const { contents } = await client.readResource({ uri: COMPARE_APP_URI });
    await close();
    assert.equal(contents.length, 1);
    assert.equal(contents[0]!.mimeType, "text/html;profile=mcp-app");
    assert.equal((contents[0] as { text: string }).text, html);
  });

  test("the text is the one without a page, and the data is in _meta only", async () => {
    const c = shop();
    const { client, close } = await connect(async () => c);
    const result = await client.callTool({ name: "compare_architecture", arguments: { base: "main", namespaces: ["com.shop.util"] } });
    await close();
    const text = renderComparison(c, c.baseGraph, c.currentGraph, c.comparison, { query: { namespaces: ["com.shop.util"] } }).text;
    assert.deepEqual(result.content, [{ type: "text", text }]);
    assert.equal(result.structuredContent, undefined);
    assert.deepEqual(result._meta?.[COMPARE_APP_DATA], pictureOf(c, ["com.shop.util"]));
  });

  test("an error carries no data, and a next page says it continues", async () => {
    const failing = await connect(async () => ({ error: { kind: "no-git", detail: "" } }));
    const error = await failing.client.callTool({ name: "compare_architecture", arguments: { base: "main" } });
    await failing.close();
    assert.equal(error.isError, true);
    assert.equal(error._meta?.[COMPARE_APP_DATA], undefined);

    const long = "Long".repeat(15);
    const big = comparison(graph("com.shop.app.B"), graph(...Array.from({ length: 80 }, (_, i) => `com.shop.app.${long}${i}`)));
    const { client, close } = await connect(async () => big);
    const first = await client.callTool({ name: "compare_architecture", arguments: { base: "main", budget: 5000 } });
    const cursor = /cursor="([^"]+)"/.exec((first.content as { text: string }[])[0]!.text)?.[1];
    assert.ok(cursor);
    const second = await client.callTool({ name: "compare_architecture", arguments: { base: "main", cursor } });
    const refused = await client.callTool({ name: "compare_architecture", arguments: { base: "main", namespaces: ["com.nope"] } });
    await close();
    assert.deepEqual(second._meta?.[COMPARE_APP_DATA], { continued: true });
    assert.equal(refused.isError, true);
    assert.equal(refused._meta?.[COMPARE_APP_DATA], undefined);
  });
});

const script = (id: string) => {
  const found = new RegExp(`<script id="${id}">([\\s\\S]*?)</script>`).exec(html)?.[1];
  assert.ok(found, `script ${id}`);
  return found;
};

describe("views/compare.html", () => {
  test("loads nothing from outside, reads the server's key, and its scripts parse", () => {
    const urls = [...html.matchAll(/https?:\/\/[^\s"'`)]+/g)].map((m) => m[0]);
    assert.deepEqual([...new Set(urls)], ["http://www.w3.org/2000/svg"]); // a namespace name, not a request
    assert.doesNotMatch(html, /\b(?:src|href)=|@import|url\(|innerHTML|insertAdjacentHTML|document\.write|\bfetch\(/);
    assert.ok(html.includes(`const DATA = "${COMPARE_APP_DATA}";`));
    for (const id of ["bridge", "model", "view"]) new vm.Script(script(id));
  });

  test("talks to the official host implementation: start, theme, result, size, close", async () => {
    let listener: ((event: { source: unknown; data: unknown }) => void) | undefined;
    const copy = (value: unknown) => JSON.parse(JSON.stringify(value));
    const transport = {
      onmessage: undefined as ((message: never) => void) | undefined,
      async start() {},
      async close() {},
      async send(message: unknown) { listener!({ source: parent, data: copy(message) }); },
    };
    const parent = { postMessage: (message: unknown) => queueMicrotask(() => transport.onmessage!(copy(message) as never)) };
    const window = { parent, addEventListener: (_: string, l: typeof listener) => { listener = l; } };

    const bridge = new AppBridge(null, { name: "test-host", version: "1.0.0" }, {}, { hostContext: { theme: "dark" } });
    const sizes: unknown[] = [];
    bridge.onsizechange = (size) => sizes.push(size);
    const initialized = new Promise<void>((resolve) => { bridge.oninitialized = () => resolve(); });
    await bridge.connect(transport as never);

    const heard: [string, unknown?][] = [];
    const context = vm.createContext({ window, Map });
    vm.runInContext(script("bridge"), context);
    const page = (context.connectToHost as (handlers: object) => { resized(height: number): void })({
      ready: () => heard.push(["ready"]),
      context: (c: { theme?: string }) => heard.push(["context", c.theme]),
      failed: (m: string) => heard.push(["failed", m]),
      cancelled: () => heard.push(["cancelled"]),
      result: (r: unknown) => heard.push(["result", copy(r)]),
    });
    page.resized(1); // before the host answered: not sent, or the host would see it first
    await initialized;
    const result = { content: [{ type: "text" as const, text: "t" }], _meta: { [COMPARE_APP_DATA]: { continued: true } } };
    await bridge.sendToolInput({ arguments: {} });
    await bridge.sendToolResult(result);
    bridge.setHostContext({ theme: "light" });
    page.resized(420);
    assert.deepEqual(await bridge.teardownResource({}), {});
    listener!({ source: {}, data: { jsonrpc: "2.0", method: "ui/notifications/tool-cancelled" } }); // not from the host
    assert.deepEqual(heard, [["context", "dark"], ["ready"], ["result", result], ["context", "light"]]);
    assert.deepEqual(sizes, [{ height: 420 }]);
  });

  // A page that is not on screen gets no resize events, so it must not wait for one to tell its height.
  test("tells the host its height after drawing, without a resize event", () => {
    class FakeElement {
      children: unknown[] = [];
      hidden = false;
      textContent = "";
      clientWidth = 100;
      dataset = {};
      style = { setProperty() {} };
      classList = { add() {}, remove() {}, toggle() {} };
      setAttribute() {}
      addEventListener() {}
      append(...nodes: unknown[]) { this.children.push(...nodes); }
      replaceChildren(...nodes: unknown[]) { this.children = nodes; }
      getBoundingClientRect() { return { height: status.hidden ? 700 : 60 + status.textContent.length }; }
    }
    const status = new FakeElement();
    const page = new FakeElement();
    const create = () => new FakeElement();
    const document = {
      getElementById: (id: string) => (id === "page" ? page : status),
      createElement: create,
      createElementNS: create,
      body: new FakeElement(),
      documentElement: new FakeElement(),
    };
    const heights: number[] = [];
    let listener: (event: { source: unknown; data: unknown }) => void = () => {};
    const parent = {
      postMessage: (m: { id?: number; method?: string; params: { height: number } }) => {
        if (m.method === "ui/notifications/size-changed") heights.push(m.params.height);
      },
    };
    const window = { parent, addEventListener: (_: string, l: typeof listener) => { listener = l; } };
    class ResizeObserver { observe() {} }
    const context = vm.createContext({ window, document, ResizeObserver });
    for (const id of ["bridge", "model", "view"]) vm.runInContext(script(id), context);
    const tell = (message: object) => listener({ source: parent, data: { jsonrpc: "2.0", ...message } });
    tell({ id: 1, result: { hostContext: {} } });
    tell({ method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "Error: no.\nNext" }] } });
    assert.equal(status.textContent, "Error: no.");
    tell({ method: "ui/notifications/tool-result", params: { content: [], _meta: { [COMPARE_APP_DATA]: pictureOf(shop()) } } });
    assert.deepEqual(heights, [60, 70, 700]);
    assert.equal(page.hidden, false);
  });

  test("names lose their common package but never their last part", () => {
    const context = vm.createContext({});
    vm.runInContext(script("model"), context);
    const common = context.commonPackage as (names: string[]) => string;
    assert.equal(common(["com.shop.app", "com.shop.domain.order"]), "com.shop");
    assert.equal(common(["com.shop", "com.shop.app"]), "com");
    assert.equal(common(["com.shopping.a", "com.shop.b"]), "com");
    assert.equal(common(["", "com.shop.app", "com.shop.util"]), "com.shop");
    assert.equal(common(["", ""]), "");
    assert.equal(common(["app"]), "");
  });

  test("each package has one row a side, near its partners, and no two lines share an end", () => {
    const context = vm.createContext({});
    vm.runInContext(script("model"), context);
    const pairs = [{ from: "a", to: "z" }, { from: "b", to: "y" }, { from: "a", to: "x" }, { from: "b", to: "z" }];
    const plan = (context.layout as (pairs: object[], row: number) => { left: string[]; right: string[]; height: number; lines: { y1: number; y2: number }[] })(pairs, 28);
    assert.deepEqual([...plan.left], ["a", "b"]);
    assert.deepEqual([...plan.right], ["x", "z", "y"]); // x only from a, z from both, y only from b
    assert.equal(plan.height, 84);
    assert.equal(new Set(plan.lines.map((l) => l.y1)).size, 4);
    assert.equal(new Set(plan.lines.map((l) => l.y2)).size, 4);
    for (const l of plan.lines) assert.ok(l.y1 > 0 && l.y1 < 56 && l.y2 > 0 && l.y2 < 84);
  });
});
