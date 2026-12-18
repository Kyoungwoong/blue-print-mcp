#!/usr/bin/env node
// Entry point: `blue-print-mcp [project-dir]` serves the MCP tools over stdio (ADR-0008).
// The project directory is fixed here; tools never take a path.
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server.ts";

const root = resolve(process.argv[2] ?? process.cwd());
let isDirectory = false;
try {
  isDirectory = statSync(root).isDirectory();
} catch {
  // reported below
}
if (!isDirectory) {
  process.stderr.write(`blue-print-mcp: not a directory: ${root}\nUsage: blue-print-mcp [project-dir]\n`);
  process.exit(1);
}

serveStdio(() => createServer({ root }), {
  // Out-of-band errors (unreadable input, transport failures) would otherwise leave no trace.
  // One line per error, so a log reader can tell errors apart.
  onerror: (error) => process.stderr.write(`blue-print-mcp: transport error: ${error.message.replace(/\s+/g, " ").trim()}\n`),
});
process.stderr.write(`blue-print-mcp: serving ${root} on stdio\n`);
