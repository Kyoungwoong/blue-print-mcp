#!/usr/bin/env node
// Command-line entry point (ADR-0016), a thin adapter over the engine:
//   node dist/cli/main.js baseline [--root DIR]   freeze the current violations in blueprint-baseline.json
// The root defaults to the current directory. Exit code 0 on success, 1 when nothing was written,
// 2 on a usage error.
import { resolve } from "node:path";
import { openAnalysisCache } from "../cache.ts";
import { writeBaseline } from "./baseline.ts";

const USAGE = "usage: node dist/cli/main.js baseline [--root DIR]";

async function main(args: readonly string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command !== "baseline") {
    process.stderr.write(`${command === undefined ? "no command" : `unknown command ${JSON.stringify(command)}`}; ${USAGE}\n`);
    return 2;
  }
  let root = process.cwd();
  for (let i = 0; i < rest.length; i++) {
    const value = rest[i + 1];
    if (rest[i] === "--root" && value !== undefined && value !== "") {
      root = resolve(value);
      i++;
    } else {
      process.stderr.write(`unexpected argument ${JSON.stringify(rest[i])}; ${USAGE}\n`);
      return 2;
    }
  }
  // The analysis cache (ADR-0017) is saved silently: it never changes what is written.
  const cache = openAnalysisCache(root);
  const result = await writeBaseline(root, { store: cache });
  cache.save();
  (result.code === 0 ? process.stdout : process.stderr).write(result.lines.map((l) => `${l}\n`).join(""));
  return result.code;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`blue-print: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
