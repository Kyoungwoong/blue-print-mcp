// Language-neutral dependency graph model (ADR-0006).
// Language adapters build a DependencyGraph with GraphBuilder; nothing here knows about Java.

export type EdgeKind = "import" | "inherits" | "annotation" | "uses";
const EDGE_KIND_ORDER: readonly EdgeKind[] = ["import", "inherits", "annotation", "uses"];

/** Locations kept per edge; `count` still counts every reference. */
export const MAX_LOCATIONS = 3;

export interface SourceLocation {
  file: string;
  line: number;
}

export interface TypeNode {
  /** Globally unique name chosen by the language adapter (Java: fully qualified class name). */
  id: string;
  name: string;
  /** Grouping unit (Java: package). "" for the unnamed namespace. */
  namespace: string;
  origin: "source" | "external";
  kind?: string;
  file?: string;
  line?: number;
  /**
   * Types that mark the declaration itself (ADR-0009; Java: annotations directly on the top-level
   * type declaration): node ids when resolved, else the name as written. Sorted, unique; absent
   * when there are none.
   */
  markers?: string[];
}

export interface Dependency {
  from: string;
  to: string;
  kinds: EdgeKind[];
  count: number;
  locations: SourceLocation[];
}

export type DiagnosticCode =
  | "syntax-error"
  | "unresolved"
  | "ambiguous"
  | "external-candidate"
  | "duplicate-type";

export interface Diagnostic {
  code: DiagnosticCode;
  file: string;
  line: number;
  message: string;
  /** The name the diagnostic is about, as written in the source. */
  name?: string;
  candidates?: string[];
  /** How many times the same (code, file, name) occurred; line is the first one. */
  count: number;
}

export interface ReferenceStats {
  /** References that had to resolve (weak, expression-based guesses are not counted). */
  total: number;
  resolvedSource: number;
  resolvedExternal: number;
  unresolved: number;
  ambiguous: number;
  externalCandidate: number;
}

export interface GraphStats {
  files: number;
  filesWithSyntaxErrors: number;
  sourceTypes: number;
  externalTypes: number;
  edges: number;
  references: ReferenceStats;
}

export interface DependencyGraph {
  nodes: TypeNode[];
  edges: Dependency[];
  diagnostics: Diagnostic[];
  stats: GraphStats;
}

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export class GraphBuilder {
  readonly #nodes = new Map<string, TypeNode>();
  readonly #edges = new Map<string, Dependency>();

  hasNode(id: string): boolean {
    return this.#nodes.has(id);
  }

  getNode(id: string): TypeNode | undefined {
    return this.#nodes.get(id);
  }

  /** Returns false (and keeps the existing node) if the id is taken. */
  addNode(node: TypeNode): boolean {
    if (this.#nodes.has(node.id)) return false;
    this.#nodes.set(node.id, node);
    return true;
  }

  /** Records that `marker` marks the declaration of node `id` (ADR-0009). */
  addMarker(id: string, marker: string): void {
    const node = this.#nodes.get(id);
    if (!node) return;
    if (!node.markers) node.markers = [];
    if (!node.markers.includes(marker)) node.markers.push(marker);
  }

  /** Self dependencies are dropped: they carry no architectural information. */
  addEdge(from: string, to: string, kind: EdgeKind, location: SourceLocation): void {
    if (from === to) return;
    const key = `${from}\u0000${to}`;
    let edge = this.#edges.get(key);
    if (!edge) {
      edge = { from, to, kinds: [], count: 0, locations: [] };
      this.#edges.set(key, edge);
    }
    if (!edge.kinds.includes(kind)) edge.kinds.push(kind);
    edge.count++;
    if (edge.locations.length < MAX_LOCATIONS) edge.locations.push(location);
  }

  /** Sorted, JSON-serializable result (ADR-0006: deterministic output). */
  build(diagnostics: Diagnostic[], files: number, filesWithSyntaxErrors: number, references: ReferenceStats): DependencyGraph {
    const nodes = [...this.#nodes.values()]
      .map((n) => (n.markers ? { ...n, markers: [...n.markers].sort(byString) } : n))
      .sort((a, b) => byString(a.id, b.id));
    const edges = [...this.#edges.values()]
      .map((e) => ({ ...e, kinds: [...e.kinds].sort((a, b) => EDGE_KIND_ORDER.indexOf(a) - EDGE_KIND_ORDER.indexOf(b)) }))
      .sort((a, b) => byString(a.from, b.from) || byString(a.to, b.to));
    const sortedDiagnostics = [...diagnostics].sort(
      (a, b) => byString(a.file, b.file) || a.line - b.line || byString(a.code, b.code) || byString(a.name ?? "", b.name ?? ""),
    );
    const sourceTypes = nodes.filter((n) => n.origin === "source").length;
    return {
      nodes,
      edges,
      diagnostics: sortedDiagnostics,
      stats: {
        files,
        filesWithSyntaxErrors,
        sourceTypes,
        externalTypes: nodes.length - sourceTypes,
        edges: edges.length,
        references,
      },
    };
  }
}
