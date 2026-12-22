// The Java side of the analysis cache (ADR-0017): what a file's facts are keyed by, the stored form
// of the facts, and the fingerprint of everything that produces them. Reading and writing the cache
// file is the project side's job (src/cache.ts); this module touches no cache file.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { EXTRACT_MODULE, type JavaFileFacts, type JavaTopLevelType } from "./extract.ts";
import { grammarBytes, PARSER_MODULE } from "./parser.ts";

/** Facts by content hash. Facts handed out are read-only: the analysis never changes them, and a store may hand the same object out again. */
export interface FactsStore {
  get(hash: string): JavaFileFacts | undefined;
  put(hash: string, facts: JavaFileFacts): void;
}

/** A store that only lives in memory: one run's sharing (ADR-0017 6a), or a server's facts when the disk cache is off. */
export class MemoryFactsStore implements FactsStore {
  readonly #facts = new Map<string, JavaFileFacts>();
  get(hash: string): JavaFileFacts | undefined {
    return this.#facts.get(hash);
  }
  put(hash: string, facts: JavaFileFacts): void {
    this.#facts.set(hash, facts);
  }
}

/** The key of a file's facts: the SHA-1 of its content as read (UTF-8). It tells equal contents apart, it is no security measure. */
export function contentHash(content: string): string {
  return createHash("sha1").update(content, "utf8").digest("hex");
}

/** Facts as JSON can hold them: nestedTypes, a Set in memory, is stored as an array of names. */
export function storedFacts(facts: JavaFileFacts): unknown {
  return { ...facts, types: facts.types.map((t) => ({ ...t, nestedTypes: [...t.nestedTypes] })) };
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function restoredType(value: unknown): JavaTopLevelType | undefined {
  if (!isObject(value)) return undefined;
  const { name, kind, line, nestedTypes, references, declarations } = value;
  if (typeof name !== "string" || typeof kind !== "string" || typeof line !== "number") return undefined;
  if (!Array.isArray(nestedTypes) || !nestedTypes.every((n) => typeof n === "string")) return undefined;
  if (!Array.isArray(references) || !Array.isArray(declarations)) return undefined;
  return { ...(value as unknown as JavaTopLevelType), nestedTypes: new Set(nestedTypes as string[]) };
}

/**
 * Stored facts back to facts, or undefined when the value does not have their shape. The cache file
 * is written by this code, not by people, so the check is shallow: enough to drop an entry from a
 * damaged or foreign file, not a validation of every reference.
 */
export function restoredFacts(value: unknown): JavaFileFacts | undefined {
  if (!isObject(value)) return undefined;
  const { packageName, imports, types, hasError, errorLine } = value;
  if (typeof packageName !== "string" || !Array.isArray(imports) || !Array.isArray(types) || typeof hasError !== "boolean") return undefined;
  if (errorLine !== undefined && typeof errorLine !== "number") return undefined;
  const restored: JavaTopLevelType[] = [];
  for (const t of types) {
    const type = restoredType(t);
    if (!type) return undefined;
    restored.push(type);
  }
  return { ...(value as unknown as JavaFileFacts), types: restored };
}

/** This module's own file: it defines the stored form, so it is part of the fingerprint too. */
const FACTS_STORE_MODULE = import.meta.url;

/** The installed web-tree-sitter: its version, else a hash of its runtime files, else undefined. */
function runtimeIdentity(): string | undefined {
  let entry: URL;
  try {
    entry = new URL(import.meta.resolve("web-tree-sitter"));
  } catch {
    return undefined;
  }
  // The package does not export its package.json; it sits next to the entry module.
  try {
    const pkg: unknown = JSON.parse(readFileSync(new URL("./package.json", entry), "utf8"));
    if (isObject(pkg) && pkg.name === "web-tree-sitter" && typeof pkg.version === "string" && pkg.version !== "") return `version ${pkg.version}`;
  } catch {
    // fall through to the files themselves
  }
  try {
    const hash = createHash("sha1").update(readFileSync(entry)).update(readFileSync(new URL(import.meta.resolve("web-tree-sitter/web-tree-sitter.wasm"))));
    return `files ${hash.digest("hex")}`;
  } catch {
    return undefined;
  }
}

let fingerprint: { value: string | undefined } | undefined;

/**
 * What the facts depend on besides a file's content (ADR-0017 3b): the grammar, the parser
 * runtime, and the modules that parse, extract and store them. Computed once per process from the
 * files this process loaded. Undefined when it cannot be made whole: then no disk cache is used.
 */
export function factsFingerprint(): string | undefined {
  fingerprint ??= { value: computeFingerprint() };
  return fingerprint.value;
}

function computeFingerprint(): string | undefined {
  const runtime = runtimeIdentity();
  if (runtime === undefined) return undefined;
  try {
    const hash = createHash("sha1");
    const part = (label: string, data: Uint8Array | string) => {
      const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      hash.update(`${label} ${bytes.length}\n`).update(bytes);
    };
    part("grammar", grammarBytes());
    part("runtime", runtime);
    for (const [label, url] of [["parser", PARSER_MODULE], ["extract", EXTRACT_MODULE], ["store", FACTS_STORE_MODULE]] as const) {
      part(label, readFileSync(new URL(url)));
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}
