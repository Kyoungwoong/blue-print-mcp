// Name patterns of blueprint.yml (ADR-0003, made exact in ADR-0009). Language-neutral: a namespace
// is a "."-separated name, a type name is a simple name, a path is "/"-separated.

const SEGMENT = /^[\p{L}\p{N}_$*]+$/u;
const ANY = Symbol("any segments");
type Token = typeof ANY | ((text: string) => boolean);

/**
 * `*` matches any characters. Linear: each fixed part is found leftmost after the previous one,
 * which is enough for `*`-only globs, so no pattern can make matching blow up.
 */
function wildcard(pattern: string): (text: string) => boolean {
  const parts = pattern.split("*");
  if (parts.length === 1) return (text) => text === pattern;
  const first = parts[0]!;
  const last = parts.at(-1)!;
  const middle = parts.slice(1, -1).filter((p) => p !== "");
  return (text) => {
    if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last)) return false;
    const end = text.length - last.length;
    let pos = first.length;
    for (const part of middle) {
      const at = text.indexOf(part, pos);
      if (at < 0 || at + part.length > end) return false;
      pos = at + part.length;
    }
    return true;
  };
}

/** Tokens against segments, memoized: `ANY` tokens cannot make it exponential. */
function matchTokens(toks: readonly Token[], segments: readonly string[]): boolean {
  const memo = new Map<number, boolean>();
  const match = (t: number, s: number): boolean => {
    const key = t * (segments.length + 1) + s;
    const known = memo.get(key);
    if (known !== undefined) return known;
    const token = toks[t];
    let result: boolean;
    if (token === undefined) result = s === segments.length;
    else if (token === ANY) result = match(t + 1, s) || (s < segments.length && match(t, s + 1));
    else result = s < segments.length && token(segments[s]!) && match(t + 1, s + 1);
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

/** Why `pattern` is not a valid namespace pattern, or undefined if it is. */
export function namespacePatternError(pattern: string): string | undefined {
  if (pattern === "") return "is empty";
  if (/\s/.test(pattern)) return "contains whitespace";
  const parts = pattern.split("..");
  for (const [i, part] of parts.entries()) {
    if (part === "") {
      // Only the ends may be empty: an empty part in the middle is "...." (".." twice).
      if (i > 0 && i < parts.length - 1) return 'has an empty segment (use ".." for any segments, "." between names)';
      continue;
    }
    for (const segment of part.split(".")) {
      if (segment === "") return 'has an empty segment (use ".." for any segments, "." between names)';
      if (!SEGMENT.test(segment)) return `has an invalid segment "${segment}"`;
    }
  }
  return undefined;
}

function tokens(pattern: string): Token[] {
  const out: Token[] = [];
  const parts = pattern.split("..");
  parts.forEach((part, i) => {
    if (i > 0 && out.at(-1) !== ANY) out.push(ANY);
    if (part !== "") for (const segment of part.split(".")) out.push(wildcard(segment));
  });
  return out;
}

/**
 * A namespace pattern: "."-separated segments where `*` matches within one segment and ".."
 * matches any number of segments, zero included ("..service..", "com.x.order..", "com.x.*.api").
 * Throws on an invalid pattern; validate with namespacePatternError first.
 */
export function namespaceMatcher(pattern: string): (namespace: string) => boolean {
  const error = namespacePatternError(pattern);
  if (error) throw new Error(`namespace pattern "${pattern}" ${error}`);
  const toks = tokens(pattern);
  return (namespace) => matchTokens(toks, namespace === "" ? [] : namespace.split("."));
}

/** A simple-name glob: `*` matches any characters ("*RepositoryImpl"). */
export function nameMatcher(pattern: string): (name: string) => boolean {
  return wildcard(pattern);
}

/** Why `pattern` is not a valid simple-name glob, or undefined if it is. */
export function namePatternError(pattern: string): string | undefined {
  if (pattern === "") return "is empty";
  if (/[\s.]/.test(pattern)) return "must be a simple name glob (no dots or whitespace)";
  return undefined;
}

/** Why `pattern` is not a valid path glob, or undefined if it is. */
export function pathPatternError(pattern: string): string | undefined {
  if (pattern === "") return "is empty";
  if (pattern.includes("\\")) return 'must use "/" as the separator';
  if (pattern.startsWith("/") || /^[A-Za-z]:/.test(pattern)) return "must be relative to the project root";
  if (pattern.split("/").some((s) => s === "..")) return 'must not contain ".."';
  return undefined;
}

// A path glob relative to the project root: "/"-separated segments where `*` matches within one
// segment and `**` matches any number of segments ("src/main/java", "*/src/main/java", "**/generated/**").
export function pathMatcher(pattern: string): (path: string) => boolean {
  const toks: Token[] = pattern
    .split("/")
    .filter((s) => s !== "" && s !== ".")
    .map((s) => (s === "**" ? ANY : wildcard(s)));
  return (path) => matchTokens(toks, path.split("/").filter((s) => s !== "" && s !== "."));
}
