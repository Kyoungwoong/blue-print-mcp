// Name patterns of blueprint.yml (ADR-0003, made exact in ADR-0009). Language-neutral: a namespace
// is a "."-separated name, a type name is a simple name, a path is "/"-separated.

const SEGMENT = /^[\p{L}\p{N}_$*]+$/u;
const ANY = Symbol("any segments");
type Token = typeof ANY | RegExp;

const escape = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
const glob = (text: string, star: string) => new RegExp(`^${text.split("*").map(escape).join(star)}$`, "u");

/** Why `pattern` is not a valid namespace pattern, or undefined if it is. */
export function namespacePatternError(pattern: string): string | undefined {
  if (pattern === "") return "is empty";
  if (/\s/.test(pattern)) return "contains whitespace";
  for (const part of pattern.split("..")) {
    if (part === "") continue;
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
    if (part !== "") for (const segment of part.split(".")) out.push(glob(segment, "[^.]*"));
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
  return (namespace) => {
    const segments = namespace === "" ? [] : namespace.split(".");
    const memo = new Map<number, boolean>();
    const match = (t: number, s: number): boolean => {
      const key = t * (segments.length + 1) + s;
      const known = memo.get(key);
      if (known !== undefined) return known;
      let result: boolean;
      const token = toks[t];
      if (token === undefined) result = s === segments.length;
      else if (token === ANY) result = match(t + 1, s) || (s < segments.length && match(t, s + 1));
      else result = s < segments.length && token.test(segments[s]!) && match(t + 1, s + 1);
      memo.set(key, result);
      return result;
    };
    return match(0, 0);
  };
}

/** A simple-name glob: `*` matches any characters ("*RepositoryImpl"). */
export function nameMatcher(pattern: string): (name: string) => boolean {
  const re = glob(pattern, ".*");
  return (name) => re.test(name);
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
    .map((s) => (s === "**" ? ANY : glob(s, "[^/]*")));
  return (path) => {
    const segments = path.split("/").filter((s) => s !== "" && s !== ".");
    const match = (t: number, s: number): boolean => {
      const token = toks[t];
      if (token === undefined) return s === segments.length;
      if (token === ANY) return match(t + 1, s) || (s < segments.length && match(t, s + 1));
      return s < segments.length && token.test(segments[s]!) && match(t + 1, s + 1);
    };
    return match(0, 0);
  };
}
