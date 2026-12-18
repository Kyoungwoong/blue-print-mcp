import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findCycles } from "../src/core/cycles.ts";
import { GraphBuilder, MAX_LOCATIONS } from "../src/core/graph.ts";
import { shortestCycle, stronglyConnectedComponents } from "../src/core/scc.ts";

const graph = (edges: string) => {
  const pairs = edges.split(/\s+/).filter(Boolean).map((e) => e.split(">") as [string, string]);
  const nodes = [...new Set(pairs.flat())].sort();
  const out = new Map(nodes.map((n) => [n, pairs.filter(([f]) => f === n).map(([, t]) => t)]));
  return { nodes, edges: pairs.map(([from, to]) => ({ from, to })), succ: (id: string) => out.get(id) ?? [] };
};

describe("Tarjan SCC", () => {
  test("acyclic graph: every node is its own component", () => {
    const g = graph("a>b b>c a>c");
    assert.deepEqual(stronglyConnectedComponents(g.nodes, g.succ).map((c) => c.length), [1, 1, 1]);
    assert.deepEqual(findCycles(g.nodes, g.edges), []);
  });
  test("finds separate cycles and ignores the edges between them", () => {
    const g = graph("a>b b>a b>c c>d d>e e>c x>x");
    assert.deepEqual(
      findCycles(g.nodes, g.edges).map((c) => c.members),
      [["c", "d", "e"], ["a", "b"]],
    );
  });
  test("a self loop is not a cycle", () => {
    const g = graph("x>x");
    assert.deepEqual(findCycles(g.nodes, g.edges), []);
  });
  test("successors outside the node list are ignored", () => {
    assert.deepEqual(stronglyConnectedComponents(["a"], () => ["ghost"]), [["a"]]);
  });
  test("a 100k-node chain closing into one cycle does not overflow the stack", () => {
    const n = 100_000;
    const nodes = Array.from({ length: n }, (_, i) => `n${i}`);
    const components = stronglyConnectedComponents(nodes, (id) => [`n${(Number(id.slice(1)) + 1) % n}`]);
    assert.equal(components.length, 1);
    assert.equal(components[0]!.length, n);
  });
  test("the example is a shortest closed path through the first member", () => {
    const g = graph("a>b b>c c>d d>a b>a");
    const [cycle] = findCycles(g.nodes, g.edges);
    assert.deepEqual(cycle!.example, ["a", "b", "a"]);
    assert.deepEqual(shortestCycle("c", new Set(["a", "b", "c", "d"]), g.succ), ["c", "d", "a", "b", "c"]);
  });
});

describe("GraphBuilder", () => {
  test("aggregates references into one edge with kinds, count and capped locations", () => {
    const b = new GraphBuilder();
    b.addNode({ id: "B", name: "B", namespace: "", origin: "source" });
    b.addNode({ id: "A", name: "A", namespace: "", origin: "source" });
    for (let line = 1; line <= 5; line++) b.addEdge("A", "B", line === 1 ? "uses" : "import", { file: "A.java", line });
    b.addEdge("A", "A", "uses", { file: "A.java", line: 9 });
    const g = b.build([], 1, 0, { total: 0, resolvedSource: 0, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
    assert.deepEqual(g.nodes.map((n) => n.id), ["A", "B"]);
    assert.equal(g.edges.length, 1, "self edge dropped");
    assert.deepEqual(g.edges[0]!.kinds, ["import", "uses"]);
    assert.equal(g.edges[0]!.count, 5);
    assert.equal(g.edges[0]!.locations.length, MAX_LOCATIONS);
    assert.equal(g.edges[0]!.locations[0]!.line, 1);
  });
  test("keeps the first node for a duplicate id", () => {
    const b = new GraphBuilder();
    assert.equal(b.addNode({ id: "A", name: "A", namespace: "", origin: "source", file: "one" }), true);
    assert.equal(b.addNode({ id: "A", name: "A", namespace: "", origin: "source", file: "two" }), false);
    assert.equal(b.getNode("A")?.file, "one");
  });
});
