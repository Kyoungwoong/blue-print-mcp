// Java syntax tree -> plain facts about one file. Java-specific concepts (packages, imports,
// annotations) stay inside src/lang/java (CLAUDE.md, ADR-0002).
//
// Robustness (ADR-0004): finding declarations and references searches descendants rather than
// direct children, so declarations that tree-sitter wrapped in an ERROR node of a half-edited file
// still count. The one exception is scoping (indexScopes): a member or local type wrapped in an
// ERROR node does not shadow anything, so its name resolves as if it were not declared there.
import type { Node } from "web-tree-sitter";
import type { EdgeKind } from "../../core/graph.ts";

const TYPE_DECLARATIONS: Readonly<Record<string, string>> = {
  class_declaration: "class",
  interface_declaration: "interface",
  enum_declaration: "enum",
  record_declaration: "record",
  annotation_type_declaration: "annotation",
};
const DECLARATION_TYPES = Object.keys(TYPE_DECLARATIONS);
const REFERENCE_NODES = [
  "type_identifier",
  "scoped_type_identifier",
  "marker_annotation",
  "annotation",
  "method_invocation",
  "field_access",
  "method_reference",
];
const INHERITANCE = new Set(["superclass", "super_interfaces", "extends_interfaces"]);
// Walking up from a type use, reaching one of these first means it is not an inheritance clause.
const SCOPE_BOUNDARIES = new Set([
  "type_arguments",
  "class_body",
  "interface_body",
  "enum_body",
  "annotation_type_body",
  "block",
  "formal_parameters",
  "program",
  ...DECLARATION_TYPES,
]);
const STARTS_UPPERCASE = /^\p{Lu}/u;
// Where a member type is in scope (JLS 6.3): anywhere inside the body that declares it. Members
// in an enum's enum_body_declarations are indexed under the enum_body, so constant bodies see them.
const MEMBER_SCOPES = new Set(["class_body", "interface_body", "enum_body", "annotation_type_body"]);
// Where a local class or record is in scope: from its declaration to the end of the block.
const LOCAL_SCOPES = new Set(["block", "constructor_body", "switch_block_statement_group"]);
// Declarations whose `type_parameters` field introduces names (<T>) for everything inside them.
const GENERIC_DECLARATIONS = new Set([
  "class_declaration",
  "interface_declaration",
  "record_declaration",
  "method_declaration",
  "constructor_declaration",
]);

export interface JavaImport {
  /** Dotted name without "static" and ".*": "java.util.List", "com.x.Util.method". */
  name: string;
  isStatic: boolean;
  isWildcard: boolean;
  line: number;
}

export interface JavaTypeReference {
  /** As written: "Order", "Map.Entry", "com.x.Order". */
  name: string;
  line: number;
  kind: EdgeKind;
  /**
   * Guessed from an expression (`Status.PAID`, `Util.call()`, `Foo::bar`): an uppercase
   * identifier there is usually a type but may be a variable, so it is used only if it
   * resolves and is never reported as unresolved.
   */
  weak: boolean;
  /**
   * The first segment names a type declared around the reference (a member type of an enclosing
   * body, or a local class of an enclosing block): it stays inside the top-level type.
   */
  enclosed: boolean;
  /** An annotation directly on the top-level type declaration: also a marker (ADR-0009). */
  marker?: true;
  /**
   * The declarations (indexes into JavaTopLevelType.declarations) that have supertypes and whose
   * body, or record header, contains the reference, innermost first: the member types they
   * inherit are in scope here (JLS 8.5, 6.3). Absent when there is none, or when `enclosed`.
   */
  within?: number[];
}

/**
 * A member type and who may inherit it (JLS 8.5, 6.6): "public" for public and protected ones
 * (and every member of an interface or annotation type), "package" for those without an access
 * modifier, "private" for private ones, which no subtype inherits.
 */
export interface JavaMemberType {
  name: string;
  access: "public" | "package" | "private";
}

/** A type named in an extends or implements clause (or instantiated by an anonymous class). */
export interface JavaSupertype {
  /** As written: "Port", "Holder.Port", "com.x.Port". */
  name: string;
  /**
   * The first segment names a type declared around the clause: its path (see
   * JavaTypeDeclaration.path) when it is a member type, null when it is a local class.
   */
  declared?: string | null;
  /** Like JavaTypeReference.within, for the clause: member types inherited around it are in scope. */
  within?: number[];
}

/**
 * A type declaration inside a top-level type (the top-level type itself at index 0), or an
 * anonymous class body: `new Port() { ... }` inherits from Port (JLS 15.9.5).
 */
export interface JavaTypeDeclaration {
  /**
   * For the top-level type and its member types, the names from the top-level type down:
   * "" (the top-level type), "Holder", "Holder.Port". Absent for a local or anonymous class,
   * which no other declaration can name.
   */
  path?: string;
  /** Its direct member types: the only ones a subtype can inherit (JLS 8.5). */
  members: JavaMemberType[];
  /** Its extends and implements clauses (for an anonymous class, the instantiated type). */
  supertypes: JavaSupertype[];
}

export interface JavaTopLevelType {
  name: string;
  kind: string;
  line: number;
  /**
   * Simple names of the types declared inside this one (nested and local). Used to resolve
   * `Outer.Inner` and `import com.x.Outer.*` from other files; scoping inside this file is
   * settled per reference instead (JavaTypeReference.enclosed).
   */
  nestedTypes: Set<string>;
  /** References made anywhere inside the type, nested types included (ADR-0006). */
  references: JavaTypeReference[];
  /** This type, then every type and anonymous class body declared inside it, in source order. */
  declarations: JavaTypeDeclaration[];
}

/** This module's own file: part of the analysis cache's fingerprint (ADR-0017). */
export const EXTRACT_MODULE = import.meta.url;

export interface JavaFileFacts {
  packageName: string;
  imports: JavaImport[];
  types: JavaTopLevelType[];
  hasError: boolean;
  /** First line with a syntax error, if any. */
  errorLine?: number;
}

const line = (node: Node) => node.startPosition.row + 1;
const compact = (text: string) => text.replace(/\s+/g, "");

function firstNamed(node: Node, types: readonly string[]): Node | undefined {
  return node.namedChildren.find((c) => types.includes(c.type));
}

/** Name of a type expression, ignoring type arguments and annotations: `Outer<A>.Inner` -> "Outer.Inner". */
function typeName(node: Node): string | null {
  switch (node.type) {
    case "type_identifier":
      return node.text;
    case "generic_type": {
      const base = firstNamed(node, ["type_identifier", "scoped_type_identifier"]);
      return base ? typeName(base) : null;
    }
    case "scoped_type_identifier": {
      const parts = node.namedChildren
        .filter((c) => c.type === "type_identifier" || c.type === "scoped_type_identifier" || c.type === "generic_type")
        .map(typeName);
      return parts.every((p) => p) ? parts.join(".") : null;
    }
    default:
      return null;
  }
}

function referenceKind(node: Node): EdgeKind {
  for (let p = node.parent; p; p = p.parent) {
    if (INHERITANCE.has(p.type)) return "inherits";
    if (SCOPE_BOUNDARIES.has(p.type)) return "uses";
  }
  return "uses";
}

/** True if an enclosing class, interface, record, method or constructor declares `<name>`. */
function isTypeParameter(node: Node, name: string): boolean {
  for (let p = node.parent; p; p = p.parent) {
    if (!GENERIC_DECLARATIONS.has(p.type)) continue;
    const params = p.childForFieldName("type_parameters");
    if (params?.namedChildren.some((tp) => tp.type === "type_parameter" && firstNamed(tp, ["type_identifier"])?.text === name)) {
      return true;
    }
  }
  return false;
}

interface ScopeIndex {
  /** Scope node id -> name of a type declared in it -> source offset from which that name is in scope. */
  byScope: Map<number, Map<string, number>>;
  /** Every name in byScope: most references name none of them and skip the walk. */
  names: Set<string>;
}

/** Built once per file, so checking a reference costs one lookup per enclosing node. */
function indexScopes(root: Node): ScopeIndex {
  const index: ScopeIndex = { byScope: new Map(), names: new Set() };
  for (const decl of root.descendantsOfType(DECLARATION_TYPES)) {
    const name = decl.childForFieldName("name")?.text;
    let scope = decl.parent;
    if (scope?.type === "enum_body_declarations") scope = scope.parent;
    if (!name || !scope) continue;
    const from = MEMBER_SCOPES.has(scope.type) ? 0 : LOCAL_SCOPES.has(scope.type) ? decl.startIndex : -1;
    if (from < 0) continue; // the program (top-level types) or an ERROR node
    let names = index.byScope.get(scope.id);
    if (!names) index.byScope.set(scope.id, (names = new Map()));
    names.set(name, Math.min(from, names.get(name) ?? from));
    index.names.add(name);
  }
  return index;
}

/** True if a type called `name` is declared around the reference and in scope at it (JLS 6.3, 6.4.1). */
function isEnclosedType(node: Node, name: string, scopes: ScopeIndex): boolean {
  const inScope = (scope: Node) => {
    const from = scopes.byScope.get(scope.id)?.get(name);
    return from !== undefined && node.startIndex >= from;
  };
  if (!scopes.names.has(name)) return false;
  for (let from = node, p = node.parent; p; from = p, p = p.parent) {
    if (inScope(p)) return true;
    // a record's member types are also in scope in its header (JLS 6.3), not in its other clauses
    if (p.type === "record_declaration") {
      const header = p.childForFieldName("parameters");
      const body = p.childForFieldName("body");
      if (header && body && from.equals(header) && inScope(body)) return true;
    }
  }
  return false;
}

/** The part of a scoped/generic type that another walk step will already report. */
function isInnerPartOfType(node: Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === "scoped_type_identifier") return true;
  return parent.type === "generic_type" && parent.parent?.type === "scoped_type_identifier";
}

function toReference(node: Node, scopes: ScopeIndex): JavaTypeReference | null {
  switch (node.type) {
    case "type_identifier":
    case "scoped_type_identifier": {
      if (isInnerPartOfType(node) || node.parent?.type === "type_parameter") return null;
      const name = typeName(node);
      if (!name || name === "var") return null;
      if (!name.includes(".") && isTypeParameter(node, name)) return null;
      return { name, line: line(node), kind: referenceKind(node), weak: false, enclosed: isEnclosedType(node, name.split(".")[0]!, scopes) };
    }
    case "marker_annotation":
    case "annotation": {
      const name = node.childForFieldName("name");
      if (!name) return null;
      const text = compact(name.text);
      return { name: text, line: line(node), kind: "annotation", weak: false, enclosed: isEnclosedType(node, text.split(".")[0]!, scopes) };
    }
    case "method_invocation":
    case "field_access":
    case "method_reference": {
      const target = node.type === "method_reference" ? node.namedChildren[0] : node.childForFieldName("object");
      if (target?.type !== "identifier" || !STARTS_UPPERCASE.test(target.text)) return null;
      return { name: target.text, line: line(target), kind: "uses", weak: true, enclosed: isEnclosedType(node, target.text, scopes) };
    }
    default:
      return null;
  }
}

const ANONYMOUS_CLASS = "object_creation_expression";

/** The body of a type declaration or of an anonymous class (which tree-sitter gives no field name). */
const bodyOf = (decl: Node) =>
  decl.type === ANONYMOUS_CLASS ? decl.namedChildren.find((c) => c.type === "class_body") : decl.childForFieldName("body");

/** The type nodes in a declaration's extends and implements clauses, or the type an anonymous class instantiates. */
function supertypeNodes(decl: Node): Node[] {
  if (decl.type === ANONYMOUS_CLASS) return [decl.childForFieldName("type")].filter((t) => t !== null);
  return decl.namedChildren
    .filter((c) => INHERITANCE.has(c.type))
    .flatMap((clause) => clause.namedChildren.flatMap((c) => (c.type === "type_list" ? c.namedChildren : [c])));
}

/** The types declared directly in a body: its members (an enum's are under enum_body_declarations). */
function memberDeclarations(body: Node | null | undefined): Node[] {
  if (!body) return [];
  return body.namedChildren.flatMap((c) =>
    c.type === "enum_body_declarations" ? c.namedChildren.filter((d) => d.type in TYPE_DECLARATIONS) : c.type in TYPE_DECLARATIONS ? [c] : [],
  );
}

function accessOf(member: Node, body: Node): JavaMemberType["access"] {
  if (body.type === "interface_body" || body.type === "annotation_type_body") return "public"; // implicitly (JLS 9.5)
  const modifiers = member.namedChildren.find((c) => c.type === "modifiers")?.children.map((c) => c.type) ?? [];
  if (modifiers.includes("private")) return "private";
  return modifiers.includes("public") || modifiers.includes("protected") ? "public" : "package";
}

/**
 * The path of a member type (or "" for the top-level type); undefined for a local class, a type
 * nested in one, or anything else no other declaration can name.
 */
function pathOf(decl: Node, top: Node, memo: Map<number, string | undefined>): string | undefined {
  if (decl.id === top.id) return "";
  if (memo.has(decl.id)) return memo.get(decl.id);
  let body = decl.parent;
  if (body?.type === "enum_body_declarations") body = body.parent;
  const owner = body?.parent;
  let path: string | undefined;
  if (owner && owner.type in TYPE_DECLARATIONS && MEMBER_SCOPES.has(body!.type)) {
    const ownerPath = pathOf(owner, top, memo);
    const name = decl.childForFieldName("name")?.text;
    if (ownerPath !== undefined && name) path = ownerPath ? `${ownerPath}.${name}` : name;
  }
  memo.set(decl.id, path);
  return path;
}

/**
 * Whether `name` at `node` is a type declared around it: its path when that is a member type,
 * null when it is a local class, undefined when no type of that name is declared around.
 */
function declaredAround(node: Node, name: string, scopes: ScopeIndex, top: Node, memo: Map<number, string | undefined>): string | null | undefined {
  if (!scopes.names.has(name)) return undefined;
  for (let p = node.parent; p; p = p.parent) {
    const from = scopes.byScope.get(p.id)?.get(name);
    if (from === undefined || node.startIndex < from) continue;
    // a local class (declared in a block), or a member of a local or anonymous class, has no path
    const owner = MEMBER_SCOPES.has(p.type) ? p.parent : null;
    const ownerPath = owner && owner.type in TYPE_DECLARATIONS ? pathOf(owner, top, memo) : undefined;
    if (ownerPath === undefined) return null;
    return ownerPath ? `${ownerPath}.${name}` : name;
  }
  return undefined;
}

/** The declarations whose body (or record header) contains the node, innermost first. */
function bodiesAround(node: Node, indexOf: Map<number, number>): number[] {
  const within: number[] = [];
  for (let from = node, p = node.parent; p; from = p, p = p.parent) {
    const i = indexOf.get(p.id);
    if (i === undefined) continue;
    // a record's inherited member types are also in scope in its header (JLS 6.3)
    if (bodyOf(p)?.equals(from) || (p.type === "record_declaration" && p.childForFieldName("parameters")?.equals(from))) within.push(i);
  }
  return within;
}

function hasDeclarationAncestor(node: Node): boolean {
  for (let p = node.parent; p; p = p.parent) if (p.type in TYPE_DECLARATIONS) return true;
  return false;
}

function firstErrorLine(node: Node): number | undefined {
  if (node.isError || node.isMissing) return line(node);
  for (const child of node.children) {
    if (child.hasError || child.isMissing) return firstErrorLine(child);
  }
  return undefined;
}

export function extractFacts(root: Node): JavaFileFacts {
  const pkg = root.descendantsOfType("package_declaration")[0];
  const pkgName = pkg ? firstNamed(pkg, ["identifier", "scoped_identifier"]) : undefined;

  const imports: JavaImport[] = [];
  for (const decl of root.descendantsOfType("import_declaration")) {
    const name = firstNamed(decl, ["identifier", "scoped_identifier"]);
    if (!name) continue;
    imports.push({
      name: compact(name.text),
      isStatic: decl.children.some((c) => c.type === "static"),
      isWildcard: decl.children.some((c) => c.type === "asterisk"),
      line: line(decl),
    });
  }

  const scopes = indexScopes(root);
  const types: JavaTopLevelType[] = [];
  for (const decl of root.descendantsOfType(DECLARATION_TYPES)) {
    if (hasDeclarationAncestor(decl)) continue;
    const nameNode = decl.childForFieldName("name");
    if (!nameNode) continue;
    const name = nameNode.text;
    const nestedTypes = new Set<string>();
    for (const inner of decl.descendantsOfType(DECLARATION_TYPES)) {
      const innerName = inner.childForFieldName("name")?.text;
      if (inner !== decl && innerName && innerName !== name) nestedTypes.add(innerName);
    }
    const declarationNodes = [
      decl,
      ...decl.descendantsOfType([...DECLARATION_TYPES, ANONYMOUS_CLASS]).filter((d) => d.id !== decl.id && bodyOf(d)),
    ];
    const indexOf = new Map(declarationNodes.map((d, i) => [d.id, i]));
    const paths = new Map<number, string | undefined>();
    const inheriting = new Set(declarationNodes.flatMap((d, i) => (supertypeNodes(d).length > 0 ? [i] : [])));
    const withinOf = (node: Node) => bodiesAround(node, indexOf).filter((i) => inheriting.has(i));
    const declarations = declarationNodes.map((d): JavaTypeDeclaration => {
      const supertypes: JavaSupertype[] = [];
      for (const typeNode of supertypeNodes(d)) {
        const typeText = typeName(typeNode);
        if (!typeText) continue;
        const supertype: JavaSupertype = { name: typeText };
        const declared = declaredAround(typeNode, typeText.split(".")[0]!, scopes, decl, paths);
        if (declared !== undefined) supertype.declared = declared;
        else {
          const within = withinOf(typeNode);
          if (within.length > 0) supertype.within = within;
        }
        supertypes.push(supertype);
      }
      const body = bodyOf(d);
      const members = memberDeclarations(body).flatMap((m): JavaMemberType[] => {
        const memberName = m.childForFieldName("name")?.text;
        return memberName && body ? [{ name: memberName, access: accessOf(m, body) }] : [];
      });
      const declaration: JavaTypeDeclaration = { members, supertypes };
      const path = d.type === ANONYMOUS_CLASS ? undefined : pathOf(d, decl, paths);
      if (path !== undefined) declaration.path = path;
      return declaration;
    });
    const inherits = inheriting.size > 0;
    const references: JavaTypeReference[] = [];
    for (const node of decl.descendantsOfType(REFERENCE_NODES)) {
      const ref = toReference(node, scopes);
      if (!ref) continue;
      // The declaration's own modifiers are the only place an annotation has the declaration as grandparent.
      if (ref.kind === "annotation" && node.parent?.parent?.id === decl.id) ref.marker = true;
      if (inherits && !ref.enclosed) {
        const within = withinOf(node);
        if (within.length > 0) ref.within = within;
      }
      references.push(ref);
    }
    types.push({ name, kind: TYPE_DECLARATIONS[decl.type]!, line: line(nameNode), nestedTypes, references, declarations });
  }

  const facts: JavaFileFacts = {
    packageName: pkgName ? compact(pkgName.text) : "",
    imports,
    types,
    hasError: root.hasError,
  };
  if (root.hasError) {
    const errorLine = firstErrorLine(root);
    if (errorLine !== undefined) facts.errorLine = errorLine;
  }
  return facts;
}
