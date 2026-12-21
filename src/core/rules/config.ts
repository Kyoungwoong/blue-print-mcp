// blueprint.yml: parsing and validation (ADR-0003, ADR-0009). Every problem is collected with its
// line and key path, so whoever edits the file (often an agent) can fix them all in one pass.
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, type Node, type YAMLMap } from "yaml";
import { namePatternError, namespacePatternError, pathPatternError } from "./pattern.ts";

export type Severity = "error" | "warning" | "off";
export type CycleLevel = "class" | "package" | "module";

export interface Selector {
  packages: string[];
  annotations: string[];
  classNames: string[];
}

export interface NamedSelector {
  name: string;
  selector: Selector;
  line: number;
}

/** One end of a `forbidden` rule. */
export type Endpoint = { layer: string } | { module: string } | { selector: Selector };

interface RuleBase {
  id: string;
  severity: Severity;
  reason?: string;
  line: number;
}
export interface LayersRule extends RuleBase {
  type: "layers";
  allow: Map<string, string[]>;
}
export interface ModulesRule extends RuleBase {
  type: "modules";
  allow: Map<string, string[]>;
  /** Empty: every package of a module is open to the modules allowed to use it. */
  expose: string[];
}
export interface ForbiddenRule extends RuleBase {
  type: "forbidden";
  from: Endpoint;
  to: Endpoint;
}
export interface NoCyclesRule extends RuleBase {
  type: "no-cycles";
  level: CycleLevel;
}
export type Rule = LayersRule | ModulesRule | ForbiddenRule | NoCyclesRule;

export interface IgnoreEntry {
  rule: string;
  from?: string;
  to?: string;
  reason: string;
  line: number;
}

export interface Blueprint {
  version: 1;
  project: {
    sourceRoots: string[];
    basePackage?: string;
    exclude: string[];
    /** Set when neither sourceRoots nor exclude is written, so the default exclude applies (ADR-0012). */
    excludeIsDefault?: true;
  };
  layers: NamedSelector[];
  modules: NamedSelector[];
  unassigned: Severity;
  rules: Rule[];
  ignore: IgnoreEntry[];
}

export interface ConfigProblem {
  /** 1-based line in the rule file; absent when the problem has no single place. */
  line?: number;
  /** Key path such as `rules[0].allow`; "" for the whole file. */
  path: string;
  message: string;
}

export type BlueprintResult = { ok: true; blueprint: Blueprint } | { ok: false; problems: ConfigProblem[] };

export const UNASSIGNED_RULE = "unassigned-class";
/** Main sources at any depth: the root of a single module or of modules below it (ADR-0012). */
export const DEFAULT_SOURCE_ROOTS: readonly string[] = ["**/src/main/java"];
/**
 * Test sources (and the projects kept in test resources) and Gradle build logic. Applies only with
 * the default sourceRoots: roots the user wrote are analyzed whole (ADR-0012).
 */
export const DEFAULT_EXCLUDE: readonly string[] = ["**/src/test/**", "buildSrc/**"];

const SEVERITIES: readonly Severity[] = ["error", "warning", "off"];
const RULE_TYPES = ["layers", "modules", "forbidden", "no-cycles"] as const;
const LEVELS: readonly CycleLevel[] = ["class", "package", "module"];
const SELECTOR_KEYS = ["packages", "annotations", "classNames"] as const;
const QUALIFIED_NAME = /^[\p{L}\p{N}_$]+(\.[\p{L}\p{N}_$]+)*$/u;

const useDefaultExclude = (project: Blueprint["project"]) => {
  project.exclude = [...DEFAULT_EXCLUDE];
  project.excludeIsDefault = true;
};

const list = (values: readonly string[]) => values.map((v) => `"${v}"`).join(", ");

class Reader {
  readonly problems: ConfigProblem[] = [];
  /** Source offset of each problem, to list them in file order. */
  readonly offsets = new Map<ConfigProblem, number>();
  readonly #lines: LineCounter;
  constructor(lines: LineCounter) {
    this.#lines = lines;
  }

  lineOf(node: unknown): number | undefined {
    const range = (node as { range?: [number, number, number] } | null)?.range;
    return range ? this.#lines.linePos(range[0]).line : undefined;
  }

  problem(node: unknown, path: string, message: string): void {
    const line = this.lineOf(node);
    const problem: ConfigProblem = line === undefined ? { path, message } : { line, path, message };
    this.problems.push(problem);
    this.offsets.set(problem, (node as { range?: [number] } | null)?.range?.[0] ?? -1);
  }

  /** The pairs of a map, after rejecting keys not in `allowed` (when given). */
  map(node: unknown, path: string, allowed?: readonly string[]): Map<string, { key: Node; value: unknown }> | undefined {
    if (!isMap(node)) {
      this.problem(node, path, "must be a mapping (key: value).");
      return undefined;
    }
    const out = new Map<string, { key: Node; value: unknown }>();
    for (const pair of (node as YAMLMap).items) {
      const key = pair.key as Node;
      if (!isScalar(key) || typeof key.value !== "string") {
        this.problem(key, path, "keys must be plain strings.");
        continue;
      }
      const name = key.value;
      if (allowed && !allowed.includes(name)) {
        this.problem(key, join(path, name), `is not a known key here. Known keys: ${allowed.join(", ")}.`);
        continue;
      }
      out.set(name, { key, value: pair.value });
    }
    return out;
  }

  string(node: unknown, path: string): string | undefined {
    if (isScalar(node) && typeof node.value === "string" && node.value.trim() !== "") return node.value.trim();
    this.problem(node, path, "must be a non-empty string.");
    return undefined;
  }

  strings(node: unknown, path: string, check?: (value: string) => string | undefined): string[] | undefined {
    if (!isSeq(node)) {
      this.problem(node, path, 'must be a list of strings, e.g. ["..service.."].');
      return undefined;
    }
    const out: string[] = [];
    node.items.forEach((item, i) => {
      const value = this.string(item, `${path}[${i}]`);
      if (value === undefined) return;
      const error = check?.(value);
      if (error) this.problem(item, `${path}[${i}]`, `"${value}" ${error}.`);
      else out.push(value);
    });
    return out;
  }

  oneOf<T extends string>(node: unknown, path: string, values: readonly T[]): T | undefined {
    if (isScalar(node) && typeof node.value === "string" && (values as readonly string[]).includes(node.value)) return node.value as T;
    this.problem(node, path, `must be one of ${list(values)}.`);
    return undefined;
  }
}

const join = (path: string, key: string) => (path === "" ? key : `${path}.${key}`);

function selector(r: Reader, node: unknown, path: string): Selector | undefined {
  const fields = r.map(node, path, SELECTOR_KEYS);
  if (!fields) return undefined;
  const out: Selector = { packages: [], annotations: [], classNames: [] };
  const packages = fields.get("packages");
  if (packages) out.packages = r.strings(packages.value, join(path, "packages"), namespacePatternError) ?? [];
  const annotations = fields.get("annotations");
  if (annotations) {
    out.annotations = r.strings(annotations.value, join(path, "annotations"), (v) => (QUALIFIED_NAME.test(v) ? undefined : "must be a name or a qualified name, without @ or wildcards")) ?? [];
  }
  const classNames = fields.get("classNames");
  if (classNames) out.classNames = r.strings(classNames.value, join(path, "classNames"), namePatternError) ?? [];
  if (fields.size === 0) r.problem(node, path, `needs at least one of ${SELECTOR_KEYS.join(", ")}.`);
  else if ([...fields.values()].every(({ value }) => isSeq(value) && value.items.length === 0)) {
    // Only empty lists: the selector would quietly match nothing.
    r.problem(node, path, `needs at least one of ${SELECTOR_KEYS.join(", ")} with a value.`);
  }
  return out;
}

/**
 * The valid selectors, and every name the section declares: a name whose entry was rejected still counts
 * as declared, so references to it do not add "not declared" problems on top of the real one.
 */
function namedSelectors(r: Reader, node: unknown, path: string): { selectors: NamedSelector[]; names: string[] } {
  const entries = r.map(node, path);
  if (!entries) return { selectors: [], names: [] };
  const out: NamedSelector[] = [];
  for (const [name, { key, value }] of entries) {
    if (name === "") {
      r.problem(key, path, "names must not be empty.");
      continue;
    }
    if (/\s/.test(name)) {
      r.problem(key, join(path, name), "names must not contain whitespace.");
      continue;
    }
    const s = selector(r, value, join(path, name));
    if (s) out.push({ name, selector: s, line: r.lineOf(key) ?? 0 });
  }
  // "" stays in: the section did declare something, so rules need not say "no layers are declared".
  return { selectors: out, names: [...entries.keys()] };
}

/** The "(declared: …)" hint after an unknown name; a rejected empty name is not worth listing. */
function declaredHint(declared: readonly string[], what: string): string {
  const shown = declared.filter((name) => name !== "");
  return shown.length > 0 ? ` (declared: ${shown.join(", ")})` : ` (no ${what}s are declared)`;
}

function allowMap(r: Reader, node: unknown, path: string, declared: readonly string[], what: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const entries = r.map(node, path);
  if (!entries) return out;
  const known = (name: string) => declared.includes(name);
  const hint = declaredHint(declared, what);
  for (const [name, { key, value }] of entries) {
    if (!known(name)) r.problem(key, join(path, name), `"${name}" is not a declared ${what}${hint}.`);
    const targets = r.strings(value, join(path, name)) ?? [];
    if (isSeq(value)) {
      targets.forEach((t, i) => {
        if (!known(t)) r.problem(value.items[i], `${join(path, name)}[${i}]`, `"${t}" is not a declared ${what}${hint}.`);
      });
    }
    out.set(name, targets);
  }
  return out;
}

function endpoint(r: Reader, node: unknown, path: string, layers: readonly string[], modules: readonly string[]): Endpoint | undefined {
  const fields = r.map(node, path, ["layer", "module", ...SELECTOR_KEYS]);
  if (!fields) return undefined;
  const forms = [fields.has("layer"), fields.has("module"), SELECTOR_KEYS.some((k) => fields.has(k))].filter(Boolean).length;
  if (forms !== 1) {
    r.problem(node, path, "must be exactly one of: layer: <name>, module: <name>, or a selector (packages, annotations, classNames).");
    return undefined;
  }
  for (const [kind, declared] of [["layer", layers], ["module", modules]] as const) {
    const entry = fields.get(kind);
    if (!entry) continue;
    const name = r.string(entry.value, join(path, kind));
    if (name === undefined) return undefined;
    if (!declared.includes(name)) {
      r.problem(entry.value, join(path, kind), `"${name}" is not a declared ${kind}${declaredHint(declared, kind)}.`);
    }
    return kind === "layer" ? { layer: name } : { module: name };
  }
  const s = selector(r, node, path);
  return s ? { selector: s } : undefined;
}

function rules(r: Reader, node: unknown, layers: readonly string[], modules: readonly string[]): { rules: Rule[]; ids: string[]; cycleIds: string[] } {
  const cycleIds: string[] = [];
  const out: Rule[] = [];
  const seen = new Map<string, number>();
  if (!isSeq(node)) {
    r.problem(node, "rules", "must be a list of rules.");
    return { rules: out, ids: [], cycleIds };
  }
  node.items.forEach((item, i) => {
    const path = `rules[${i}]`;
    const fields = r.map(item, path, ["id", "type", "severity", "reason", "allow", "expose", "from", "to", "level"]);
    if (!fields) return;
    const id = fields.has("id") ? r.string(fields.get("id")!.value, join(path, "id")) : (r.problem(item, path, "needs an id."), undefined);
    const type = fields.has("type") ? r.oneOf(fields.get("type")!.value, join(path, "type"), RULE_TYPES) : (r.problem(item, path, `needs a type (${RULE_TYPES.join(", ")}).`), undefined);
    const severity = fields.has("severity") ? r.oneOf(fields.get("severity")!.value, join(path, "severity"), SEVERITIES) : "error";
    const reason = fields.has("reason") ? r.string(fields.get("reason")!.value, join(path, "reason")) : undefined;
    if (id !== undefined) {
      if (id === UNASSIGNED_RULE) r.problem(fields.get("id")!.value, join(path, "id"), `"${UNASSIGNED_RULE}" is reserved for classes no layer or module matches.`);
      else if (/\s/.test(id)) r.problem(fields.get("id")!.value, join(path, "id"), "must not contain whitespace.");
      if (seen.has(id)) r.problem(fields.get("id")!.value, join(path, "id"), `"${id}" is already the id of rules[${seen.get(id)}].`);
      else seen.set(id, i);
    }
    if (type === undefined) return;
    if (type === "no-cycles" && id !== undefined) cycleIds.push(id);
    // A bad id or severity is already reported; the body is still checked, but the rule is not kept.
    const keep = (rule: Rule) => {
      if (id !== undefined && severity !== undefined) out.push(rule);
    };

    const allowed: Record<(typeof RULE_TYPES)[number], readonly string[]> = {
      layers: ["allow"],
      modules: ["allow", "expose"],
      forbidden: ["from", "to"],
      "no-cycles": ["level"],
    };
    for (const [name, { key }] of fields) {
      if (["id", "type", "severity", "reason"].includes(name) || allowed[type].includes(name)) continue;
      r.problem(key, join(path, name), `is not a key of a ${type} rule. Keys: id, type, severity, reason, ${allowed[type].join(", ")}.`);
    }
    const base = { id: id ?? "", severity: severity ?? "error", line: r.lineOf(item) ?? 0, ...(reason !== undefined ? { reason } : {}) };
    const need = (name: string) => {
      const entry = fields.get(name);
      if (!entry) r.problem(item, path, `a ${type} rule needs ${name}.`);
      return entry?.value;
    };
    switch (type) {
      case "layers": {
        if (layers.length === 0) r.problem(fields.get("type")!.value, join(path, "type"), "a layers rule needs layers to be declared.");
        const allow = need("allow");
        if (allow !== undefined) keep({ ...base, type, allow: allowMap(r, allow, join(path, "allow"), layers, "layer") });
        return;
      }
      case "modules": {
        if (modules.length === 0) r.problem(fields.get("type")!.value, join(path, "type"), "a modules rule needs modules to be declared.");
        const allow = need("allow");
        const expose = fields.get("expose");
        const exposed = expose ? (r.strings(expose.value, join(path, "expose"), namespacePatternError) ?? []) : [];
        if (allow !== undefined) keep({ ...base, type, allow: allowMap(r, allow, join(path, "allow"), modules, "module"), expose: exposed });
        return;
      }
      case "forbidden": {
        const from = need("from");
        const to = need("to");
        const f = from === undefined ? undefined : endpoint(r, from, join(path, "from"), layers, modules);
        const t = to === undefined ? undefined : endpoint(r, to, join(path, "to"), layers, modules);
        if (f && t) keep({ ...base, type, from: f, to: t });
        return;
      }
      case "no-cycles": {
        const level = need("level");
        const l = level === undefined ? undefined : r.oneOf(level, join(path, "level"), LEVELS);
        if (l === "module" && modules.length === 0) r.problem(level, join(path, "level"), "module-level cycles need modules to be declared.");
        if (l) keep({ ...base, type, level: l });
        return;
      }
    }
  });
  return { rules: out, ids: [...seen.keys()], cycleIds };
}

function ignores(r: Reader, node: unknown, ruleIds: readonly string[], cycleRuleIds: readonly string[]): IgnoreEntry[] {
  if (!isSeq(node)) {
    r.problem(node, "ignore", "must be a list of exceptions.");
    return [];
  }
  const out: IgnoreEntry[] = [];
  node.items.forEach((item, i) => {
    const path = `ignore[${i}]`;
    const fields = r.map(item, path, ["rule", "from", "to", "reason"]);
    if (!fields) return;
    const rule = fields.has("rule") ? r.string(fields.get("rule")!.value, join(path, "rule")) : (r.problem(item, path, "needs the rule it applies to."), undefined);
    if (rule !== undefined && rule !== UNASSIGNED_RULE && !ruleIds.includes(rule)) {
      r.problem(fields.get("rule")!.value, join(path, "rule"), `"${rule}" is not a rule id (rules: ${[...ruleIds, UNASSIGNED_RULE].join(", ")}).`);
    }
    const reason = fields.has("reason") ? r.string(fields.get("reason")!.value, join(path, "reason")) : (r.problem(item, path, "needs a reason: an exception must say why it exists."), undefined);
    const pattern = (name: "from" | "to") => {
      const entry = fields.get(name);
      if (!entry) return undefined;
      const value = r.string(entry.value, join(path, name));
      if (value === undefined) return undefined;
      const error = namespacePatternError(value);
      if (error) r.problem(entry.value, join(path, name), `"${value}" ${error}.`);
      return error ? undefined : value;
    };
    const from = pattern("from");
    const to = pattern("to");
    // A side whose pattern was rejected is already reported; judging "matches everything" without it would mislead.
    const patternRejected = (["from", "to"] as const).some((name) => fields.has(name) && (name === "from" ? from : to) === undefined);
    const noTarget = rule !== undefined && (rule === UNASSIGNED_RULE || cycleRuleIds.includes(rule));
    if (fields.has("to") && noTarget) {
      const what = rule === UNASSIGNED_RULE ? "an unassigned class has no target" : "a cycle has no target";
      r.problem(fields.get("to")!.key, join(path, "to"), `cannot be used here: ${what}; match it with from only.`);
    }
    if (!fields.has("from") && !fields.has("to")) r.problem(item, path, "needs from or to (a package pattern) saying which part of the rule it silences.");
    // ".." is a valid pattern, and narrow on one side is fine; ".." on every given side silences the whole rule.
    // `to` on a rule without targets is already rejected above; it does not widen the exception.
    const given = [from, noTarget ? undefined : to].filter((v) => v !== undefined);
    if (!patternRejected && given.length > 0 && given.every((v) => v === "..")) {
      r.problem(
        item,
        path,
        noTarget
          ? "matches everything the rule reports; narrow from to the packages the exception is for."
          : "matches every dependency of the rule; narrow from or to to the packages the exception is for.",
      );
      return;
    }
    if (rule === undefined || reason === undefined || (from === undefined && to === undefined)) return;
    out.push({ rule, reason, line: r.lineOf(item) ?? 0, ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) });
  });
  return out;
}

/** Parse and validate the text of a blueprint.yml. */
export function parseBlueprint(text: string): BlueprintResult {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false });
  const r = new Reader(lines);
  for (const error of doc.errors) {
    const message = error.code === "MULTIPLE_DOCS" ? "must hold one YAML document (remove the extra ---)." : error.message.split("\n")[0]!;
    r.problems.push({ line: lines.linePos(error.pos[0]).line, path: "", message });
  }
  if (r.problems.length > 0) return { ok: false, problems: r.problems };

  let alias = false;
  const visit = (node: unknown): void => {
    if (isAlias(node)) {
      if (!alias) r.problem(node, "", "anchors and aliases (*name) are not supported; write the values out.");
      alias = true;
    } else if (isMap(node)) for (const p of node.items) visit(p.value);
    else if (isSeq(node)) for (const item of node.items) visit(item);
  };
  visit(doc.contents);
  if (alias) return { ok: false, problems: r.problems };

  if (doc.contents === null) return { ok: false, problems: [{ path: "", message: "is empty; it needs at least version: 1 and some layers or modules with rules." }] };
  const top = r.map(doc.contents, "", ["version", "project", "layers", "modules", "unassigned", "rules", "ignore"]);
  if (!top) return { ok: false, problems: r.problems };

  const version = top.get("version");
  if (!version) r.problem(doc.contents, "", "needs version: 1.");
  else if (!isScalar(version.value) || version.value.value !== 1) r.problem(version.value, "version", "must be 1.");

  const project: Blueprint["project"] = { sourceRoots: [...DEFAULT_SOURCE_ROOTS], exclude: [] };
  const projectNode = top.get("project");
  if (!projectNode) useDefaultExclude(project);
  else {
    const fields = r.map(projectNode.value, "project", ["sourceRoots", "basePackage", "exclude"]);
    const roots = fields?.get("sourceRoots");
    if (roots) {
      project.sourceRoots = r.strings(roots.value, "project.sourceRoots", pathPatternError) ?? [];
      if (isSeq(roots.value) && roots.value.items.length === 0) r.problem(roots.value, "project.sourceRoots", "must name at least one directory.");
    }
    const exclude = fields?.get("exclude");
    if (exclude) project.exclude = r.strings(exclude.value, "project.exclude", pathPatternError) ?? [];
    if (!roots && !exclude) useDefaultExclude(project);
    const base = fields?.get("basePackage");
    if (base) {
      const value = r.string(base.value, "project.basePackage");
      if (value !== undefined) {
        const error = value.includes("*") || value.includes("..") ? "must be a package name, not a pattern" : namespacePatternError(value);
        if (error) r.problem(base.value, "project.basePackage", `"${value}" ${error}.`);
        else project.basePackage = value;
      }
    }
  }

  const none = { selectors: [], names: [] };
  const layerSection = top.has("layers") ? namedSelectors(r, top.get("layers")!.value, "layers") : none;
  const moduleSection = top.has("modules") ? namedSelectors(r, top.get("modules")!.value, "modules") : none;
  const layers = layerSection.selectors;
  const modules = moduleSection.selectors;

  let unassigned: Severity = "warning";
  const un = top.get("unassigned");
  if (un) {
    const fields = r.map(un.value, "unassigned", ["severity"]);
    const sev = fields?.get("severity");
    if (sev) unassigned = r.oneOf(sev.value, "unassigned.severity", SEVERITIES) ?? "warning";
  }

  const layerNames = layerSection.names;
  const moduleNames = moduleSection.names;
  const declared = top.has("rules") ? rules(r, top.get("rules")!.value, layerNames, moduleNames) : { rules: [], ids: [], cycleIds: [] };
  const ruleList = declared.rules;
  const ignoreList = top.has("ignore") ? ignores(r, top.get("ignore")!.value, declared.ids, declared.cycleIds) : [];
  if (!top.has("rules") && layerNames.length === 0 && moduleNames.length === 0) r.problem(doc.contents, "", "declares nothing to check: add layers or modules and rules.");

  if (r.problems.length > 0) {
    const offset = (p: ConfigProblem) => r.offsets.get(p) ?? -1;
    const sorted = [...r.problems].sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || offset(a) - offset(b));
    return { ok: false, problems: sorted };
  }
  return { ok: true, blueprint: { version: 1, project, layers, modules, unassigned, rules: ruleList, ignore: ignoreList } };
}
