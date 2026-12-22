// File-system entry point: collect a project's .java files and analyze them.
// Reads only .java files under the given root, the root's blueprint.yml and its
// blueprint-baseline.json (ADR-0005, ADR-0010, ADR-0016).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DependencyGraph } from "./core/graph.ts";
import type { ChangedFile } from "./core/impact.ts";
import { BASELINE_FILE, type BaselineResult, parseBaseline } from "./core/rules/baseline.ts";
import { type BlueprintResult, parseBlueprint } from "./core/rules/config.ts";
import { isTestSource, scopeFiles } from "./core/rules/scope.ts";
import { analyzeJavaSources, type SourceFile } from "./lang/java/analyze.ts";
import type { FactsStore } from "./lang/java/facts-store.ts";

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

export interface AnalysisOptions extends CollectOptions {
  /**
   * Facts by content hash (ADR-0017): files found in it are not parsed, the others are put in it.
   * Without one, every file is parsed and no cache is read or written.
   */
  store?: FactsStore;
}

/** One directory entry as the walk sees it. Symbolic links and submodules are neither files nor directories. */
export interface TreeEntry {
  name: string;
  kind: "file" | "directory" | "other";
}

/**
 * Root-relative "/" paths of the .java files in a directory tree, sorted. `list` gives the entries
 * of a root-relative "/" directory ("" is the root). The file system and a git tree (ADR-0018) are
 * walked by the same rules, so both points of a comparison skip the same directories.
 */
export function selectJavaPaths(list: (dir: string) => readonly TreeEntry[], options: CollectOptions = {}): string[] {
  const excluded = new Set(options.excludeDirs ?? DEFAULT_EXCLUDED_DIRS);
  const buildOutput = new Set(options.buildOutputDirs ?? DEFAULT_BUILD_OUTPUT_DIRS);
  const files: string[] = [];
  const walk = (dir: string, underSrc: boolean) => {
    const entries = list(dir);
    const isModuleRoot =
      dir === "" ||
      entries.some((e) => (e.kind === "file" && BUILD_FILES.has(e.name)) || (!underSrc && e.kind === "directory" && e.name === "src"));
    for (const entry of entries) {
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.kind === "directory") {
        if (excluded.has(entry.name) || (isModuleRoot && buildOutput.has(entry.name))) continue;
        walk(path, underSrc || entry.name === "src");
      } else if (entry.kind === "file" && entry.name.endsWith(".java")) {
        files.push(path);
      }
    }
  };
  walk("", false);
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Root-relative "/" paths of the .java files under `root`, sorted. Reads no file contents. */
export function listJavaFiles(root: string, options: CollectOptions = {}): string[] {
  // Symbolic links are neither files nor directories here, so link loops cannot happen.
  return selectJavaPaths(
    (dir) =>
      readdirSync(dir === "" ? root : join(root, ...dir.split("/")), { withFileTypes: true }).map((e) => ({
        name: e.name,
        kind: e.isDirectory() ? "directory" : e.isFile() ? "file" : "other",
      })),
    options,
  );
}

const readSource = (root: string, path: string) => readFileSync(join(root, path), "utf8").replace(/^\uFEFF/, "");

function readSources(root: string, paths: readonly string[]): SourceFile[] {
  return paths.map((path) => ({ path, content: readSource(root, path) }));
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
  /**
   * The root's blueprint-baseline.json (ADR-0016), absent when there is none. A file that cannot be
   * used carries its first problem; the rule tools then show every violation and say why.
   */
  baseline?: BaselineResult;
}

/** The root's blueprint-baseline.json: absent, its entries, or why it cannot be used. Never throws. */
export function readBaseline(root: string): BaselineResult | undefined {
  let text: string;
  try {
    text = readFileSync(join(root, BASELINE_FILE), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    return { ok: false, problem: `it could not be read (${code ?? (error as Error).message})` };
  }
  return parseBaseline(text.replace(/^\uFEFF/, ""));
}

/**
 * What one run reads of a project, each once (ADR-0017 6a): blueprint.yml and the baseline, the
 * .java files, and their contents as they are first asked for. The hook's report hands it to both
 * of its analyses, so the second one lists and reads nothing.
 */
export interface ProjectFiles {
  /** Every .java file under the root. */
  paths: readonly string[];
  /** The files both architecture tools analyze: blueprint.yml's scope when it is valid, else all. */
  selected: readonly string[];
  blueprint?: BlueprintResult | undefined;
  baseline?: BaselineResult | undefined;
  /** The root-relative file's content, read on first use (a leading BOM dropped). */
  read(path: string): string;
}

export function loadProjectFiles(root: string, options: CollectOptions = {}): ProjectFiles {
  const contents = new Map<string, string>();
  const read = (path: string) => {
    let content = contents.get(path);
    if (content === undefined) contents.set(path, (content = readSource(root, path)));
    return content;
  };
  return { ...loadScope(root, options), read };
}

/** blueprint.yml (when there is one) and the .java files both tools analyze: its scope when it is valid, else all. */
function loadScope(root: string, options: CollectOptions) {
  const path = join(root, BLUEPRINT_FILE);
  let text: string | undefined;
  try {
    if (statSync(path).isFile()) text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const paths = listJavaFiles(root, options);
  if (text === undefined) return { paths, selected: paths };
  const baseline = readBaseline(root);
  let blueprint = parseBlueprint(text);
  let selected = paths;
  if (blueprint.ok) {
    const scope = scopeFiles(paths, blueprint.blueprint.project);
    if ("problems" in scope) blueprint = { ok: false, problems: scope.problems };
    else selected = scope.files;
  }
  return { paths, selected, blueprint, baseline };
}

const withBlueprint = (graph: DependencyGraph, blueprint: BlueprintResult | undefined, baseline: BaselineResult | undefined): ProjectAnalysis => ({
  graph,
  ...(blueprint ? { blueprint } : {}),
  ...(baseline ? { baseline } : {}),
});

const storeOf = (options: AnalysisOptions) => (options.store ? { store: options.store } : {});

/**
 * The project as both tools see it (ADR-0010): blueprint.yml first, then the files in its scope.
 * `files`, when given, is what this run already read of the root.
 */
export async function analyzeProject(root: string, options: AnalysisOptions = {}, files: ProjectFiles = loadProjectFiles(root, options)): Promise<ProjectAnalysis> {
  const sources = files.selected.map((path) => ({ path, content: files.read(path) }));
  return withBlueprint(await analyzeJavaSources(sources, storeOf(options)), files.blueprint, files.baseline);
}

export interface ImpactAnalysis extends ProjectAnalysis {
  /** The changed files, each once, in the order given. */
  changed: ChangedFile[];
}

/** Paths are compared the way the file system compares them: without letter case on Windows. */
const pathKey = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);

/**
 * Root-relative "/" paths of the changed files, each once, and the ones outside the root. A path
 * is relative to the root or absolute inside it, with "/" or "\" separators.
 */
function splitPaths(root: string, files: readonly string[]): { paths: string[]; outside: string[] } {
  const base = resolve(root);
  const paths = new Map<string, string>();
  const outside: string[] = [];
  for (const file of files) {
    const input = file.replaceAll("\\", "/");
    const rel = relative(base, isAbsolute(input) ? resolve(input) : resolve(base, input));
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      outside.push(file);
      continue;
    }
    const path = rel.split(sep).join("/");
    if (!paths.has(pathKey(path))) paths.set(pathKey(path), path);
  }
  return { paths: [...paths.values()], outside };
}

/** Root-relative "/" paths of the files inside the root, each once, in the order given; the others are dropped. */
export function pathsInsideRoot(root: string, files: readonly string[]): string[] {
  return splitPaths(root, files).paths;
}

/**
 * The project as analyze_change_impact sees it (ADR-0013): the files both tools analyze plus the
 * test sources, which are marked so that main code does not see their types, and the changed
 * files classified against it. Paths outside the root are refused before any analysis.
 */
export async function analyzeImpactProject(
  root: string,
  files: readonly string[],
  options: AnalysisOptions = {},
  project?: ProjectFiles,
): Promise<ImpactAnalysis | { outside: string[] }> {
  const given = splitPaths(root, files);
  if (given.outside.length > 0) return { outside: given.outside };
  const { paths, selected, blueprint, baseline, read } = project ?? loadProjectFiles(root, options);
  const analyzed = [...new Set([...selected, ...paths.filter(isTestSource)])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sources = analyzed.map((path): SourceFile => (isTestSource(path) ? { path, content: read(path), test: true } : { path, content: read(path) }));
  const graph = await analyzeJavaSources(sources, storeOf(options));
  const byKey = new Map(analyzed.map((p) => [pathKey(p), p]));
  const changed = given.paths.map((path): ChangedFile => {
    const known = byKey.get(pathKey(path));
    if (known) return { path: known, status: "analyzed" };
    if (!path.endsWith(".java")) return { path, status: "not-source" };
    let exists = false;
    try {
      exists = statSync(join(root, path)).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
    }
    return { path, status: exists ? "outside-scope" : "missing" };
  });
  return { ...withBlueprint(graph, blueprint, baseline), changed };
}
