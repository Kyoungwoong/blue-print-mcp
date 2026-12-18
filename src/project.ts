// File-system entry point: collect a project's .java files and analyze them.
// Reads only .java files under the given root (ADR-0005: never anything else in the tree).
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { DependencyGraph } from "./core/graph.ts";
import { analyzeJavaSources, type SourceFile } from "./lang/java/analyze.ts";

/** Tool state and dependencies: skipped at any depth. */
export const DEFAULT_EXCLUDED_DIRS: readonly string[] = [".git", ".gradle", ".idea", ".mvn", ".vscode", "node_modules"];

/**
 * Build output directories. These names are also legal Java package names (a hexagonal
 * `port.out`, a `target` package), so they are skipped only directly under a module root:
 * the analysis root, a directory with a build file, or a directory with a `src` directory
 * (a Gradle subproject configured only from the root has no build file of its own).
 * Known limit: a package named `src` makes its parent look like a module root.
 */
export const DEFAULT_BUILD_OUTPUT_DIRS: readonly string[] = ["bin", "build", "out", "target"];
const BUILD_FILES = new Set(["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "build.xml"]);

export interface CollectOptions {
  /** Directory names to skip at any depth. Defaults to DEFAULT_EXCLUDED_DIRS. */
  excludeDirs?: readonly string[];
  /** Directory names to skip under the root or a module root. Defaults to DEFAULT_BUILD_OUTPUT_DIRS. */
  buildOutputDirs?: readonly string[];
}

export function collectJavaSources(root: string, options: CollectOptions = {}): SourceFile[] {
  const excluded = new Set(options.excludeDirs ?? DEFAULT_EXCLUDED_DIRS);
  const buildOutput = new Set(options.buildOutputDirs ?? DEFAULT_BUILD_OUTPUT_DIRS);
  const files: SourceFile[] = [];
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    const isModuleRoot =
      dir === root ||
      entries.some((e) => (e.isFile() && BUILD_FILES.has(e.name)) || (e.isDirectory() && e.name === "src"));
    // Symbolic links are neither files nor directories here, so link loops cannot happen.
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (excluded.has(entry.name) || (isModuleRoot && buildOutput.has(entry.name))) continue;
        walk(full);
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
