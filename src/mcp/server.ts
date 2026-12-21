// MCP adapter (ADR-0008): turns tool calls into engine queries and the output layer's
// { ok, text } into MCP results. Nothing outside src/mcp/ imports the SDK or zod.
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  analyzeProject,
  DEFAULT_BUDGET,
  type GraphOutputOptions,
  MAX_BUDGET,
  MIN_BUDGET,
  type OutputResult,
  type ProjectAnalysis,
  renderBlueprintProblems,
  renderDependencyGraph,
  renderError,
  renderMissingBlueprint,
  renderViolations,
  type ViolationOutputOptions,
} from "../index.ts";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { name: string; version: string };

export interface ServerOptions {
  /** The one directory every tool analyzes, fixed when the server starts. */
  root: string;
  /** Replaces the project analysis: blueprint.yml and the Java sources in its scope (tests). */
  analyze?: (root: string) => Promise<ProjectAnalysis>;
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
  "When blueprint.yml exists, only its project scope (sourceRoots, exclude) is analyzed.",
].join(" ");

const VIOLATION_DESCRIPTION = [
  "Checks the code against the architecture rules in blueprint.yml (layers, modules, forbidden",
  "dependencies, cycles) and reports violations grouped by rule, each with the rule's reason, what is",
  "allowed instead, and source locations. Errors come before warnings.",
  "The reply starts with a one-line summary, stays within a character budget, and ends with a cursor",
  "when there is more. Narrow with rules (rule ids), severity, and namespaces (package patterns like",
  "\"com.shop.order..\": violations whose code to fix is there); pass cursor to continue.",
  "Without blueprint.yml, or with mistakes in it, the reply says how to write or fix it.",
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
  budget: z
    .number()
    .int()
    .min(MIN_BUDGET)
    .max(MAX_BUDGET)
    .optional()
    .describe(`Reply size in characters, ${MIN_BUDGET}-${MAX_BUDGET}. Default ${DEFAULT_BUDGET}. When a reply is cut, narrow with rules, severity or namespaces rather than raising this.`),
  cursor: z.string().optional().describe("The cursor from the previous reply, to get the next page."),
});

const toResult = (output: OutputResult) => ({
  content: [{ type: "text" as const, text: output.text }],
  ...(output.ok ? {} : { isError: true }),
});

export function createServer(options: ServerOptions): McpServer {
  const analyze = options.analyze ?? analyzeProject;
  const log = options.log ?? ((message: string) => process.stderr.write(`${message}\n`));
  const server = new McpServer({ name: pkg.name, version: pkg.version });

  /** The project, or the error result to return when it cannot be analyzed. */
  const load = async (tool: string): Promise<ProjectAnalysis | ReturnType<typeof toResult>> => {
    try {
      return await analyze(options.root);
    } catch (error) {
      log(`${tool}: analysis failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      return toResult(
        renderError({
          kind: "analysis-failed",
          message: `the project could not be analyzed: ${error instanceof Error ? error.message : String(error)}`,
          next: "Check that the server's project directory exists and is readable, then call again.",
        }),
      );
    }
  };
  const failed = (loaded: ProjectAnalysis | ReturnType<typeof toResult>): loaded is ReturnType<typeof toResult> => "content" in loaded;

  server.registerTool(
    "get_dependency_graph",
    {
      title: "Dependency graph",
      description: GRAPH_DESCRIPTION,
      inputSchema: graphInput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const project = await load("get_dependency_graph");
      if (failed(project)) return project;
      const query: NonNullable<GraphOutputOptions["query"]> = {};
      if (args.namespaces !== undefined) query.namespaces = args.namespaces;
      if (args.section !== undefined) query.section = args.section;
      if (args.direction !== undefined) query.direction = args.direction;
      const request: GraphOutputOptions = { query };
      if (args.budget !== undefined) request.budget = args.budget;
      if (args.cursor !== undefined) request.cursor = args.cursor;
      // A broken blueprint.yml must not block the graph its author needs to fix it (ADR-0010).
      if (project.blueprint?.ok === false) {
        const n = project.blueprint.problems.length;
        request.note = `blueprint.yml has ${n} problem${n === 1 ? "" : "s"}, so its project scope is not applied.`;
      }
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
      const project = await load("detect_architecture_violation");
      if (failed(project)) return project;
      if (!project.blueprint) return toResult(renderMissingBlueprint(project.graph));
      if (!project.blueprint.ok) return toResult(renderBlueprintProblems(project.blueprint.problems));
      const query: NonNullable<ViolationOutputOptions["query"]> = {};
      if (args.rules !== undefined) query.rules = args.rules;
      if (args.severity !== undefined) query.severity = args.severity;
      if (args.namespaces !== undefined) query.namespaces = args.namespaces;
      const request: ViolationOutputOptions = { query };
      if (args.budget !== undefined) request.budget = args.budget;
      if (args.cursor !== undefined) request.cursor = args.cursor;
      return toResult(renderViolations(project.graph, project.blueprint.blueprint, request));
    },
  );

  return server;
}
