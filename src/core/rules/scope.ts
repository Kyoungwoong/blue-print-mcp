// The project scope of a blueprint (ADR-0009, ADR-0010): which source files the analysis reads.
// Works on root-relative "/" paths, so it knows nothing of the file system or of Java.
import type { Blueprint, ConfigProblem } from "./config.ts";
import { pathMatcher } from "./pattern.ts";

/** Where build tools conventionally keep main sources; used to suggest sourceRoots. */
const CONVENTIONAL_ROOT = "src/main/java";
const MAX_SUGGESTIONS = 5;

const directoriesOf = (path: string): string[] => {
  const parts = path.split("/").slice(0, -1);
  // "" is the project root itself: a sourceRoots entry of "." names it.
  return parts.map((_, i) => parts.slice(0, i + 1).join("/")).concat("").reverse();
};

const listFew = (items: string[]) => `${items.slice(0, MAX_SUGGESTIONS).join(", ")}${items.length > MAX_SUGGESTIONS ? ", …" : ""}`;

const withoutExcluded = (paths: readonly string[], project: Blueprint["project"]) => {
  const excluded = project.exclude.map(pathMatcher);
  return paths.filter((p) => !excluded.some((m) => m(p)));
};

/**
 * The files inside the scope, with no judgement of the scope itself: a sourceRoots entry that
 * matches nothing picks nothing. For the base point of a comparison (ADR-0018), where the rules
 * were written for the current code and a module the branch added did not exist yet.
 */
export function filterScope(paths: readonly string[], project: Blueprint["project"]): string[] {
  const roots = project.sourceRoots.map(pathMatcher);
  return withoutExcluded(
    paths.filter((p) => directoriesOf(p).some((dir) => roots.some((m) => m(dir)))),
    project,
  );
}

/**
 * The files inside the scope: under a directory matching a sourceRoots glob and not matching an
 * exclude glob. No file in scope is a configuration problem, with a suggestion when one is found;
 * so is each sourceRoots entry that matches no directory with sources (ADR-0009), since a mistyped
 * one would drop a module from the analysis without a word.
 */
export function scopeFiles(paths: readonly string[], project: Blueprint["project"]): { files: string[] } | { problems: ConfigProblem[] } {
  const roots = project.sourceRoots.map(pathMatcher);
  const inScope = (dir: string) => roots.some((m) => m(dir));
  const underRoot = paths.filter((p) => directoriesOf(p).some(inScope));
  const files = withoutExcluded(underRoot, project);
  if (paths.length === 0) return { files };
  const conventional = [...new Set(paths.flatMap(directoriesOf).filter((d) => d === CONVENTIONAL_ROOT || d.endsWith(`/${CONVENTIONAL_ROOT}`)))].sort();
  if (files.length > 0) {
    const directories = new Set(paths.flatMap(directoriesOf));
    const outside = conventional.filter((d) => !directoriesOf(`${d}/_`).some(inScope));
    const hint = outside.length > 0 ? `Sources outside the scope are in ${listFew(outside)}.` : "Fix it or remove it.";
    const problems = roots.flatMap((matches, i) =>
      [...directories].some(matches)
        ? []
        : [{ path: `project.sourceRoots[${i}]`, message: `${JSON.stringify(project.sourceRoots[i])} matches no directory with .java files, so nothing under it is analyzed. ${hint}` }],
    );
    return problems.length > 0 ? { problems } : { files };
  }
  const listed = JSON.stringify(project.sourceRoots);
  if (underRoot.length > 0 && project.excludeIsDefault) {
    const message = `is not set, and the default exclude ${JSON.stringify(project.exclude)} removes every .java file under the default ${listed}. Set sourceRoots to the directories to analyze; the default exclude then no longer applies.`;
    return { problems: [{ path: "project.sourceRoots", message }] };
  }
  if (underRoot.length > 0) {
    return { problems: [{ path: "project.exclude", message: `excludes every .java file under sourceRoots ${listed}. Narrow the exclude globs.` }] };
  }
  let hint: string;
  if (conventional.length > 0) {
    // One directory level above every conventional root: one glob covers them all.
    const sameLevel = conventional.every((d) => d.split("/").length === CONVENTIONAL_ROOT.split("/").length + 1);
    const suggested = sameLevel && conventional.length > 1 ? [`*/${CONVENTIONAL_ROOT}`] : conventional.slice(0, MAX_SUGGESTIONS);
    hint = `Sources are in ${listFew(conventional)}: try sourceRoots: ${JSON.stringify(suggested)}.`;
  } else {
    const tops = [...new Set(paths.map((p) => (p.includes("/") ? p.slice(0, p.indexOf("/")) : ".")))].sort();
    hint = `The .java files are under ${listFew(tops)}; set sourceRoots to the directories where packages start ("." for the project root).`;
  }
  return { problems: [{ path: "project.sourceRoots", message: `no .java file is under ${listed}. ${hint}` }] };
}

/**
 * Whether a root-relative "/" path is a test source (ADR-0013): the first `src/test/` directory
 * of the path holds it in `java/`, outside a root `buildSrc/`. A fixture project in test resources
 * (`src/test/resources/p/src/test/java/...`) is not a test source: its first `src/test/` is
 * followed by `resources/`. The blueprint's exclude does not apply to test sources.
 */
export function isTestSource(path: string): boolean {
  if (path.startsWith("buildSrc/")) return false;
  const dirs = path.split("/").slice(0, -1);
  const at = dirs.findIndex((d, i) => d === "src" && dirs[i + 1] === "test");
  return at >= 0 && dirs[at + 2] === "java";
}
