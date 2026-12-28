import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { GraphBuilder } from "../src/core/graph.ts";
import { renderDependencyGraph } from "../src/core/output/graph-view.ts";
import type { DependencyGraph } from "../src/index.ts";
import { transportErrorLine } from "../src/mcp/log.ts";
import { createServer, type ServerOptions } from "../src/mcp/server.ts";
import { renderMissingBlueprint, renderViolations } from "../src/core/output/violation-view.ts";
import { analyzeImpactProject, analyzeJavaProject, analyzeProject } from "../src/project.ts";
import { parseBaseline, serializeBaseline } from "../src/core/rules/baseline.ts";
import { checkRules } from "../src/core/rules/engine.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const fixture = (name: string) => join(repo, "fixtures", name);
const cursorOf = (text: string) => /cursor="([^"]+)"/.exec(text)?.[1];
const textOf = (result: { content: unknown }) => {
  const content = result.content as { type: string; text: string }[];
  assert.equal(content.length, 1);
  assert.equal(content[0]?.type, "text");
  return content[0].text;
};

async function connect(options: Partial<ServerOptions> & { root?: string } = {}) {
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  const server = createServer({ root: options.root ?? fixture("cycles"), ...options });
  const client = new Client({ name: "test", version: "0.0.0" });
  await server.connect(serverEnd);
  await client.connect(clientEnd);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

/** 40 packages in a chain, each with long type names, so a 5,000 budget needs several pages. */
function bigGraph(): DependencyGraph {
  const b = new GraphBuilder();
  const long = "X".repeat(60);
  for (let p = 0; p < 40; p++) {
    for (let t = 0; t < 4; t++) b.addNode({ id: `p${p}.${long}${t}`, name: `${long}${t}`, namespace: `p${p}`, origin: "source" });
  }
  for (let p = 0; p < 39; p++) {
    for (let t = 0; t < 4; t++) b.addEdge(`p${p}.${long}${t}`, `p${p + 1}.${long}${t}`, "uses", { file: `p${p}/A.java`, line: t + 1 });
  }
  return b.build([], 160, 0, { total: 156, resolvedSource: 156, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
}

describe("MCP adapter", () => {
  test("lists get_dependency_graph as a read-only tool with the ADR-0008 parameters", async () => {
    const { client, close } = await connect();
    const { tools } = await client.listTools();
    await close();
    assert.deepEqual(tools.map((t) => t.name), ["get_dependency_graph", "detect_architecture_violation", "analyze_change_impact", "compare_architecture"]);
    const tool = tools[0]!;
    assert.deepEqual(tool.annotations, { readOnlyHint: true, idempotentHint: true, openWorldHint: false });
    const schema = tool.inputSchema as { properties: Record<string, { type?: string; enum?: string[]; minimum?: number; maximum?: number; description?: string }>; required?: string[] };
    assert.deepEqual(Object.keys(schema.properties).sort(), ["budget", "cursor", "direction", "namespaces", "section"]);
    assert.deepEqual(schema.required ?? [], []);
    assert.equal((schema as { additionalProperties?: unknown }).additionalProperties, false);
    assert.deepEqual(schema.properties.section?.enum, ["all", "cycles", "dependencies", "diagnostics"]);
    assert.deepEqual(schema.properties.direction?.enum, ["outgoing", "incoming"]);
    assert.equal(schema.properties.budget?.minimum, 5000);
    assert.equal(schema.properties.budget?.maximum, 18000);
    // ADR-0011: a cut reply should be narrowed, and the budget says with what.
    assert.match(schema.properties.budget?.description ?? "", /narrow with namespaces, section or direction/);
    assert.equal(schema.properties.namespaces?.type, "array");
    assert.match(tool.description ?? "", /cursor/);
  });

  test("a call returns the output layer's text unchanged, analyzing the server's root", async () => {
    const roots: string[] = [];
    const { client, close } = await connect({ analyze: (root) => { roots.push(root); return analyzeProject(root); } });
    const result = await client.callTool({ name: "get_dependency_graph", arguments: { section: "cycles" } });
    await close();
    assert.deepEqual(roots, [fixture("cycles")]);
    assert.equal(result.isError ?? false, false);
    const expected = renderDependencyGraph(await analyzeJavaProject(fixture("cycles")), { query: { section: "cycles" } }).text;
    assert.equal(textOf(result), expected);
    assert.match(textOf(result), /^Dependency graph: /);
  });

  test("every parameter reaches the output layer, and a cursor continues across calls", async () => {
    const graph = bigGraph();
    const { client, close } = await connect({ analyze: async () => ({ graph }) });
    const first = await client.callTool({ name: "get_dependency_graph", arguments: { namespaces: ["p1", "p2"], section: "dependencies", budget: 5000 } });
    const direct = renderDependencyGraph(graph, { query: { namespaces: ["p1", "p2"], section: "dependencies" }, budget: 5000 });
    assert.equal(textOf(first), direct.text);
    const incoming = await client.callTool({ name: "get_dependency_graph", arguments: { namespaces: ["p2"], direction: "incoming" } });
    const incomingDirect = renderDependencyGraph(graph, { query: { namespaces: ["p2"], direction: "incoming" } }).text;
    assert.equal(textOf(incoming), incomingDirect);
    assert.match(incomingDirect, /direction="incoming"/);
    const listed = await client.callTool({ name: "get_dependency_graph", arguments: { section: "diagnostics" } });
    assert.equal(textOf(listed), renderDependencyGraph(graph, { query: { section: "diagnostics" } }).text);
    assert.match(textOf(listed), /Scope: section="diagnostics"/);
    const all = await client.callTool({ name: "get_dependency_graph", arguments: { budget: 5000 } });
    assert.equal(textOf(all), renderDependencyGraph(graph, { budget: 5000 }).text);
    assert.notEqual(textOf(all), renderDependencyGraph(graph).text, "the budget changes this page");
    const cursor = cursorOf(textOf(all));
    assert.ok(cursor, "a 5,000 budget pages this graph");
    const second = await client.callTool({ name: "get_dependency_graph", arguments: { cursor } });
    await close();
    // The cursor carries the narrowing, not the budget (ADR-0007), so this page uses the default.
    assert.equal(textOf(second), renderDependencyGraph(graph, { cursor }).text);
    assert.match(textOf(second), /\(continued\)|Showing items/);
  });

  test("an output-layer error is an isError result with the error text", async () => {
    const { client, close } = await connect();
    const result = await client.callTool({ name: "get_dependency_graph", arguments: { namespaces: ["com.shop.nope"] } });
    await close();
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Error \(invalid-parameter\): namespaces has names that are not source namespaces: "com\.shop\.nope"\./);
  });

  test("arguments of the wrong shape are rejected before any analysis", async () => {
    let analyses = 0;
    const { client, close } = await connect({ analyze: async () => { analyses++; return { graph: bigGraph() }; } });
    for (const args of [{ budget: 100 }, { budget: 18001 }, { budget: 5000.5 }, { section: "bogus" }, { direction: "in" }, { namespaces: "p1" }]) {
      const result = await client.callTool({ name: "get_dependency_graph", arguments: args });
      assert.equal(result.isError, true, JSON.stringify(args));
    }
    await close();
    assert.equal(analyses, 0);
  });

  test("an unknown argument name is rejected, so a typo cannot silently widen the result", async () => {
    let analyses = 0;
    const { client, close } = await connect({ analyze: async () => { analyses++; return { graph: bigGraph() }; } });
    const result = await client.callTool({ name: "get_dependency_graph", arguments: { namespace: ["p1"] } });
    await close();
    assert.equal(result.isError, true);
    assert.match(textOf(result), /namespace/);
    assert.equal(analyses, 0);
  });

  test("a failed analysis is an error the model can act on; the stack goes to the log only", async () => {
    const logs: string[] = [];
    const { client, close } = await connect({
      analyze: async () => { throw new Error("EACCES: permission denied, scandir 'x'"); },
      log: (message) => logs.push(message),
    });
    const result = await client.callTool({ name: "get_dependency_graph", arguments: {} });
    await close();
    assert.equal(result.isError, true);
    assert.equal(
      textOf(result),
      [
        "Error (analysis-failed): the project could not be analyzed: EACCES: permission denied, scandir 'x'",
        "Next: Check that the server's project directory exists and is readable, then call again.",
      ].join("\n"),
    );
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /^get_dependency_graph: analysis failed: Error: EACCES[^]*\n\s+at /);
  });
});

describe("detect_architecture_violation (ADR-0010)", () => {
  test("is listed read-only with its parameters, and rejects unknown ones", async () => {
    const { client, close } = await connect({ root: fixture("rules") });
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "detect_architecture_violation")!;
    assert.deepEqual(tool.annotations, { readOnlyHint: true, idempotentHint: true, openWorldHint: false });
    const schema = tool.inputSchema as { properties: Record<string, { enum?: string[]; description?: string }>; additionalProperties?: unknown };
    assert.match(schema.properties.budget?.description ?? "", /narrow with rules, severity or namespaces/);
    assert.deepEqual(Object.keys(schema.properties).sort(), ["baseline", "budget", "cursor", "namespaces", "rules", "severity"]);
    assert.deepEqual(schema.properties.severity?.enum, ["error", "warning"]);
    assert.deepEqual(schema.properties.baseline?.enum, ["new", "all"]);
    assert.equal(schema.additionalProperties, false);
    const typo = await client.callTool({ name: "detect_architecture_violation", arguments: { rule: ["layer-direction"] } });
    await close();
    assert.equal(typo.isError, true);
  });

  test("returns the violation view's text unchanged, every parameter passed through", async () => {
    const project = await analyzeProject(fixture("rules"));
    assert.ok(project.blueprint?.ok);
    const { client, close } = await connect({ root: fixture("rules") });
    const all = await client.callTool({ name: "detect_architecture_violation", arguments: {} });
    const narrowed = await client.callTool({
      name: "detect_architecture_violation",
      arguments: { rules: ["module-boundary"], severity: "error", namespaces: ["com.shop.order.."], budget: 5000 },
    });
    await close();
    assert.equal(all.isError ?? false, false);
    assert.equal(textOf(all), renderViolations(project.graph, project.blueprint.blueprint).text);
    assert.match(textOf(all), /^Architecture check: 6 violations /);
    const direct = renderViolations(project.graph, project.blueprint.blueprint, {
      query: { rules: ["module-boundary"], severity: "error", namespaces: ["com.shop.order.."] },
      budget: 5000,
    });
    assert.equal(textOf(narrowed), direct.text);
    assert.match(textOf(narrowed), /Scope: rules=\["module-boundary"\] severity="error" namespaces=\["com\.shop\.order\.\."\]\./);
  });

  test("passes the project's baseline and the baseline parameter through (ADR-0016)", async () => {
    const project = await analyzeProject(fixture("hook"));
    assert.ok(project.blueprint?.ok);
    const check = checkRules(project.graph, project.blueprint.blueprint);
    assert.ok(check.ok);
    const baseline = parseBaseline(serializeBaseline(check.report.violations));
    const { client, close } = await connect({ analyze: async () => ({ ...project, baseline }) });
    const fresh = await client.callTool({ name: "detect_architecture_violation", arguments: {} });
    const all = await client.callTool({ name: "detect_architecture_violation", arguments: { baseline: "all" } });
    await close();
    assert.equal(textOf(fresh), renderViolations(project.graph, project.blueprint.blueprint, { baseline }).text);
    assert.match(textOf(fresh), /^Architecture check: 0 new violations /);
    assert.equal(textOf(all), renderViolations(project.graph, project.blueprint.blueprint, { query: { baseline: "all" }, baseline }).text);
    assert.match(textOf(all), /\(frozen\)/);
  });

  test("without blueprint.yml: an error that says how to write one", async () => {
    const { client, close } = await connect({ root: fixture("cycles") });
    const result = await client.callTool({ name: "detect_architecture_violation", arguments: {} });
    await close();
    assert.equal(result.isError, true);
    assert.equal(textOf(result), renderMissingBlueprint(await analyzeJavaProject(fixture("cycles"))).text);
  });

  test("a broken blueprint.yml: the rule tool lists the problems, the graph tool still answers and says so", async () => {
    const graph = bigGraph();
    const blueprint = { ok: false as const, problems: [{ line: 3, path: "layers.web", message: "must be a mapping (key: value)." }] };
    const { client, close } = await connect({ analyze: async () => ({ graph, blueprint }) });
    const rules = await client.callTool({ name: "detect_architecture_violation", arguments: {} });
    const deps = await client.callTool({ name: "get_dependency_graph", arguments: {} });
    await close();
    assert.equal(rules.isError, true);
    assert.equal(
      textOf(rules),
      [
        "Error (invalid-blueprint): blueprint.yml has 1 problem, so no rule was checked.",
        "Next: Fix the problems below in blueprint.yml (line and key path given), then call again.",
        "",
        "blueprint.yml:3 layers.web: must be a mapping (key: value).",
      ].join("\n"),
    );
    assert.equal(deps.isError ?? false, false);
    assert.equal(textOf(deps), renderDependencyGraph(graph, { note: "blueprint.yml has 1 problem, so its project scope is not applied." }).text);
    assert.match(textOf(deps).split("\n")[0]!, /blueprint\.yml has 1 problem, so its project scope is not applied\./);
  });

  test("without blueprint.yml, the graph tool covers test code too and says so", async () => {
    const { client, close } = await connect({ root: fixture("impact") });
    const deps = await client.callTool({ name: "get_dependency_graph", arguments: {} });
    await close();
    assert.match(textOf(deps), /^Dependency graph: 4 files, 4 source types \(1 in test code\) in 2 packages, /);
  });

  test("with a valid blueprint.yml, the graph tool sees only its scope", async () => {
    const { client, close } = await connect({ root: fixture("scope") });
    const deps = await client.callTool({ name: "get_dependency_graph", arguments: {} });
    await close();
    assert.match(textOf(deps), /^Dependency graph: 2 files, 2 source types in 2 packages/);
  });
});

describe("analyze_change_impact (ADR-0013)", () => {
  const ORDER = "src/main/java/com/shop/order/Order.java";

  test("is listed read-only with files required and the narrowing parameters", async () => {
    const { client, close } = await connect({ root: fixture("impact") });
    const { tools } = await client.listTools();
    await close();
    const tool = tools.find((t) => t.name === "analyze_change_impact")!;
    assert.deepEqual(tool.annotations, { readOnlyHint: true, idempotentHint: true, openWorldHint: false });
    const schema = tool.inputSchema as { properties: Record<string, { enum?: string[]; description?: string }>; required?: string[]; additionalProperties?: unknown };
    assert.deepEqual(Object.keys(schema.properties).sort(), ["budget", "cursor", "files", "namespaces", "section"]);
    assert.deepEqual(schema.required, ["files"]);
    assert.deepEqual(schema.properties.section?.enum, ["all", "direct", "tests", "indirect"]);
    assert.equal(schema.additionalProperties, false);
    assert.match(schema.properties.cursor?.description ?? "", /same files/);
  });

  test("the impact of a changed file in the server's root, tests included", async () => {
    const { client, close } = await connect({ root: fixture("impact") });
    const result = await client.callTool({ name: "analyze_change_impact", arguments: { files: [ORDER] } });
    await close();
    assert.equal(result.isError ?? false, false);
    assert.equal(
      textOf(result),
      [
        "Change impact: 1 changed file (1 type); 2 non-test types depend on them (1 direct, 1 indirect) in 2 packages; 1 test type to run.",
        "",
        "## com.shop.order.Order: 1 direct dependent",
        "### <- com.shop.order (1 type)",
        "- OrderService -> Order [uses] x2 (src/main/java/com/shop/order/OrderService.java:4, :5)",
        "",
        "## Tests to run: 1 test type in 1 package",
        "### com.shop.order (1 test type)",
        "- OrderServiceTest (distance 2 via com.shop.order.OrderService)",
        "",
        "## Indirect: 1 type in 1 package, distance 2",
        "### com.shop.web (1 type)",
        "- OrderController (distance 2 via com.shop.order.OrderService)",
        "",
        'Impact is per type: each type that depends on a changed type is listed, whatever part of it changed. Rule violations: detect_architecture_violation namespaces=["com.shop.order"].',
      ].join("\n"),
    );
  });

  test("parameters reach the view; the file list is checked before any analysis", async () => {
    let analyses = 0;
    const { client, close } = await connect({
      root: fixture("impact"),
      analyzeImpact: async (root, files) => {
        analyses++;
        return analyzeImpactProject(root, files);
      },
    });
    const narrowed = await client.callTool({ name: "analyze_change_impact", arguments: { files: [ORDER], section: "tests", namespaces: ["com.shop.order"], budget: 5000 } });
    assert.match(textOf(narrowed), /Scope: namespaces=\["com\.shop\.order"\] section="tests"\.\n\n## Tests to run: 1 test type/);
    const empty = await client.callTool({ name: "analyze_change_impact", arguments: { files: [] } });
    const many = await client.callTool({ name: "analyze_change_impact", arguments: { files: Array.from({ length: 201 }, (_, i) => `F${i}.java`) } });
    const missing = await client.callTool({ name: "analyze_change_impact", arguments: {} });
    await close();
    assert.equal(analyses, 1);
    for (const r of [empty, many, missing]) assert.equal(r.isError, true);
    assert.match(textOf(empty), /^Error \(invalid-parameter\): files is empty\./);
  });

  test("a path outside the root is an error that names the root", async () => {
    const { client, close } = await connect({ root: fixture("impact") });
    const result = await client.callTool({ name: "analyze_change_impact", arguments: { files: ["../rules/blueprint.yml"] } });
    await close();
    assert.equal(result.isError, true);
    assert.ok(textOf(result).startsWith(`Error (invalid-parameter): files has paths that are not inside the project root ${fixture("impact")}: "../rules/blueprint.yml".`), textOf(result));
  });

  test("a broken blueprint.yml is said in the first line, and the whole root is analyzed", async () => {
    const { client, close } = await connect({
      root: fixture("impact"),
      analyzeImpact: async (root, files) => {
        const result = await analyzeImpactProject(root, files);
        return "outside" in result ? result : { ...result, blueprint: { ok: false, problems: [{ line: 1, path: "version", message: "must be 1." }] } };
      },
    });
    const result = await client.callTool({ name: "analyze_change_impact", arguments: { files: [ORDER] } });
    await close();
    assert.match(textOf(result).split("\n")[0]!, /test type to run\. blueprint\.yml has 1 problem, so its project scope is not applied\.$/);
  });
});

describe("dependency direction (ADR-0008, ADR-0014, ADR-0016)", () => {
  // Everything under src/ except the adapters (src/mcp/, src/hook/, src/cli/) is the engine and its public API.
  const sourceFiles = () =>
    readdirSync(join(repo, "src"), { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => file.endsWith(".ts"));
  const engineFiles = () => sourceFiles().filter((file) => !file.startsWith("mcp/") && !file.startsWith("hook/") && !file.startsWith("cli/"));
  const read = (file: string) => readFileSync(join(repo, "src", file), "utf8");
  // Static and side-effect imports, re-exports, dynamic import() and require(), with or without spaces,
  // in any quotes; a relative path reaches an adapter through any segments ending in its directory.
  const reaches = (dir: string) => new RegExp(String.raw`\b(?:from|import|require)\s*\(?\s*["'\`]\.{1,2}\/(?:[^"'\`\n]*\/)?${dir}\/`);
  const importsAdapter = (source: string) =>
    /\b(?:from|import|require)\s*\(?\s*["'`](?:@modelcontextprotocol\/|zod(?:\/|["'`]))/.test(source) || reaches("mcp").test(source);
  const importsHook = (source: string) => reaches("hook").test(source);
  const importsCli = (source: string) => reaches("cli").test(source);

  test("nothing outside src/mcp/ imports the MCP SDK, zod or the adapter", () => {
    const files = engineFiles();
    assert.ok(files.includes("index.ts") && files.includes("project.ts") && files.some((f) => f.startsWith("core/")));
    assert.deepEqual(files.filter((file) => importsAdapter(read(file))), []);
    const hook = sourceFiles().filter((file) => file.startsWith("hook/"));
    assert.ok(hook.includes("hook/main.ts") && hook.includes("hook/claude.ts"));
    assert.deepEqual(hook.filter((file) => importsAdapter(read(file))), []);
    const cli = sourceFiles().filter((file) => file.startsWith("cli/"));
    assert.ok(cli.includes("cli/main.ts") && cli.includes("cli/baseline.ts"));
    assert.deepEqual(cli.filter((file) => importsAdapter(read(file)) || importsHook(read(file))), []);
  });

  test("nothing outside src/cli/ imports the command line adapter", () => {
    const files = sourceFiles().filter((file) => !file.startsWith("cli/"));
    assert.deepEqual(files.filter((file) => importsCli(read(file))), []);
    assert.equal(importsCli('import { writeBaseline } from "../cli/baseline.ts";'), true);
    assert.equal(importsCli('import { x } from "./client/x.ts";'), false);
  });

  test("nothing outside src/hook/ imports the hook adapter", () => {
    const files = sourceFiles().filter((file) => !file.startsWith("hook/"));
    assert.ok(files.some((f) => f.startsWith("mcp/")));
    assert.deepEqual(files.filter((file) => importsHook(read(file))), []);
  });

  test("the import check catches every form it is meant to", () => {
    for (const source of [
      'import { McpServer } from "@modelcontextprotocol/server";',
      'import * as z from "zod";',
      'import * as z from "zod/v4";',
      'export * from "./mcp/server.ts";',
      'import { x } from "../mcp/server.ts";',
      'import { x } from "../../mcp/main.ts";',
      'import{z}from"zod";',
      "import type { Schema } from 'zod';",
      'import "zod";',
      'const z = await import("zod");',
      'const s = await import ( "./mcp/server.ts" );',
      'const { McpServer } = require("@modelcontextprotocol/server");',
      "const z = await import(`zod`);",
      "const { McpServer } = require(`@modelcontextprotocol/server`);",
      'import { x } from "../core/../mcp/server.ts";',
    ]) {
      assert.equal(importsAdapter(source), true, source);
    }
    for (const source of ['import { x } from "./core/graph.ts";', 'import { zodiac } from "./zodiac.ts";', 'const name = "zod";', 'const lib = "@modelcontextprotocol/server";', 'import("./zodiac.ts");', 'import { sign } from "zodiac";', 'import { x } from "./lang/mcpish/x.ts";', 'import { x } from "../notmcp/x.ts";', "const z = await import(`zodiac`);"]) {
      assert.equal(importsAdapter(source), false, source);
    }
    for (const source of ['import { record } from "./hook/claude.ts";', 'export * from "../hook/main.ts";', 'const h = await import("../../hook/claude.ts");']) {
      assert.equal(importsHook(source), true, source);
    }
    for (const source of ['import { x } from "./hookish/x.ts";', 'import { x } from "../webhook/x.ts";', 'const dir = "./hook/";']) {
      assert.equal(importsHook(source), false, source);
    }
  });
});

describe("transport error log line", () => {
  test("one line, whitespace collapsed", () => {
    assert.equal(transportErrorLine(new Error("bad\n  input\tline ")), "blue-print-mcp: transport error: bad input line\n");
  });

  test("a long message is cut, saying how long it was", () => {
    const line = transportErrorLine(new Error("x".repeat(5000)));
    assert.equal(line, `blue-print-mcp: transport error: ${"x".repeat(1000)}…(5000 chars)\n`);
    assert.equal(transportErrorLine(new Error("y".repeat(1000))), `blue-print-mcp: transport error: ${"y".repeat(1000)}\n`);
    // The cut never splits a surrogate pair.
    assert.equal(transportErrorLine(new Error(`${"x".repeat(999)}\u{1F600}y`)), `blue-print-mcp: transport error: ${"x".repeat(999)}…(1002 chars)\n`);
  });

  test("errors without a message still give a line", () => {
    assert.equal(transportErrorLine("plain text"), "blue-print-mcp: transport error: plain text\n");
    assert.equal(transportErrorLine(undefined), "blue-print-mcp: transport error: undefined\n");
    assert.equal(transportErrorLine({ message: 42 }), "blue-print-mcp: transport error: 42\n");
    assert.equal(transportErrorLine(new Error("")), "blue-print-mcp: transport error: Error\n");
    assert.equal(transportErrorLine(new TypeError("")), "blue-print-mcp: transport error: TypeError\n");
  });

  test("an error that cannot be printed does not throw", () => {
    const hostile = {
      get message(): string {
        throw new Error("boom");
      },
    };
    assert.equal(transportErrorLine(hostile), "blue-print-mcp: transport error: (unprintable error)\n");
    assert.equal(transportErrorLine(Object.create(null)), "blue-print-mcp: transport error: (unprintable error)\n");
    // A name that cannot be read does not hide a readable message.
    const badName = new Error("readable");
    Object.defineProperty(badName, "name", {
      get() {
        throw new Error("boom");
      },
    });
    assert.equal(transportErrorLine(badName), "blue-print-mcp: transport error: readable\n");
  });

  test("a message that is empty after trimming still says something", () => {
    for (const value of [{ message: "" }, { message: "  " }, "", "   "]) {
      assert.equal(transportErrorLine(value), "blue-print-mcp: transport error: (empty error)\n", JSON.stringify(value));
    }
  });
});

describe("stdio entry point", () => {
  const main = join(repo, "src", "mcp", "main.ts");
  let client: Client;

  before(async () => {
    client = new Client({ name: "test", version: "0.0.0" });
    // The transport passes only a few variables unless given env; BLUEPRINT_CACHE=off keeps the
    // fixture free of caches (ADR-0017).
    const env = { ...getDefaultEnvironment(), BLUEPRINT_CACHE: "off" };
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [main, fixture("cycles")], stderr: "pipe", env }));
  });
  after(async () => {
    await client.close();
  });

  test("serves the tool over stdio for the directory given on the command line", async () => {
    const result = await client.callTool({ name: "get_dependency_graph", arguments: { section: "cycles" } });
    assert.equal(result.isError ?? false, false);
    assert.equal(textOf(result), renderDependencyGraph(await analyzeJavaProject(fixture("cycles")), { query: { section: "cycles" } }).text);
  });

  // Lines that are not JSON at all the SDK skips by design; JSON that is not a message reaches onerror.
  test("a line that is not a protocol message is reported on stderr, not dropped", () => {
    const run = spawnSync(process.execPath, [main, fixture("cycles")], { encoding: "utf8", input: '{"hello":1}\n', timeout: 20000 });
    assert.equal(run.status, 0);
    assert.equal(run.stdout, "");
    const lines = run.stderr.trimEnd().split("\n");
    assert.equal(lines.length, 2, run.stderr);
    assert.match(lines[1]!, /^blue-print-mcp: transport error: /);
  });

  test("refuses to start on a path that is not a directory", () => {
    const missing = join(repo, "fixtures", "no-such-dir");
    const run = spawnSync(process.execPath, [main, missing], { encoding: "utf8", input: "" });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.equal(run.stderr, `blue-print-mcp: not a directory: ${missing}\nUsage: java-blueprint-mcp [project-dir]\n`);
  });
});
