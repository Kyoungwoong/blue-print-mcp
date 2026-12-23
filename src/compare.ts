// compare_architecture's entry (ADR-0018): the base point from git, the working tree from the file
// system, both analyzed with the current blueprint.yml and compared. Knows neither MCP nor Java syntax.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type ArchitectureComparison, compareArchitecture } from "./core/compare.ts";
import type { DependencyGraph } from "./core/graph.ts";
import { checkRules, type RuleCheck } from "./core/rules/engine.ts";
import { filterScope } from "./core/rules/scope.ts";
import { type GitError, GitFailure, listTree, readBlobs, resolveBase, type TreeFile } from "./git.ts";
import { analyzeJavaSources } from "./lang/java/analyze.ts";
import { type AnalysisOptions, analyzeProject, BLUEPRINT_FILE, loadProjectFiles, type ProjectFiles, selectJavaPaths, type TreeEntry } from "./project.ts";

export interface CompareOptions extends AnalysisOptions {
  /** Compare with this commit instead of the merge base: the one a cursor was issued for. */
  commit?: string;
}

/** How blueprint.yml at the base point relates to the current one. */
export type BlueprintChange = "none" | "same" | "changed" | "added" | "removed";

export interface BaseComparison {
  /** The base as given. */
  base: string;
  /** The commit compared with: the merge base of base and HEAD, or the pinned one. */
  commit: string;
  /** The commit base names. */
  baseCommit: string;
  /** Merge bases found. */
  mergeBases: number;
  /** The merge base now, when it is not the pinned commit compared with ("none" when there is none). */
  moved?: string;
  /** .java files in either point's analysis that were added, removed or changed (line endings aside). */
  changedFiles: number;
  blueprint: BlueprintChange;
  /** Set when the current blueprint.yml has problems, so no scope was applied at either point. */
  blueprintProblems?: number;
  baseGraph: DependencyGraph;
  currentGraph: DependencyGraph;
  comparison: ArchitectureComparison;
}

/** The directory listing of a commit's tree, for the same walk the file system gets. */
function treeLister(files: readonly TreeFile[]): (dir: string) => TreeEntry[] {
  const dirs = new Map<string, Map<string, TreeEntry["kind"]>>();
  const add = (dir: string, name: string, kind: TreeEntry["kind"]) => {
    const entries = dirs.get(dir) ?? new Map<string, TreeEntry["kind"]>();
    if (!entries.has(name) || kind === "directory") entries.set(name, kind);
    dirs.set(dir, entries);
  };
  for (const f of files) {
    const parts = f.path.split("/");
    for (let i = 0; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      add(dir, parts[i]!, i < parts.length - 1 ? "directory" : f.kind === "file" ? "file" : "other");
    }
  }
  return (dir) => [...(dirs.get(dir) ?? new Map()).entries()].map(([name, kind]) => ({ name, kind }));
}

const normalizeEol = (text: string) => text.replace(/\r\n/g, "\n");
const under = (dirs: readonly string[]) => (path: string) => dirs.some((d) => path.startsWith(`${d}/`));

/** The working tree's files without those inside the base's submodules (ADR-0018: not compared). */
function withoutSubmodules(files: ProjectFiles, submodules: readonly string[]): ProjectFiles {
  if (submodules.length === 0) return files;
  const inside = under(submodules);
  return { ...files, read: files.read, paths: files.paths.filter((p) => !inside(p)), selected: files.selected.filter((p) => !inside(p)) };
}

/**
 * The architecture of the working tree compared with the merge base of `base` and HEAD (ADR-0018).
 * Git's failures come back as `{ error }`; anything else that goes wrong throws.
 */
export async function compareWithBase(root: string, base: string, options: CompareOptions = {}): Promise<BaseComparison | { error: GitError }> {
  root = resolve(root); // git runs elsewhere (SAFE_CWD), so a relative root must not be.
  try {
    const resolved = await resolveBase(root, base, options.commit);
    const tree = await listTree(resolved);
    const submodules = tree.filter((f) => f.kind === "submodule").map((f) => f.path);
    const whole = loadProjectFiles(root, options);
    const current = withoutSubmodules(whole, submodules);

    // Whether the scope applies is the current side's call (ADR-0018): at the base it only filters.
    const blueprint = current.blueprint?.ok ? current.blueprint.blueprint : undefined;
    const baseAll = selectJavaPaths(treeLister(tree), options);
    const baseSelected = blueprint ? filterScope(baseAll, blueprint.project) : baseAll;

    const objectOf = new Map(tree.filter((f) => f.kind === "file").map((f) => [f.path, f.object]));
    const baseRule = objectOf.get(BLUEPRINT_FILE);
    const contents = await readBlobs(resolved, [...baseSelected.map((p) => objectOf.get(p)!), ...(baseRule ? [baseRule] : [])]);
    const baseRead = (path: string) => contents.get(objectOf.get(path)!)!;

    const store = options.store ? { store: options.store } : {};
    const baseGraph = await analyzeJavaSources(
      baseSelected.map((path) => ({ path, content: baseRead(path) })),
      store,
    );
    const { graph: currentGraph } = await analyzeProject(root, options, current);

    let currentCheck: RuleCheck | undefined;
    let baseCheck: RuleCheck | undefined;
    if (current.blueprint) {
      currentCheck = blueprint ? checkRules(currentGraph, blueprint) : { ok: false, problems: current.blueprint.ok ? [] : current.blueprint.problems };
      // The classes of basePackage may all sit in a submodule left out above, which is no problem in
      // blueprint.yml (ADR-0021). The whole project tells: if the rules apply to it, that was why.
      if (blueprint && !currentCheck.ok && current.selected.length < whole.selected.length) {
        const { graph: wholeGraph } = await analyzeProject(root, options, whole);
        if (checkRules(wholeGraph, blueprint).ok) currentCheck = checkRules(currentGraph, blueprint, { allowEmptyBasePackage: true });
      }
      // As with the scope, an empty basePackage is no problem at the base: it may not have existed yet (ADR-0021).
      if (blueprint) baseCheck = checkRules(baseGraph, blueprint, { allowEmptyBasePackage: true });
    }

    const before = new Map(baseSelected.map((p) => [p, normalizeEol(baseRead(p))]));
    const after = new Set(current.selected);
    let changedFiles = [...before.keys()].filter((p) => !after.has(p)).length;
    for (const path of current.selected) {
      const old = before.get(path);
      if (old === undefined || old !== normalizeEol(current.read(path))) changedFiles++;
    }

    const currentRule = current.blueprint ? readCurrentBlueprint(root) : undefined;
    const baseRuleText = baseRule ? contents.get(baseRule) : undefined;
    const blueprintChange: BlueprintChange =
      currentRule === undefined
        ? baseRuleText === undefined
          ? "none"
          : "removed"
        : baseRuleText === undefined
          ? "added"
          : normalizeEol(baseRuleText) === normalizeEol(currentRule)
            ? "same"
            : "changed";

    return {
      base,
      commit: resolved.commit,
      baseCommit: resolved.baseCommit,
      mergeBases: resolved.mergeBases,
      ...(resolved.moved ? { moved: resolved.moved } : {}),
      changedFiles,
      blueprint: blueprintChange,
      ...(current.blueprint && !current.blueprint.ok ? { blueprintProblems: current.blueprint.problems.length } : {}),
      baseGraph,
      currentGraph,
      comparison: compareArchitecture(baseGraph, currentGraph, baseCheck, currentCheck),
    };
  } catch (error) {
    if (error instanceof GitFailure) return { error: error.gitError };
    throw error;
  }
}

function readCurrentBlueprint(root: string): string | undefined {
  try {
    return readFileSync(join(root, BLUEPRINT_FILE), "utf8").replace(/^\uFEFF/, "");
  } catch {
    return undefined;
  }
}
