// Public API of the analysis engine. No MCP dependency (CLAUDE.md: the MCP server is a thin
// adapter over this library, and a CLI or CI check can use it the same way).
export type {
  Dependency,
  DependencyGraph,
  Diagnostic,
  DiagnosticCode,
  EdgeKind,
  GraphStats,
  ReferenceStats,
  SourceLocation,
  TypeNode,
} from "./core/graph.ts";
export { MAX_LOCATIONS } from "./core/graph.ts";
export { findCycles, namespaceCycles, namespaceGraph, typeCycles } from "./core/cycles.ts";
export type { Cycle, NamespaceDependency, NamespaceGraph } from "./core/cycles.ts";
export { stronglyConnectedComponents } from "./core/scc.ts";
export { analyzeJavaSources } from "./lang/java/analyze.ts";
export type { SourceFile } from "./lang/java/analyze.ts";
export { JAVA_LANG_BASELINE } from "./lang/java/java-lang.ts";
export { analyzeJavaProject, collectJavaSources, DEFAULT_BUILD_OUTPUT_DIRS, DEFAULT_EXCLUDED_DIRS } from "./project.ts";
export type { CollectOptions } from "./project.ts";
export { canonicalParams, decodeCursor, encodeCursor, MAX_PARAMS_BYTES } from "./core/output/cursor.ts";
export type { CursorState } from "./core/output/cursor.ts";
export {
  budgetError,
  DEFAULT_BUDGET,
  LIMITS,
  MAX_BUDGET,
  MIN_BUDGET,
  renderDocument,
  renderError,
  renderItem,
} from "./core/output/render.ts";
export type {
  ErrorReport,
  OutputDocument,
  OutputGroup,
  OutputItem,
  OutputResult,
  OutputSection,
  OutputSummary,
} from "./core/output/render.ts";
export { renderDependencyGraph } from "./core/output/graph-view.ts";
export type { GraphOutputOptions, GraphQuery, GraphSection } from "./core/output/graph-view.ts";
