// MCP adapter (ADR-0008): turns tool calls into engine queries and the output layer's
// { ok, text } into MCP results. Nothing outside src/mcp/ imports the SDK or zod.
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  type AnalysisCache,
  analyzeImpactProject,
  analyzeProject,
  type BaseComparison,
  baseParameterError,
  changedFilesError,
  compareWithBase,
  comparisonPicture,
  type CompareOutputOptions,
  cursorCommit,
  type GitError,
  MAX_BASE_LENGTH,
  computeChangeImpact,
  DEFAULT_BUDGET,
  type ImpactAnalysis,
  type ImpactOutputOptions,
  MAX_CHANGED_FILES,
  type GraphOutputOptions,
  MAX_BUDGET,
  MIN_BUDGET,
  type OutputResult,
  type ProjectAnalysis,
  renderBlueprintProblems,
  renderChangeImpact,
  renderComparison,
  renderGitError,
  renderDependencyGraph,
  renderError,
  renderMissingBlueprint,
  renderOutsideRoot,
  renderViolations,
  type ViolationOutputOptions,
} from "../index.ts";
import { COMPARE_APP_DATA, compareAppToolMeta, registerCompareApp } from "./compare-app.ts";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { name: string; version: string };

export interface ServerOptions {
  /** The one directory every tool analyzes, fixed when the server starts. */
  root: string;
  /**
   * The facts every call shares, saved after each analysis (ADR-0017 7a). The entry point opens it;
   * without one, every call parses every file and nothing is written.
   */
  cache?: AnalysisCache;
  /** Replaces the project analysis: blueprint.yml and the Java sources in its scope (tests). */
  analyze?: (root: string) => Promise<ProjectAnalysis>;
  /** Replaces the change impact analysis: the project with its test sources, and the changed files (tests). */
  analyzeImpact?: (root: string, files: readonly string[]) => Promise<ImpactAnalysis | { outside: string[] }>;
  /** Replaces the comparison with a git base point (tests). */
  compare?: (root: string, base: string, commit: string | undefined) => Promise<BaseComparison | { error: GitError }>;
  /** Where to report unexpected failures; stdout belongs to the protocol. */
  log?: (message: string) => void;
}

const GRAPH_DESCRIPTION = [
  "Dependencies between the Java packages and types of this project: cycles first, then each package with",
  "the packages it depends on, type by type with source locations.",
  "The reply starts with a one-line summary (and says if the analysis was incomplete), stays within a",
  "character budget, and ends with a cursor when there is more.",
  "Narrow with namespaces (exact package names; \"\" is the default package) and section;",
  "pass cursor to continue where the last reply stopped.",
  "direction=\"incoming\" lists instead who uses each package, most used first: with namespaces, who uses those packages.",
  "section=\"diagnostics\" lists what the analysis could not resolve, file by file.",
  "When blueprint.yml exists, only its project scope is analyzed (sourceRoots and exclude; by default every",
  "src/main/java, without src/test and buildSrc); without it, every .java file, test code included.",
].join(" ");

const VIOLATION_DESCRIPTION = [
  "Checks the code against the architecture rules in blueprint.yml (layers, modules, forbidden",
  "dependencies, cycles) and reports violations grouped by rule, each with the rule's reason, what is",
  "allowed instead, and source locations. Errors come before warnings.",
  "The reply starts with a one-line summary, stays within a character budget, and ends with a cursor",
  "when there is more. Narrow with rules (rule ids), severity, and namespaces (package patterns like",
  "\"com.shop.order..\": violations whose code to fix is there); pass cursor to continue.",
  "When blueprint-baseline.json exists, violations frozen in it are left out (the summary counts them;",
  "baseline=\"all\" lists them, marked) and baseline entries that match nothing are reported.",
  "Without blueprint.yml, or with mistakes in it, the reply says how to write or fix it.",
].join(" ");

const IMPACT_DESCRIPTION = [
  "What a change affects: give the changed files (e.g. from git diff --name-only) and get, for each changed",
  "type, the types that depend on it directly with source locations, then the test types to run, then the",
  "types reached further away with how far they are. Test sources (src/test/java) are always",
  "included here, also when blueprint.yml's scope leaves them out.",
  "Impact is per type, so every dependent is listed whatever part of the type changed.",
  "The reply starts with a one-line summary, stays within a character budget, and ends with a cursor when",
  "there is more; pass the cursor with the same files. Narrow with section and namespaces (exact package",
  "names of the affected types).",
].join(" ");

const COMPARE_DESCRIPTION = [
  "How the working tree changed the architecture since a git base (a branch, tag or commit): the base point",
  "is where the current branch left base (their merge base), uncommitted edits included. Lists new rule",
  "violations and violation entries gone (by the same keys as blueprint-baseline.json), package dependencies",
  "that appeared or disappeared with the type dependencies behind them, and types added or removed.",
  "Both points are judged by the current blueprint.yml and its scope. Runs read-only git commands locally;",
  "nothing is fetched or written. The reply starts with a one-line summary, stays within a character budget,",
  "and ends with a cursor when there is more; pass the cursor with the same base.",
  "Narrow with section and namespaces (exact package names: changes from or to them).",
].join(" ");

// Strict: an unknown key (a typo like `namespace`) is an error, not a silently wider result.
const graphInput = z.strictObject({
  namespaces: z.array(z.string()).optional().describe('Only these packages, e.g. ["com.shop.order"]. Omit for all.'),
  section: z
    .enum(["all", "cycles", "dependencies", "diagnostics"])
    .optional()
    .describe("cycles, dependencies, all (default: both), or diagnostics (references the analysis could not resolve)."),
  direction: z
    .enum(["outgoing", "incoming"])
    .optional()
    .describe("outgoing (default): what each package depends on. incoming: who depends on each package."),
  budget: z
    .number()
    .int()
    .min(MIN_BUDGET)
    .max(MAX_BUDGET)
    .optional()
    .describe(`Reply size in characters, ${MIN_BUDGET}-${MAX_BUDGET}. Default ${DEFAULT_BUDGET}. When a reply is cut, narrow with namespaces, section or direction rather than raising this.`),
  cursor: z.string().optional().describe("The cursor from the previous reply, to get the next page."),
});

const violationInput = z.strictObject({
  rules: z.array(z.string()).optional().describe('Only these rule ids, e.g. ["layer-direction"]; "unassigned-class" too. Omit for all.'),
  severity: z.enum(["error", "warning"]).optional().describe("Only errors or only warnings. Omit for both."),
  namespaces: z.array(z.string()).optional().describe('Package patterns, e.g. ["com.shop.order.."]: violations whose code to fix is there. Omit for all.'),
  baseline: z
    .enum(["new", "all"])
    .optional()
    .describe("With blueprint-baseline.json: new (default) shows only violations not frozen in it; all lists the frozen ones too, marked."),
  budget: z
    .number()
    .int()
    .min(MIN_BUDGET)
    .max(MAX_BUDGET)
    .optional()
    .describe(`Reply size in characters, ${MIN_BUDGET}-${MAX_BUDGET}. Default ${DEFAULT_BUDGET}. When a reply is cut, narrow with rules, severity or namespaces rather than raising this.`),
  cursor: z.string().optional().describe("The cursor from the previous reply, to get the next page."),
});

const impactInput = z.strictObject({
  files: z
    .array(z.string())
    .describe(`Changed file paths, relative to the project root or absolute inside it; 1-${MAX_CHANGED_FILES}. Deleted files may be listed too.`),
  section: z
    .enum(["all", "direct", "tests", "indirect"])
    .optional()
    .describe("direct (the dependents of each changed type), tests (the test types to run), indirect, or all (default)."),
  namespaces: z.array(z.string()).optional().describe('Only affected types in these packages, e.g. ["com.shop.order"]. Omit for all.'),
  budget: z
    .number()
    .int()
    .min(MIN_BUDGET)
    .max(MAX_BUDGET)
    .optional()
    .describe(`Reply size in characters, ${MIN_BUDGET}-${MAX_BUDGET}. Default ${DEFAULT_BUDGET}. When a reply is cut, narrow with section or namespaces rather than raising this.`),
  cursor: z.string().optional().describe("The cursor from the previous reply, to get the next page; pass the same files with it."),
});

const compareInput = z.strictObject({
  base: z.string().max(MAX_BASE_LENGTH).describe('The branch, tag or commit to compare with, e.g. "main". The base point is its merge base with HEAD.'),
  section: z
    .enum(["all", "violations", "dependencies", "types"])
    .optional()
    .describe("violations (new and gone), dependencies (between packages), types, or all (default)."),
  namespaces: z.array(z.string()).optional().describe('Only changes from or to these packages, e.g. ["com.shop.order"]. Omit for all.'),
  budget: z
    .number()
    .int()
    .min(MIN_BUDGET)
    .max(MAX_BUDGET)
    .optional()
    .describe(`Reply size in characters, ${MIN_BUDGET}-${MAX_BUDGET}. Default ${DEFAULT_BUDGET}. When a reply is cut, narrow with section or namespaces rather than raising this.`),
  cursor: z.string().optional().describe("The cursor from the previous reply, to get the next page; pass the same base with it."),
});

const toResult = (output: OutputResult) => ({
  content: [{ type: "text" as const, text: output.text }],
  ...(output.ok ? {} : { isError: true }),
});

export function createServer(options: ServerOptions): McpServer {
  const cache = options.cache;
  const store = cache ? { store: cache } : {};
  const analyze = options.analyze ?? ((root: string) => analyzeProject(root, store));
  const analyzeImpact = options.analyzeImpact ?? ((root: string, files: readonly string[]) => analyzeImpactProject(root, files, store));
  const compare =
    options.compare ?? ((root: string, base: string, commit: string | undefined) => compareWithBase(root, base, { ...store, ...(commit ? { commit } : {}) }));
  const log = options.log ?? ((message: string) => process.stderr.write(`${message}\n`));
  const server = new McpServer({ name: pkg.name, version: pkg.version });

  /** The analysis, or the error result to return when the project cannot be analyzed. */
  const load = async <T>(tool: string, run: () => Promise<T>): Promise<T | ReturnType<typeof toResult>> => {
    try {
      return await run();
    } catch (error) {
      log(`${tool}: analysis failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      return toResult(
        renderError({
          kind: "analysis-failed",
          message: `the project could not be analyzed: ${error instanceof Error ? error.message : String(error)}`,
          next: "Check that the server's project directory exists and is readable, then call again.",
        }),
      );
    } finally {
      cache?.save(); // never throws: a cache that cannot be written only costs the next call time
    }
  };
  const failed = <T extends object>(loaded: T | ReturnType<typeof toResult>): loaded is ReturnType<typeof toResult> => "content" in loaded;
  /** A broken blueprint.yml must not block the analysis its author needs to fix it (ADR-0010). */
  const brokenBlueprint = (project: ProjectAnalysis) => {
    if (project.blueprint?.ok !== false) return undefined;
    const n = project.blueprint.problems.length;
    return `blueprint.yml has ${n} problem${n === 1 ? "" : "s"}, so its project scope is not applied.`;
  };

  server.registerTool(
    "get_dependency_graph",
    {
      title: "Dependency graph",
      description: GRAPH_DESCRIPTION,
      inputSchema: graphInput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const project = await load("get_dependency_graph", () => analyze(options.root));
      if (failed(project)) return project;
      const query: NonNullable<GraphOutputOptions["query"]> = {};
      if (args.namespaces !== undefined) query.namespaces = args.namespaces;
      if (args.section !== undefined) query.section = args.section;
      if (args.direction !== undefined) query.direction = args.direction;
      const request: GraphOutputOptions = { query };
      if (args.budget !== undefined) request.budget = args.budget;
      if (args.cursor !== undefined) request.cursor = args.cursor;
      const note = brokenBlueprint(project);
      if (note) request.note = note;
      return toResult(renderDependencyGraph(project.graph, request));
    },
  );

  server.registerTool(
    "detect_architecture_violation",
    {
      title: "Architecture violations",
      description: VIOLATION_DESCRIPTION,
      inputSchema: violationInput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const project = await load("detect_architecture_violation", () => analyze(options.root));
      if (failed(project)) return project;
      if (!project.blueprint) return toResult(renderMissingBlueprint(project.graph));
      if (!project.blueprint.ok) return toResult(renderBlueprintProblems(project.blueprint.problems));
      const query: NonNullable<ViolationOutputOptions["query"]> = {};
      if (args.rules !== undefined) query.rules = args.rules;
      if (args.severity !== undefined) query.severity = args.severity;
      if (args.namespaces !== undefined) query.namespaces = args.namespaces;
      if (args.baseline !== undefined) query.baseline = args.baseline;
      const request: ViolationOutputOptions = { query };
      if (args.budget !== undefined) request.budget = args.budget;
      if (args.cursor !== undefined) request.cursor = args.cursor;
      if (project.baseline) request.baseline = project.baseline;
      return toResult(renderViolations(project.graph, project.blueprint.blueprint, request));
    },
  );

  server.registerTool(
    "analyze_change_impact",
    {
      title: "Change impact",
      description: IMPACT_DESCRIPTION,
      inputSchema: impactInput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const bad = changedFilesError(args.files);
      if (bad) return toResult(bad);
      const project = await load("analyze_change_impact", () => analyzeImpact(options.root, args.files));
      if (failed(project)) return project;
      if ("outside" in project) return toResult(renderOutsideRoot(project.outside, options.root));
      const query: NonNullable<ImpactOutputOptions["query"]> = {};
      if (args.namespaces !== undefined) query.namespaces = args.namespaces;
      if (args.section !== undefined) query.section = args.section;
      const request: ImpactOutputOptions = { query };
      if (args.budget !== undefined) request.budget = args.budget;
      if (args.cursor !== undefined) request.cursor = args.cursor;
      const note = brokenBlueprint(project);
      if (note) request.note = note;
      return toResult(renderChangeImpact(project.graph, computeChangeImpact(project.graph, project.changed), request));
    },
  );

  server.registerTool(
    "compare_architecture",
    {
      title: "Architecture changes since a git base",
      description: COMPARE_DESCRIPTION,
      inputSchema: compareInput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      _meta: compareAppToolMeta,
    },
    async (args) => {
      const bad = baseParameterError(args.base);
      if (bad) return toResult(bad);
      // A cursor pins the commit its first page compared with, wherever the base points now (ADR-0018).
      const pinned = args.cursor !== undefined ? cursorCommit(args.cursor) : undefined;
      const compared = await load("compare_architecture", () => compare(options.root, args.base, pinned));
      if (failed(compared)) return compared;
      if ("error" in compared) return toResult(renderGitError(compared.error, args.base));
      const request: CompareOutputOptions = { query: {} };
      if (args.namespaces !== undefined) request.query!.namespaces = args.namespaces;
      if (args.section !== undefined) request.query!.section = args.section;
      if (args.budget !== undefined) request.budget = args.budget;
      if (args.cursor !== undefined) request.cursor = args.cursor;
      const { baseGraph, currentGraph, comparison, ...subject } = compared;
      const output = renderComparison(subject, baseGraph, currentGraph, comparison, request);
      if (!output.ok) return toResult(output);
      // For the page only (ADR-0023); a next page of the text gets no second picture.
      const data = args.cursor !== undefined ? { continued: true } : comparisonPicture(subject, baseGraph, currentGraph, comparison, args.namespaces);
      return { ...toResult(output), _meta: { [COMPARE_APP_DATA]: data } };
    },
  );
  registerCompareApp(server);

  return server;
}
