// Java source files -> DependencyGraph (ADR-0006). Name resolution follows ADR-0004:
//   1. types declared in the same file: a member or local type where it is in scope; then member
//      types inherited from source supertypes of the declarations (and anonymous class bodies)
//      around the reference (JLS 8.5, 15.9.5), innermost first; then the file's top-level types
//   2. single-type imports (and single static imports)
//   3. the same package
//   4. on-demand (wildcard) imports and java.lang, at equal priority
// Type parameters (<T>) are dropped during extraction, within the declaration that declares them.
// Known limits:
//   - member types inherited from an external supertype (a library class) are invisible, and may
//     resolve to a same-named type of the same package
//   - a member type declared around the reference shadows an inherited one even when the inherited
//     one belongs to a declaration nearer the reference (JLS would pick the nearer)
//   - inheritance is followed through top-level types: a supertype that is a nested type counts
//     as its top-level type (ADR-0006), with every type nested anywhere in it
//   - external wildcard imports can only yield an "external-candidate" diagnostic
//   - fully qualified names inside expressions (`com.x.Util.call()`) are not followed; in type
//     positions (`com.x.Order o`) they are
import {
  GraphBuilder,
  type DependencyGraph,
  type Diagnostic,
  type DiagnosticCode,
  type EdgeKind,
  type ReferenceStats,
} from "../../core/graph.ts";
import type { JavaFileFacts, JavaImport, JavaTopLevelType, JavaTypeDeclaration } from "./extract.ts";
import { JAVA_LANG_TYPES } from "./java-lang.ts";
import { createJavaParser } from "./parser.ts";

export interface SourceFile {
  /** Path relative to the analysis root, "/"-separated. Used in nodes and diagnostics. */
  path: string;
  content: string;
}

type Resolution =
  | { status: "resolved"; id: string }
  | { status: "ambiguous"; candidates: string[] }
  | { status: "external-candidate" }
  | { status: "unresolved" };

interface SourceIndex {
  /** Top-level source type id -> simple names of the types nested in it. */
  types: Map<string, Set<string>>;
  packages: Set<string>;
}

interface FileScope {
  pkg: string;
  /** The file's top-level types (member and local types are settled during extraction: `enclosed`). */
  declared: Map<string, string>;
  /** Simple name -> dotted import, for single-type and single static imports. */
  single: Map<string, string>;
  wildcards: JavaImport[];
}

const STARTS_UPPERCASE = /^\p{Lu}/u;
const qualify = (pkg: string, name: string) => (pkg ? `${pkg}.${name}` : name);
const lastSegment = (name: string) => name.slice(name.lastIndexOf(".") + 1);

/**
 * A dotted name (from an import or a fully qualified use) -> the top-level type it names.
 * Nested types fold into their top-level type (ADR-0006): com.x.Outer.Inner -> com.x.Outer.
 * Outside the sources, the first segment that starts with an uppercase letter is taken as the type.
 */
function resolveQualified(name: string, index: SourceIndex): Resolution {
  const parts = name.split(".");
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join(".");
    if (index.types.has(prefix)) return { status: "resolved", id: prefix };
  }
  const typeAt = parts.findIndex((p) => STARTS_UPPERCASE.test(p));
  if (typeAt < 0) return { status: "unresolved" };
  return { status: "resolved", id: parts.slice(0, typeAt + 1).join(".") };
}

function resolveName(name: string, scope: FileScope, index: SourceIndex): Resolution {
  const parts = name.split(".");
  const first = parts[0]!;

  const owner = scope.declared.get(first);
  if (owner) return { status: "resolved", id: qualify(scope.pkg, owner) };

  const imported = scope.single.get(first);
  if (imported) return resolveQualified(imported, index);

  const samePackage = qualify(scope.pkg, first);
  if (index.types.has(samePackage)) return { status: "resolved", id: samePackage };

  // a fully qualified use: com.x.Order
  if (parts.length > 1 && !STARTS_UPPERCASE.test(first)) return resolveQualified(name, index);

  const candidates = new Set<string>();
  let externalWildcard = false;
  for (const w of scope.wildcards) {
    const inPackage = `${w.name}.${first}`;
    if (index.types.has(inPackage)) {
      candidates.add(inPackage);
      continue;
    }
    const nested = index.types.get(w.name); // import com.x.Outer.* (or import static com.x.Outer.*)
    if (nested) {
      if (nested.has(first)) candidates.add(w.name);
      continue;
    }
    if (!index.packages.has(w.name)) externalWildcard = true;
  }
  if (JAVA_LANG_TYPES.has(first)) candidates.add(`java.lang.${first}`);

  if (candidates.size === 1) return { status: "resolved", id: [...candidates][0]! };
  if (candidates.size > 1) return { status: "ambiguous", candidates: [...candidates].sort() };
  if (externalWildcard) return { status: "external-candidate" };
  return { status: "unresolved" };
}

/** Source supertypes of each top-level source type, resolved: the steps for following inheritance. */
type Supertypes = Map<string, string[]>;

/** The source types named in a declaration's extends and implements clauses. */
function resolveSupertypes(decl: JavaTypeDeclaration, self: string, scope: FileScope, index: SourceIndex): string[] {
  const ids: string[] = [];
  for (const s of decl.supertypes) {
    const r: Resolution = s.enclosed ? { status: "resolved", id: self } : resolveName(s.name, scope, index);
    if (r.status === "resolved" && index.types.has(r.id)) ids.push(r.id);
  }
  return ids;
}

/**
 * The source supertype (direct or further up) that declares a member type called `name`, searched
 * breadth-first from `start`. A cycle (broken code) ends because each type is visited once.
 */
function inheritedOwner(name: string, start: readonly string[], supertypes: Supertypes, index: SourceIndex): string | undefined {
  const seen = new Set<string>();
  const queue = [...start];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (index.types.get(id)?.has(name)) return id;
    queue.push(...(supertypes.get(id) ?? []));
  }
  return undefined;
}

class Diagnostics {
  readonly #byKey = new Map<string, Diagnostic>();

  add(code: DiagnosticCode, file: string, line: number, message: string, name?: string, candidates?: string[]): void {
    const key = `${code}\u0000${file}\u0000${name ?? ""}`;
    const existing = this.#byKey.get(key);
    if (existing) {
      existing.count++;
      return;
    }
    const diagnostic: Diagnostic = { code, file, line, message, count: 1 };
    if (name !== undefined) diagnostic.name = name;
    if (candidates !== undefined) diagnostic.candidates = candidates;
    this.#byKey.set(key, diagnostic);
  }

  list(): Diagnostic[] {
    return [...this.#byKey.values()];
  }
}

export async function analyzeJavaSources(files: readonly SourceFile[]): Promise<DependencyGraph> {
  const diagnostics = new Diagnostics();
  const parsed: { path: string; facts: JavaFileFacts }[] = [];
  let filesWithSyntaxErrors = 0;

  const parser = await createJavaParser();
  try {
    for (const file of files) {
      const facts = parser.parse(file.content);
      parsed.push({ path: file.path, facts });
      if (facts.hasError) {
        filesWithSyntaxErrors++;
        diagnostics.add("syntax-error", file.path, facts.errorLine ?? 1, "File has syntax errors; dependencies were extracted from the parts that parsed.");
      }
    }
  } finally {
    parser.delete();
  }

  // Pass 1: every top-level source type becomes a node.
  const builder = new GraphBuilder();
  const index: SourceIndex = { types: new Map(), packages: new Set() };
  // The declarations that won their id. Keyed by declaration, not by name: a file may declare
  // the same top-level name twice, and only the first of those owns the node.
  const owned = new Set<JavaTopLevelType>();
  for (const { path, facts } of parsed) {
    index.packages.add(facts.packageName);
    for (const type of facts.types) {
      const id = qualify(facts.packageName, type.name);
      if (index.types.has(id)) {
        const first = builder.getNode(id)?.file ?? "?";
        diagnostics.add("duplicate-type", path, type.line, `Type ${id} is also declared in ${first}; this declaration is ignored.`, id);
        continue;
      }
      index.types.set(id, type.nestedTypes);
      owned.add(type);
      builder.addNode({ id, name: type.name, namespace: facts.packageName, origin: "source", kind: type.kind, file: path, line: type.line });
    }
  }

  const scopeOf = (facts: JavaFileFacts): FileScope => {
    const scope: FileScope = { pkg: facts.packageName, declared: new Map(facts.types.map((t) => [t.name, t.name])), single: new Map(), wildcards: [] };
    for (const imp of facts.imports) {
      if (imp.isWildcard) scope.wildcards.push(imp);
      else scope.single.set(lastSegment(imp.name), imp.name);
    }
    return scope;
  };
  const scopes = new Map(parsed.map(({ facts }) => [facts, scopeOf(facts)]));

  // Pass 1.5: the supertypes of each top-level source type, to follow inherited member types.
  const supertypes: Supertypes = new Map();
  for (const { facts } of parsed) {
    for (const type of facts.types) {
      if (!owned.has(type)) continue;
      const id = qualify(facts.packageName, type.name);
      const direct = resolveSupertypes(type.declarations[0]!, id, scopes.get(facts)!, index).filter((s) => s !== id);
      if (direct.length > 0) supertypes.set(id, direct);
    }
  }

  // Pass 2: resolve imports and references into edges.
  const stats: ReferenceStats = { total: 0, resolvedSource: 0, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 };
  const ensureExternal = (id: string) => {
    if (builder.hasNode(id)) return;
    const dot = id.lastIndexOf(".");
    builder.addNode({ id, name: lastSegment(id), namespace: dot < 0 ? "" : id.slice(0, dot), origin: "external" });
  };
  const record = (resolution: Resolution, path: string, line: number, name: string, weak: boolean): string | null => {
    if (weak) {
      if (resolution.status !== "resolved") return null;
    } else {
      stats.total++;
    }
    switch (resolution.status) {
      case "resolved":
        if (index.types.has(resolution.id)) {
          if (!weak) stats.resolvedSource++;
        } else {
          if (!weak) stats.resolvedExternal++;
          ensureExternal(resolution.id);
        }
        return resolution.id;
      case "ambiguous":
        stats.ambiguous++;
        diagnostics.add("ambiguous", path, line, `${name} matches more than one type.`, name, resolution.candidates);
        return null;
      case "external-candidate":
        stats.externalCandidate++;
        diagnostics.add("external-candidate", path, line, `${name} is not in the sources; it probably comes from a wildcard import of an external package.`, name);
        return null;
      case "unresolved":
        stats.unresolved++;
        diagnostics.add("unresolved", path, line, `${name} could not be resolved to a type.`, name);
        return null;
    }
  };

  for (const { path, facts } of parsed) {
    const types = facts.types.filter((t) => owned.has(t));
    if (types.length === 0) continue;
    const scope = scopes.get(facts)!;

    const addEdges = (targetId: string | null, from: string[], kind: EdgeKind, line: number) => {
      if (targetId) for (const f of from) builder.addEdge(f, targetId, kind, { file: path, line });
    };
    const fileTypeIds = types.map((t) => qualify(facts.packageName, t.name));

    // An import is visible to every top-level type of the file.
    for (const imp of facts.imports) {
      if (imp.isWildcard && !imp.isStatic) continue; // a package: says nothing about which type is used
      const target = imp.isStatic && !imp.isWildcard ? imp.name.slice(0, imp.name.lastIndexOf(".")) : imp.name;
      addEdges(record(resolveQualified(target, index), path, imp.line, imp.name, false), fileTypeIds, "import", imp.line);
    }

    for (const type of types) {
      const from = qualify(facts.packageName, type.name);
      // Per declaration, resolved on first use: the supertypes its body inherits member types from.
      const direct = new Map<number, string[]>();
      const inherited = (ref: { name: string; within?: number[] }): string | undefined => {
        const first = ref.name.split(".")[0]!;
        for (const i of ref.within ?? []) {
          let start = direct.get(i);
          if (!start) direct.set(i, (start = resolveSupertypes(type.declarations[i]!, from, scope, index)));
          const owner = inheritedOwner(first, start, supertypes, index);
          if (owner) return owner;
        }
        return undefined;
      };
      for (const ref of type.references) {
        // A type declared around the reference shadows every other meaning of its name (JLS 6.4.1),
        // and so does a member type inherited by a declaration around it.
        const owner = ref.enclosed ? from : inherited(ref);
        const resolution: Resolution = owner ? { status: "resolved", id: owner } : resolveName(ref.name, scope, index);
        const target = record(resolution, path, ref.line, ref.name, ref.weak);
        addEdges(target, [from], ref.kind, ref.line);
        // Like every reference, a nested annotation type resolves to its top-level node (ADR-0006):
        // @Outer.Inner marks the type with x.Outer, so a selector names the top-level type.
        if (ref.marker) builder.addMarker(from, target ?? ref.name);
      }
    }
  }

  return builder.build(diagnostics.list(), parsed.length, filesWithSyntaxErrors, stats);
}
