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
 * Below a `src` directory, which holds sources rather than modules, a `src` child no longer
 * makes a module root, so a package named `src` does not hide a sibling package named `out`.
 * Known limit: when the analysis root itself is a source root (`proj/src/main/java`), that is
 * not known (the root's own path is not inspected: `~/src/project` would be misread), so a
 * `com/acme/src` package there still makes `com/acme` a module root.
 * Directory entries are not followed through symbolic links: a linked build file or `src`
 * does not make a module root, as linked directories are not walked either.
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
  const walk = (dir: string, underSrc: boolean) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    const isModuleRoot =
      dir === root ||
      entries.some((e) => (e.isFile() && BUILD_FILES.has(e.name)) || (!underSrc && e.isDirectory() && e.name === "src"));
    // Symbolic links are neither files nor directories here, so link loops cannot happen.
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (excluded.has(entry.name) || (isModuleRoot && buildOutput.has(entry.name))) continue;
        walk(full, underSrc || entry.name === "src");
      } else if (entry.isFile() && entry.name.endsWith(".java")) {
        const content = readFileSync(full, "utf8").replace(/^\uFEFF/, "");
        files.push({ path: relative(root, full).split(sep).join("/"), content });
      }
    }
  };
  walk(root, false);
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export async function analyzeJavaProject(root: string, options: CollectOptions = {}): Promise<DependencyGraph> {
  return analyzeJavaSources(collectJavaSources(root, options));
}
