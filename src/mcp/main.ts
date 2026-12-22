#!/usr/bin/env node
// Entry point: `blue-print-mcp [project-dir]` serves the MCP tools over stdio (ADR-0008).
// The project directory is fixed here; tools never take a path.
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { openAnalysisCache } from "../cache.ts";
import { errorLine, transportErrorLine } from "./log.ts";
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

// One cache for the server's life (ADR-0017 7a). Only the first write failure is logged: a
// read-only checkout would otherwise say the same thing on every call.
let cacheFailed = false;
const cache = openAnalysisCache(root, {
  onWriteError: (error) => {
    if (cacheFailed) return;
    cacheFailed = true;
    process.stderr.write(errorLine("the analysis cache could not be written; analyzing without it", error));
  },
});

serveStdio(() => createServer({ root, cache }), {
  // Out-of-band errors (unreadable input, transport failures) would otherwise leave no trace.
  onerror: (error) => process.stderr.write(transportErrorLine(error)),
});
process.stderr.write(`blue-print-mcp: serving ${root} on stdio\n`);
