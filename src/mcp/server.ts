// MCP adapter (ADR-0008): turns tool calls into engine queries and the output layer's
// { ok, text } into MCP results. Nothing outside src/mcp/ imports the SDK or zod.
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  analyzeJavaProject,
  DEFAULT_BUDGET,
  type DependencyGraph,
  type GraphOutputOptions,
  MAX_BUDGET,
  MIN_BUDGET,
  type OutputResult,
  renderDependencyGraph,
  renderError,
} from "../index.ts";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { name: string; version: string };

export interface ServerOptions {
  /** The one directory every tool analyzes, fixed when the server starts. */
  root: string;
  /** Replaces the Java analysis (tests). */
  analyze?: (root: string) => Promise<DependencyGraph>;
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
].join(" ");

// Strict: an unknown key (a typo like `namespace`) is an error, not a silently wider result.
const graphInput = z.strictObject({
  namespaces: z.array(z.string()).optional().describe('Only these packages, e.g. ["com.shop.order"]. Omit for all.'),
  section: z.enum(["all", "cycles", "dependencies"]).optional().describe("cycles, dependencies, or all (default)."),
  budget: z
    .number()
    .int()
    .min(MIN_BUDGET)
    .max(MAX_BUDGET)
    .optional()
    .describe(`Reply size in characters, ${MIN_BUDGET}-${MAX_BUDGET}. Default ${DEFAULT_BUDGET}.`),
  cursor: z.string().optional().describe("The cursor from the previous reply, to get the next page."),
});

const toResult = (output: OutputResult) => ({
  content: [{ type: "text" as const, text: output.text }],
  ...(output.ok ? {} : { isError: true }),
});

export function createServer(options: ServerOptions): McpServer {
  const analyze = options.analyze ?? analyzeJavaProject;
  const log = options.log ?? ((message: string) => process.stderr.write(`${message}\n`));
  const server = new McpServer({ name: pkg.name, version: pkg.version });

  server.registerTool(
    "get_dependency_graph",
    {
      title: "Dependency graph",
      description: GRAPH_DESCRIPTION,
      inputSchema: graphInput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      let graph: DependencyGraph;
      try {
        graph = await analyze(options.root);
      } catch (error) {
        log(`get_dependency_graph: analysis failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
        return toResult(
          renderError({
            kind: "analysis-failed",
            message: `the project could not be analyzed: ${error instanceof Error ? error.message : String(error)}`,
            next: "Check that the server's project directory exists and is readable, then call again.",
          }),
        );
      }
      const query: NonNullable<GraphOutputOptions["query"]> = {};
      if (args.namespaces !== undefined) query.namespaces = args.namespaces;
      if (args.section !== undefined) query.section = args.section;
      const request: GraphOutputOptions = { query };
      if (args.budget !== undefined) request.budget = args.budget;
      if (args.cursor !== undefined) request.cursor = args.cursor;
      return toResult(renderDependencyGraph(graph, request));
    },
  );

  return server;
}
