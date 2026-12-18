// Cycle detection and the namespace (package) view over a DependencyGraph (ADR-0006).
import type { DependencyGraph } from "./graph.ts";
import { shortestCycle, stronglyConnectedComponents } from "./scc.ts";

export interface Cycle {
  /** Every member of the strongly connected component, sorted. */
  members: string[];
  /** One concrete cycle through the first member, for explanation: [a, b, c, a]. */
  example: string[];
}

export interface NamespaceDependency {
  from: string;
  to: string;
  /** Type-level edges that make up this namespace edge. */
  typeEdges: number;
  /** Total references behind those type edges. */
  count: number;
}

export interface NamespaceGraph {
  namespaces: { id: string; types: number }[];
  edges: NamespaceDependency[];
}

interface Edge {
  from: string;
  to: string;
}

/** Strongly connected components of size >= 2, largest first, then by first member. */
export function findCycles(nodes: readonly string[], edges: readonly Edge[]): Cycle[] {
  const out = new Map<string, string[]>();
  for (const id of nodes) out.set(id, []);
  for (const { from, to } of edges) if (from !== to) out.get(from)?.push(to);
  const successors = (id: string) => out.get(id) ?? [];

  return stronglyConnectedComponents(nodes, successors)
    .filter((c) => c.length > 1)
    .map((members) => ({ members, example: shortestCycle(members[0]!, new Set(members), successors) ?? members }))
    .sort((a, b) => b.members.length - a.members.length || (a.members[0]! < b.members[0]! ? -1 : 1));
}

/** Cycles between source types. External types have no outgoing edges, so they never take part. */
export function typeCycles(graph: DependencyGraph): Cycle[] {
  const sources = graph.nodes.filter((n) => n.origin === "source").map((n) => n.id);
  return findCycles(sources, graph.edges);
}

/** Collapse source types into their namespaces. Edges to external types are left out. */
export function namespaceGraph(graph: DependencyGraph): NamespaceGraph {
  const namespaceOf = new Map<string, string>();
  const types = new Map<string, number>();
  for (const n of graph.nodes) {
    if (n.origin !== "source") continue;
    namespaceOf.set(n.id, n.namespace);
    types.set(n.namespace, (types.get(n.namespace) ?? 0) + 1);
  }
  const edges = new Map<string, NamespaceDependency>();
  for (const e of graph.edges) {
    const from = namespaceOf.get(e.from);
    const to = namespaceOf.get(e.to);
    if (from === undefined || to === undefined || from === to) continue;
    const key = `${from}\u0000${to}`;
    const edge = edges.get(key) ?? { from, to, typeEdges: 0, count: 0 };
    edge.typeEdges++;
    edge.count += e.count;
    edges.set(key, edge);
  }
  return {
    namespaces: [...types].map(([id, n]) => ({ id, types: n })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    edges: [...edges.values()].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : 1)),
  };
}

export function namespaceCycles(graph: DependencyGraph): Cycle[] {
  const view = namespaceGraph(graph);
  return findCycles(
    view.namespaces.map((n) => n.id),
    view.edges,
  );
}
