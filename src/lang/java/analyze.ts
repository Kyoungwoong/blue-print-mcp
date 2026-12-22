// Java source files -> DependencyGraph (ADR-0006). Name resolution follows ADR-0004:
//   1. types declared in the same file: a member or local type where it is in scope; then the
//      member types inherited from source supertypes by the declarations (and anonymous class
//      bodies) around the reference (JLS 8.5, 15.9.5), innermost first; then the file's
//      top-level types
//   2. single-type imports (and single static imports)
//   3. the same package
//   4. on-demand (wildcard) imports and java.lang, at equal priority
// Type parameters (<T>) are dropped during extraction, within the declaration that declares them.
// Known limits:
//   - member types inherited from an external supertype (a library class) are invisible, and may
//     resolve to a same-named type of the same package
//   - a member type declared around the reference shadows an inherited one even when the inherited
//     one belongs to a declaration nearer the reference (JLS would pick the nearer)
//   - a supertype that is a local class, or is reached only through an external type, is not
//     followed
//   - external wildcard imports can only yield an "external-candidate" diagnostic
//   - fully qualified names inside expressions (`com.x.Util.call()`) are not followed; in type
//     positions (`com.x.Order o`) they are
// Test sources (ADR-0013): code that is not a test resolves names as if the test types did not
// exist, as a build compiles main code without them; test code sees every type. Files that are not
// tests are taken first, so a type declared in both keeps its main declaration.
// Facts may come from a store (ADR-0017): files with equal contents then share one facts object,
// and a server hands the same objects to every call. So facts are read, never changed, and what
// belongs to one file is kept by its position in the list, never by its facts object.
import {
  GraphBuilder,
  type DependencyGraph,
  type Diagnostic,
  type DiagnosticCode,
  type EdgeKind,
  type ReferenceStats,
} from "../../core/graph.ts";
import type { JavaFileFacts, JavaImport, JavaMemberType, JavaSupertype, JavaTopLevelType } from "./extract.ts";
import { contentHash, type FactsStore } from "./facts-store.ts";
import { JAVA_LANG_TYPES } from "./java-lang.ts";
import { createJavaParser, type JavaParser } from "./parser.ts";

export interface SourceFile {
  /** Path relative to the analysis root, "/"-separated. Used in nodes and diagnostics. */
  path: string;
  content: string;
  /** A test source: its types are invisible to the references of files that are not tests. */
  test?: boolean;
}

type Resolution =
  /** `full`: the dotted name the reference denotes, when known (com.x.Outer.Inner for id com.x.Outer). */
  | { status: "resolved"; id: string; full?: string }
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
  /** The source types the file's references may resolve to (without the test types, in a file that is not a test). */
  index: SourceIndex;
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

function resolveName(name: string, scope: FileScope): Resolution {
  const index = scope.index;
  const parts = name.split(".");
  const first = parts[0]!;

  const rest = parts.length > 1 ? `.${parts.slice(1).join(".")}` : "";
  const withFull = (r: Resolution, full: string): Resolution => (r.status === "resolved" ? { ...r, full } : r);

  const owner = scope.declared.get(first);
  if (owner) return { status: "resolved", id: qualify(scope.pkg, owner), full: qualify(scope.pkg, name) };

  const imported = scope.single.get(first);
  if (imported) return withFull(resolveQualified(imported, index), imported + rest);

  const samePackage = qualify(scope.pkg, first);
  if (index.types.has(samePackage)) return { status: "resolved", id: samePackage, full: qualify(scope.pkg, name) };

  // a fully qualified use: com.x.Order
  if (parts.length > 1 && !STARTS_UPPERCASE.test(first)) return withFull(resolveQualified(name, index), name);

  const candidates = new Map<string, string>(); // id -> full name
  let externalWildcard = false;
  for (const w of scope.wildcards) {
    const inPackage = `${w.name}.${first}`;
    if (index.types.has(inPackage)) {
      candidates.set(inPackage, `${w.name}.${name}`);
      continue;
    }
    const nested = index.types.get(w.name); // import com.x.Outer.* (or import static com.x.Outer.*)
    if (nested) {
      if (nested.has(first)) candidates.set(w.name, `${w.name}.${name}`);
      continue;
    }
    if (!index.packages.has(w.name)) externalWildcard = true;
  }
  if (JAVA_LANG_TYPES.has(first)) candidates.set(`java.lang.${first}`, `java.lang.${name}`);

  if (candidates.size === 1) {
    const [id, full] = [...candidates][0]!;
    return { status: "resolved", id, full };
  }
  if (candidates.size > 1) return { status: "ambiguous", candidates: [...candidates.keys()].sort() };
  if (externalWildcard) return { status: "external-candidate" };
  return { status: "unresolved" };
}

/** Where a declaration sits: its top-level type, and the file that resolves the names in it. */
interface DeclarationSite {
  type: JavaTopLevelType;
  topId: string;
  scope: FileScope;
}

/**
 * Member types inherited from source supertypes (JLS 8.5). A declaration is keyed
 * "<top-level id>#<path>": "com.x.Holder#" is the top-level type, "com.x.Holder#Port" its member
 * type Port. Only the direct member types of a supertype are inherited, and only those that are
 * not private and are accessible (a package-private one only while every class down the chain is
 * in its package); a member that is not inherited still hides same-named ones further up.
 * Following a supertype needs its exact declaration, so a name that cannot be pinned to one is
 * not followed.
 */
class Inheritance {
  /** Declaration key -> its direct member types, by name. */
  readonly #members = new Map<string, ReadonlyMap<string, JavaMemberType["access"]>>();
  /** Declaration key -> where it is and which entry of its top-level type's declarations it is. */
  readonly #declarations = new Map<string, { site: DeclarationSite; index: number }>();
  /** Declaration key -> keys of its supertypes; an empty list while being worked out (cycles). */
  readonly #supertypes = new Map<string, string[]>();

  add(site: DeclarationSite): void {
    site.type.declarations.forEach((decl, i) => {
      if (decl.path === undefined) return;
      const key = `${site.topId}#${decl.path}`;
      this.#members.set(key, new Map(decl.members.map((m) => [m.name, m.access])));
      this.#declarations.set(key, { site, index: i });
    });
  }

  /** The top-level type whose member, inherited by a declaration around the reference, is called `name`'s first segment. */
  ownerOf(name: string, within: readonly number[] | undefined, site: DeclarationSite, local: Map<number, string[]>): string | undefined {
    const key = this.#inheritedMember(name.split(".")[0]!, within, site, local);
    return key?.slice(0, key.indexOf("#"));
  }

  /** The key of the member type called `first` that a declaration around the name inherits, innermost first. */
  #inheritedMember(first: string, within: readonly number[] | undefined, site: DeclarationSite, local: Map<number, string[]>): string | undefined {
    for (const i of within ?? []) {
      const decl = site.type.declarations[i]!;
      // a member type's supertypes are shared; a local or anonymous class's only matter here
      let start: string[] | undefined;
      if (decl.path !== undefined) start = this.#supertypesOf(`${site.topId}#${decl.path}`);
      else if (!(start = local.get(i))) local.set(i, (start = this.#resolveSupertypes(decl.supertypes, site, local)));
      const owner = this.#declaring(first, start, site.scope.pkg);
      if (owner) return Inheritance.#member(owner, first);
    }
    return undefined;
  }

  /**
   * Breadth-first up the supertypes from `start`: the declaration whose member type `name` the
   * class in package `pkg` inherits. Along each path, `shared` is the package every class below
   * the current supertype is in (null once they differ): a package-private member needs it.
   */
  #declaring(name: string, start: readonly string[], pkg: string): string | undefined {
    const seen = new Set<string>();
    const queue = start.map((key) => ({ key, shared: pkg as string | null }));
    while (queue.length > 0) {
      const { key, shared } = queue.shift()!;
      if (seen.has(key)) continue; // a cycle (broken code) ends here
      seen.add(key);
      const keyPkg = this.#declarations.get(key)?.site.scope.pkg;
      const access = this.#members.get(key)?.get(name);
      if (access !== undefined) {
        if (access === "public" || (access === "package" && shared === keyPkg)) return key;
        continue; // not inherited, and it hides any same-named member further up
      }
      const next = shared === keyPkg ? shared : null;
      queue.push(...this.#supertypesOf(key).map((k) => ({ key: k, shared: next })));
    }
    return undefined;
  }

  #supertypesOf(key: string): string[] {
    const known = this.#supertypes.get(key);
    if (known) return known;
    const entry = this.#declarations.get(key);
    if (!entry) return [];
    this.#supertypes.set(key, []); // a cycle through supertype clauses finds nothing further
    const keys = this.#resolveSupertypes(entry.site.type.declarations[entry.index]!.supertypes, entry.site, new Map()).filter((k) => k !== key);
    this.#supertypes.set(key, keys);
    return keys;
  }

  #resolveSupertypes(supertypes: readonly JavaSupertype[], site: DeclarationSite, local: Map<number, string[]>): string[] {
    return supertypes.flatMap((s) => this.#declarationOf(s, site, local) ?? []);
  }

  /** The declaration a supertype clause names, or undefined when it is not a source member type we can pin. */
  #declarationOf(s: JavaSupertype, site: DeclarationSite, local: Map<number, string[]>): string | undefined {
    const [first, ...rest] = s.name.split(".");
    let key: string | undefined;
    if (s.declared === null) return undefined; // a local class
    if (s.declared !== undefined) key = `${site.topId}#${s.declared}`;
    else key = this.#inheritedMember(first!, s.within, site, local);
    if (key) return rest.reduce(Inheritance.#member, key);
    const r = resolveName(s.name, site.scope);
    if (r.status !== "resolved" || r.full === undefined || !site.scope.index.types.has(r.id)) return undefined;
    if (r.full === r.id) return `${r.id}#`;
    return r.full.startsWith(`${r.id}.`) ? `${r.id}#${r.full.slice(r.id.length + 1)}` : undefined;
  }

  static #member(key: string, name: string): string {
    return key.endsWith("#") ? key + name : `${key}.${name}`;
  }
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

export interface JavaAnalysisOptions {
  /** Facts already extracted, by content hash (ADR-0017). Files it lacks are parsed and put in it. Without one, every file is parsed. */
  store?: FactsStore;
}

/** One analyzed file. Its owned declarations and its scope are its own, even when its facts object is shared. */
interface ParsedFile {
  path: string;
  facts: JavaFileFacts;
  test: boolean;
  /** The file's top-level declarations that won their id (pass 1). */
  owned: JavaTopLevelType[];
  scope?: FileScope;
}

export async function analyzeJavaSources(files: readonly SourceFile[], options: JavaAnalysisOptions = {}): Promise<DependencyGraph> {
  const diagnostics = new Diagnostics();
  const parsed: ParsedFile[] = [];
  let filesWithSyntaxErrors = 0;

  // The parser (and the grammar's WASM) is loaded only when a file is not in the store.
  let parser: JavaParser | undefined;
  const store = options.store;
  try {
    // Files that are not tests first: a type declared in both keeps its main declaration.
    for (const file of [...files.filter((f) => !f.test), ...files.filter((f) => f.test)]) {
      const hash = store ? contentHash(file.content) : undefined;
      let facts = hash === undefined ? undefined : store!.get(hash);
      if (!facts) {
        parser ??= await createJavaParser();
        facts = parser.parse(file.content);
        if (hash !== undefined) store!.put(hash, facts);
      }
      parsed.push({ path: file.path, facts, test: file.test === true, owned: [] });
      if (facts.hasError) {
        filesWithSyntaxErrors++;
        diagnostics.add("syntax-error", file.path, facts.errorLine ?? 1, "File has syntax errors; dependencies were extracted from the parts that parsed.");
      }
    }
  } finally {
    parser?.delete();
  }

  // Pass 1: every top-level source type becomes a node.
  const builder = new GraphBuilder();
  const index: SourceIndex = { types: new Map(), packages: new Set() };
  // What files that are not tests see: their own types only (ADR-0013).
  const mainIndex: SourceIndex = { types: new Map(), packages: new Set() };
  // The declarations that won their id, per file. Kept by declaration, not by name: a file may
  // declare the same top-level name twice, and only the first of those owns the node.
  for (const { path, facts, test, owned } of parsed) {
    index.packages.add(facts.packageName);
    if (!test) mainIndex.packages.add(facts.packageName);
    for (const type of facts.types) {
      const id = qualify(facts.packageName, type.name);
      if (index.types.has(id)) {
        const first = builder.getNode(id)?.file ?? "?";
        diagnostics.add("duplicate-type", path, type.line, `Type ${id} is also declared in ${first}; this declaration is ignored.`, id);
        continue;
      }
      index.types.set(id, type.nestedTypes);
      if (!test) mainIndex.types.set(id, type.nestedTypes);
      owned.push(type);
      builder.addNode({ id, name: type.name, namespace: facts.packageName, origin: "source", kind: type.kind, file: path, line: type.line });
    }
  }

  const scopeOf = (facts: JavaFileFacts, test: boolean): FileScope => {
    const scope: FileScope = { pkg: facts.packageName, index: test ? index : mainIndex, declared: new Map(facts.types.map((t) => [t.name, t.name])), single: new Map(), wildcards: [] };
    for (const imp of facts.imports) {
      if (imp.isWildcard) scope.wildcards.push(imp);
      else scope.single.set(lastSegment(imp.name), imp.name);
    }
    return scope;
  };
  for (const file of parsed) file.scope = scopeOf(file.facts, file.test);

  // Pass 1.5: every member type declaration, so inherited member types can be followed.
  const inheritance = new Inheritance();
  for (const { facts, owned, scope } of parsed) {
    for (const type of owned) inheritance.add({ type, topId: qualify(facts.packageName, type.name), scope: scope! });
  }

  // Pass 2: resolve imports and references into edges.
  const stats: ReferenceStats = { total: 0, resolvedSource: 0, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 };
  const ensureExternal = (id: string) => {
    if (builder.hasNode(id)) return;
    const dot = id.lastIndexOf(".");
    builder.addNode({ id, name: lastSegment(id), namespace: dot < 0 ? "" : id.slice(0, dot), origin: "external" });
  };
  // A main reference whose name falls back to a test type's id (an import of a test-only type)
  // does not reach that type: it is as unresolved as it is to the compiler.
  const visible = (resolution: Resolution, scope: FileScope): Resolution =>
    resolution.status === "resolved" && scope.index !== index && index.types.has(resolution.id) && !scope.index.types.has(resolution.id)
      ? { status: "unresolved" }
      : resolution;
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

  for (const { path, facts, owned: types, scope: fileScope } of parsed) {
    if (types.length === 0) continue;
    const scope = fileScope!;

    const addEdges = (targetId: string | null, from: string[], kind: EdgeKind, line: number) => {
      if (targetId) for (const f of from) builder.addEdge(f, targetId, kind, { file: path, line });
    };
    const fileTypeIds = types.map((t) => qualify(facts.packageName, t.name));

    // An import is visible to every top-level type of the file.
    for (const imp of facts.imports) {
      if (imp.isWildcard && !imp.isStatic) continue; // a package: says nothing about which type is used
      const target = imp.isStatic && !imp.isWildcard ? imp.name.slice(0, imp.name.lastIndexOf(".")) : imp.name;
      addEdges(record(visible(resolveQualified(target, scope.index), scope), path, imp.line, imp.name, false), fileTypeIds, "import", imp.line);
    }

    for (const type of types) {
      const from = qualify(facts.packageName, type.name);
      const site: DeclarationSite = { type, topId: from, scope };
      // The supertypes of this type's local and anonymous classes, resolved on first use.
      const local = new Map<number, string[]>();
      for (const ref of type.references) {
        // A type declared around the reference shadows every other meaning of its name (JLS 6.4.1),
        // and so does a member type inherited by a declaration around it.
        const owner = ref.enclosed ? from : inheritance.ownerOf(ref.name, ref.within, site, local);
        const resolution: Resolution = owner ? { status: "resolved", id: owner } : visible(resolveName(ref.name, scope), scope);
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
