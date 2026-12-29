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
export type { JavaAnalysisOptions, SourceFile } from "./lang/java/analyze.ts";
export { contentHash, factsFingerprint, MemoryFactsStore } from "./lang/java/facts-store.ts";
export type { FactsStore } from "./lang/java/facts-store.ts";
export { CACHE_DIR, CACHE_ENV, CACHE_FILE, ProjectAnalysisCache, diskCacheDisabled, openAnalysisCache } from "./cache.ts";
export type { AnalysisCache, CacheOptions } from "./cache.ts";
export { JAVA_LANG_BASELINE } from "./lang/java/java-lang.ts";
export {
  analyzeImpactProject,
  analyzeJavaProject,
  analyzeProject,
  BLUEPRINT_FILE,
  collectJavaSources,
  DEFAULT_BUILD_OUTPUT_DIRS,
  DEFAULT_EXCLUDED_DIRS,
  listJavaFiles,
  loadProjectFiles,
  pathsInsideRoot,
  selectJavaPaths,
} from "./project.ts";
export type { AnalysisOptions, CollectOptions, ImpactAnalysis, ProjectAnalysis, ProjectFiles, TreeEntry } from "./project.ts";
export { computeChangeImpact, UNMAPPED_ORDER } from "./core/impact.ts";
export type { ChangedFile, ChangeImpact, DirectDependents, ImpactedType, UnmappedReason } from "./core/impact.ts";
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
export { EXAMPLE_BLUEPRINT, renderBlueprintProblems, renderMissingBlueprint, renderViolations } from "./core/output/violation-view.ts";
export type { BaselineMarks, BaselineMode, BaselineState, SeverityFilter, ViolationOutputOptions, ViolationQuery } from "./core/output/violation-view.ts";
export { baselineState } from "./core/output/violation-view.ts";
export { applyBaseline, BASELINE_FILE, BASELINE_VERSION, compareEntries, describeEntry, entriesOf, entryKey, parseBaseline, serializeBaseline } from "./core/rules/baseline.ts";
export type { BaselineApplication, BaselineEntry, BaselineResult } from "./core/rules/baseline.ts";
export { filterScope, isTestSource, scopeFiles } from "./core/rules/scope.ts";
export { DEFAULT_EXCLUDE, DEFAULT_SOURCE_ROOTS, parseBlueprint, UNASSIGNED_RULE } from "./core/rules/config.ts";
export type {
  Blueprint,
  BlueprintResult,
  ConfigProblem,
  CycleLevel,
  Endpoint,
  ForbiddenRule,
  IgnoreEntry,
  LayersRule,
  ModulesRule,
  NamedSelector,
  NoCyclesRule,
  Rule,
  Selector,
  Severity,
} from "./core/rules/config.ts";
export { checkRules } from "./core/rules/engine.ts";
export type {
  Axis,
  AxisCoverage,
  CheckOptions,
  CycleEdge,
  CycleViolation,
  DependencyViolation,
  ReportedSeverity,
  RuleCheck,
  RuleReport,
  RuleSummary,
  UnassignedViolation,
  UnmatchedSelector,
  Violation,
} from "./core/rules/engine.ts";
export { nameMatcher, namespaceMatcher, namespacePatternError, pathMatcher, pathPatternError } from "./core/rules/pattern.ts";
export type { GraphOutputOptions, GraphQuery, GraphSection } from "./core/output/graph-view.ts";
export { changedFilesError, MAX_CHANGED_FILES, renderChangeImpact, renderOutsideRoot } from "./core/output/impact-view.ts";
export type { ImpactOutputOptions, ImpactQuery, ImpactSection } from "./core/output/impact-view.ts";
export { HOOK_BUDGET, renderHookReport, violationsOfChangedTypes } from "./core/output/hook-view.ts";
export type { HookReportInput, HookRules } from "./core/output/hook-view.ts";
export { ruleGroups } from "./core/output/violation-view.ts";
export { reportChanges } from "./change-report.ts";
export { compareArchitecture } from "./core/compare.ts";
export type { ArchitectureComparison, NamespaceChange, NamespaceShift, ViolationComparison } from "./core/compare.ts";
export { baseParameterError, cursorCommit, MAX_BASE_LENGTH, renderComparison, renderGitError } from "./core/output/compare-view.ts";
export { comparisonPicture, PICTURE_LIMITS } from "./core/output/compare-picture.ts";
export type { ComparisonPicture, PairState, PicturePair, PictureViolation } from "./core/output/compare-picture.ts";
export type { CompareOutputOptions, CompareQuery, CompareSection, CompareSubject } from "./core/output/compare-view.ts";
export { baseError, GitFailure, isCommitId, listTree, readBlobs, resolveBase } from "./git.ts";
export type { GitError, GitErrorKind, ResolvedBase, TreeFile } from "./git.ts";
export { compareWithBase } from "./compare.ts";
export type { BaseComparison, BlueprintChange, CompareOptions } from "./compare.ts";
