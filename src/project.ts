// File-system entry point: collect a project's .java files and analyze them.
// Reads only .java files under the given root and the root's blueprint.yml (ADR-0005, ADR-0010).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { DependencyGraph } from "./core/graph.ts";
import { type BlueprintResult, parseBlueprint } from "./core/rules/config.ts";
import { scopeFiles } from "./core/rules/scope.ts";
import { analyzeJavaSources, type SourceFile } from "./lang/java/analyze.ts";

/** The rule file, at the analysis root (ADR-0009). */
export const BLUEPRINT_FILE = "blueprint.yml";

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

/** Root-relative "/" paths of the .java files under `root`, sorted. Reads no file contents. */
export function listJavaFiles(root: string, options: CollectOptions = {}): string[] {
  const excluded = new Set(options.excludeDirs ?? DEFAULT_EXCLUDED_DIRS);
  const buildOutput = new Set(options.buildOutputDirs ?? DEFAULT_BUILD_OUTPUT_DIRS);
  const files: string[] = [];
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
        files.push(relative(root, full).split(sep).join("/"));
      }
    }
  };
  walk(root, false);
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function readSources(root: string, paths: readonly string[]): SourceFile[] {
  return paths.map((path) => ({ path, content: readFileSync(join(root, path), "utf8").replace(/^\uFEFF/, "") }));
}

export function collectJavaSources(root: string, options: CollectOptions = {}): SourceFile[] {
  return readSources(root, listJavaFiles(root, options));
}

/** Every .java file under the root, whatever blueprint.yml says. */
export async function analyzeJavaProject(root: string, options: CollectOptions = {}): Promise<DependencyGraph> {
  return analyzeJavaSources(collectJavaSources(root, options));
}

export interface ProjectAnalysis {
  graph: DependencyGraph;
  /**
   * The root's blueprint.yml, absent when there is none. When it is valid, the graph covers only
   * its project scope; when it is not (or its scope holds no file), the graph covers the whole root.
   */
  blueprint?: BlueprintResult;
}

/** The project as both tools see it (ADR-0010): blueprint.yml first, then the files in its scope. */
export async function analyzeProject(root: string, options: CollectOptions = {}): Promise<ProjectAnalysis> {
  const path = join(root, BLUEPRINT_FILE);
  let text: string | undefined;
  try {
    if (statSync(path).isFile()) text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const paths = listJavaFiles(root, options);
  if (text === undefined) return { graph: await analyzeJavaSources(readSources(root, paths)) };
  let blueprint = parseBlueprint(text);
  let selected = paths;
  if (blueprint.ok) {
    const scope = scopeFiles(paths, blueprint.blueprint.project);
    if ("problems" in scope) blueprint = { ok: false, problems: scope.problems };
    else selected = scope.files;
  }
  return { graph: await analyzeJavaSources(readSources(root, selected)), blueprint };
}
