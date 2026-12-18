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

/**
 * The files inside the scope: under a directory matching a sourceRoots glob and not matching an
 * exclude glob. No file in scope is a configuration problem, with a suggestion when one is found.
 */
export function scopeFiles(paths: readonly string[], project: Blueprint["project"]): { files: string[] } | { problem: ConfigProblem } {
  const roots = project.sourceRoots.map(pathMatcher);
  const excluded = project.exclude.map(pathMatcher);
  const underRoot = paths.filter((p) => directoriesOf(p).some((dir) => roots.some((m) => m(dir))));
  const files = underRoot.filter((p) => !excluded.some((m) => m(p)));
  if (files.length > 0 || paths.length === 0) return { files };
  const listed = JSON.stringify(project.sourceRoots);
  if (underRoot.length > 0) {
    return { problem: { path: "project.exclude", message: `excludes every .java file under sourceRoots ${listed}. Narrow the exclude globs.` } };
  }
  const conventional = [...new Set(paths.flatMap(directoriesOf).filter((d) => d === CONVENTIONAL_ROOT || d.endsWith(`/${CONVENTIONAL_ROOT}`)))].sort();
  let hint: string;
  if (conventional.length > 0) {
    // One directory level above every conventional root: one glob covers them all.
    const sameLevel = conventional.every((d) => d.split("/").length === CONVENTIONAL_ROOT.split("/").length + 1);
    const suggested = sameLevel && conventional.length > 1 ? [`*/${CONVENTIONAL_ROOT}`] : conventional.slice(0, MAX_SUGGESTIONS);
    hint = `Sources are in ${conventional.slice(0, MAX_SUGGESTIONS).join(", ")}${conventional.length > MAX_SUGGESTIONS ? ", …" : ""}: try sourceRoots: ${JSON.stringify(suggested)}.`;
  } else {
    const tops = [...new Set(paths.map((p) => (p.includes("/") ? p.slice(0, p.indexOf("/")) : ".")))].sort();
    hint = `The .java files are under ${tops.slice(0, MAX_SUGGESTIONS).join(", ")}${tops.length > MAX_SUGGESTIONS ? ", …" : ""}; set sourceRoots to the directories where packages start ("." for the project root).`;
  }
  return { problem: { path: "project.sourceRoots", message: `no .java file is under ${listed}. ${hint}` } };
}
