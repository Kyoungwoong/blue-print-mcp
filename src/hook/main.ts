#!/usr/bin/env node
// Claude Code hook entry point (ADR-0014):
//   node dist/hook/main.js record              PostToolUse (Edit|Write): remember an edited .java file
//   node dist/hook/main.js report [--root DIR] Stop: report on the files edited since the last report
// Never blocks on failure: any error is one line on stderr, with exit code 0 and no output.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analysisRoot, record, report } from "./claude.ts";

const LINE_LIMIT = 300;

function readInput(): Record<string, unknown> {
  const raw = readFileSync(0, "utf8");
  const value: unknown = raw.trim() === "" ? {} : JSON.parse(raw);
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const at = rest.indexOf("--root");
  const rootArg = at >= 0 ? rest[at + 1] : undefined;
  if (at >= 0 && (rootArg === undefined || rootArg === "")) throw new Error("--root needs a directory");
  const dir = join(tmpdir(), "blue-print-hook");
  if (command === "record") {
    record(readInput(), dir);
  } else if (command === "report") {
    const input = readInput();
    // The engine (parser, grammar) is loaded only when there is something to analyze: not to
    // record (every edit), and not on a continuation or with no record (dogfooding: 0.3-0.5 s each).
    // The analysis cache (ADR-0017) is saved silently: a failure only costs the next report time.
    const analyze = async (root: string, files: readonly string[]) => {
      const [{ reportChanges }, { openAnalysisCache }] = await Promise.all([import("../change-report.ts"), import("../cache.ts")]);
      const cache = openAnalysisCache(root);
      try {
        return await reportChanges(root, files, { store: cache });
      } finally {
        cache.save();
      }
    };
    const output = await report(input, dir, analysisRoot(input, rootArg, process.env), analyze);
    if (output !== undefined) process.stdout.write(output);
  } else {
    throw new Error(`unknown command ${JSON.stringify(command ?? "")}; use record or report [--root DIR]`);
  }
}

try {
  await main();
} catch (error) {
  const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");
  process.stderr.write(`blue-print-hook: ${message.slice(0, LINE_LIMIT)}\n`);
}
process.exitCode = 0;
