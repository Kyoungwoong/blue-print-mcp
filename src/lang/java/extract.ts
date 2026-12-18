// Java syntax tree -> plain facts about one file. Java-specific concepts (packages, imports,
// annotations) stay inside src/lang/java (CLAUDE.md, ADR-0002).
//
// Robustness (ADR-0004): every lookup searches descendants rather than direct children, so
// declarations that tree-sitter wrapped in an ERROR node of a half-edited file still count.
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
}

export interface JavaTopLevelType {
  name: string;
  kind: string;
  line: number;
  /** Simple names of the types declared inside this one (nested and local): visible only here. */
  nestedTypes: Set<string>;
  /** References made anywhere inside the type, nested types included (ADR-0006). */
  references: JavaTypeReference[];
}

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

/** The part of a scoped/generic type that another walk step will already report. */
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

function isInnerPartOfType(node: Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === "scoped_type_identifier") return true;
  return parent.type === "generic_type" && parent.parent?.type === "scoped_type_identifier";
}

function toReference(node: Node): JavaTypeReference | null {
  switch (node.type) {
    case "type_identifier":
    case "scoped_type_identifier": {
      if (isInnerPartOfType(node) || node.parent?.type === "type_parameter") return null;
      const name = typeName(node);
      if (!name || name === "var") return null;
      if (!name.includes(".") && isTypeParameter(node, name)) return null;
      return { name, line: line(node), kind: referenceKind(node), weak: false };
    }
    case "marker_annotation":
    case "annotation": {
      const name = node.childForFieldName("name");
      return name ? { name: compact(name.text), line: line(node), kind: "annotation", weak: false } : null;
    }
    case "method_invocation":
    case "field_access":
    case "method_reference": {
      const target = node.type === "method_reference" ? node.namedChildren[0] : node.childForFieldName("object");
      if (target?.type !== "identifier" || !STARTS_UPPERCASE.test(target.text)) return null;
      return { name: target.text, line: line(target), kind: "uses", weak: true };
    }
    default:
      return null;
  }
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
    const references: JavaTypeReference[] = [];
    for (const node of decl.descendantsOfType(REFERENCE_NODES)) {
      const ref = toReference(node);
      if (ref) references.push(ref);
    }
    types.push({ name, kind: TYPE_DECLARATIONS[decl.type]!, line: line(nameNode), nestedTypes, references });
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
