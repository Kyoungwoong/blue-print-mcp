// File-system entry point: collect a project's .java files and analyze them.
// Reads only .java files under the given root (ADR-0005: never anything else in the tree).
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { DependencyGraph } from "./core/graph.ts";
import { analyzeJavaSources, type SourceFile } from "./lang/java/analyze.ts";

/** Build output, dependencies and tool state: never sources of the project itself. */
export const DEFAULT_EXCLUDED_DIRS: readonly string[] = [
  ".git", ".gradle", ".idea", ".mvn", ".vscode", "bin", "build", "node_modules", "out", "target",
];

export interface CollectOptions {
  /** Directory names to skip at any depth. Defaults to DEFAULT_EXCLUDED_DIRS. */
  excludeDirs?: readonly string[];
}

export function collectJavaSources(root: string, options: CollectOptions = {}): SourceFile[] {
  const excluded = new Set(options.excludeDirs ?? DEFAULT_EXCLUDED_DIRS);
  const files: SourceFile[] = [];
  const walk = (dir: string) => {
    // Symbolic links are neither files nor directories here, so link loops cannot happen.
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!excluded.has(entry.name)) walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".java")) {
        const content = readFileSync(full, "utf8").replace(/^\uFEFF/, "");
        files.push({ path: relative(root, full).split(sep).join("/"), content });
      }
    }
  };
  walk(root);
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export async function analyzeJavaProject(root: string, options: CollectOptions = {}): Promise<DependencyGraph> {
  return analyzeJavaSources(collectJavaSources(root, options));
}
