// The analysis cache on disk (ADR-0017): every file's facts by content hash, in one JSON file under
// the analysis root's .blueprint/cache/, which ignores itself in git. Only the adapters' entry
// points open it; the library analyzes without it unless given a store. A cache that cannot be read
// starts empty, and one that cannot be written leaves the analysis as it was: it is never an error,
// and the process does not try to write it again.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JavaFileFacts } from "./lang/java/extract.ts";
import { factsFingerprint, type FactsStore, restoredFacts, storedFacts } from "./lang/java/facts-store.ts";

/** The cache directory, relative to the analysis root. */
export const CACHE_DIR = ".blueprint/cache";
export const CACHE_FILE = "java-facts.json";
/** The layout of the cache file. The facts' own form is covered by the fingerprint. */
export const CACHE_FORMAT = 1;
/** Entries not used for longer than this are dropped when the file is written. */
export const CACHE_KEEP_DAYS = 7;
/** BLUEPRINT_CACHE=off: no disk cache (the sharing within a run and a server's memory stay). */
export const CACHE_ENV = "BLUEPRINT_CACHE";

/** A facts store the adapters save after each analysis. */
export interface AnalysisCache extends FactsStore {
  /** Writes what changed since the last save, when there is a disk file to write. Never throws. */
  save(): void;
}

interface Entry {
  /** The day it was last used, YYYY-MM-DD. */
  used: string;
  facts?: JavaFileFacts;
  /** As read from the file, until it is used. */
  stored?: unknown;
}

export interface CacheOptions {
  /** Today, YYYY-MM-DD (UTC). Injected by tests. */
  today?: () => string;
  /** Called when the cache file cannot be written; the analysis goes on without it. */
  onWriteError?: (error: unknown) => void;
  /** The fingerprint to compare with the file's. Defaults to the Java facts fingerprint. Injected by tests. */
  fingerprint?: string;
}

const utcToday = () => new Date().toISOString().slice(0, 10);
const DAY_MS = 24 * 60 * 60 * 1000;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** The entries of the cache file at `path`, when it is readable and made with the same format and fingerprint. */
function readEntries(path: string, fingerprint: string): Map<string, Entry> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  if (!isObject(value) || value.format !== CACHE_FORMAT || value.fingerprint !== fingerprint || !isObject(value.entries)) return undefined;
  const entries = new Map<string, Entry>();
  for (const [hash, entry] of Object.entries(value.entries)) {
    if (isObject(entry) && typeof entry.used === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry.used)) entries.set(hash, { used: entry.used, stored: entry.facts });
  }
  return entries;
}

/** A temporary file older than this was left by a process that died before renaming it. */
const STALE_TEMP_MS = 60 * 60 * 1000;

/**
 * The cache of one analysis root, kept in memory between saves (a server keeps it for its life,
 * ADR-0017 7a), and on disk when it has a fingerprint. In memory as on disk, entries unused for
 * more than CACHE_KEEP_DAYS days are dropped at each save, so a long-lived server does not keep
 * every version of every file it ever saw.
 */
export class ProjectAnalysisCache implements AnalysisCache {
  readonly #dir: string;
  readonly #file: string;
  readonly #fingerprint: string | undefined;
  readonly #today: () => string;
  readonly #onWriteError: ((error: unknown) => void) | undefined;
  /** False without a fingerprint, and from the first failed write on: this process stops writing. */
  #disk: boolean;
  #entries: Map<string, Entry> | undefined;
  #changed = false;

  /** Without a fingerprint, the cache lives in memory only and never touches the disk. */
  constructor(root: string, fingerprint: string | undefined, options: CacheOptions = {}) {
    this.#dir = join(root, ...CACHE_DIR.split("/"));
    this.#file = join(this.#dir, CACHE_FILE);
    this.#fingerprint = fingerprint;
    this.#disk = fingerprint !== undefined;
    this.#today = options.today ?? utcToday;
    this.#onWriteError = options.onWriteError;
  }

  /** Read on first use only: later analyses in the same process use what is in memory. */
  #load(): Map<string, Entry> {
    if (!this.#entries) {
      this.#entries = (this.#disk ? readEntries(this.#file, this.#fingerprint!) : undefined) ?? new Map();
    }
    return this.#entries;
  }

  get(hash: string): JavaFileFacts | undefined {
    const entries = this.#load();
    const entry = entries.get(hash);
    if (!entry) return undefined;
    if (!entry.facts) {
      const facts = restoredFacts(entry.stored);
      if (!facts) {
        // not the shape of facts: dropped, and parsed again by the caller
        entries.delete(hash);
        this.#changed = true;
        return undefined;
      }
      entry.facts = facts;
      entry.stored = undefined;
    }
    const today = this.#today();
    if (entry.used !== today) {
      entry.used = today;
      this.#changed = true;
    }
    return entry.facts;
  }

  put(hash: string, facts: JavaFileFacts): void {
    this.#load().set(hash, { used: this.#today(), facts });
    this.#changed = true;
  }

  #prune(entries: Map<string, Entry>): void {
    const oldest = Date.parse(this.#today()) - CACHE_KEEP_DAYS * DAY_MS;
    for (const [hash, entry] of entries) {
      if (Date.parse(entry.used) < oldest) entries.delete(hash);
    }
  }

  save(): void {
    const entries = this.#entries;
    if (!this.#changed || !entries) return;
    this.#changed = false;
    if (!this.#disk) {
      this.#prune(entries);
      return;
    }
    try {
      // The directory first: where it cannot be made, nothing else is worth doing.
      mkdirSync(this.#dir, { recursive: true });
      const ignore = join(this.#dir, ".gitignore");
      if (!existsSync(ignore)) writeFileSync(ignore, "*\n", "utf8");
      // Another process (the hook, a server) may have written since this one read: keep its entries.
      for (const [hash, entry] of readEntries(this.#file, this.#fingerprint!) ?? []) {
        const mine = entries.get(hash);
        if (!mine) entries.set(hash, entry);
        else if (entry.used > mine.used) mine.used = entry.used;
      }
      this.#prune(entries);
      const stored: Record<string, { used: string; facts: unknown }> = {};
      for (const [hash, entry] of entries) stored[hash] = { used: entry.used, facts: entry.facts ? storedFacts(entry.facts) : entry.stored };
      const text = JSON.stringify({ format: CACHE_FORMAT, fingerprint: this.#fingerprint, entries: stored });
      // Written aside and renamed, so a reader never sees half a file; the name is this process's own.
      const temp = join(this.#dir, `${CACHE_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
      try {
        writeFileSync(temp, text, "utf8");
        renameSync(temp, this.#file);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
    } catch (error) {
      // A read-only checkout fails the same way every time: this process stops trying (a server
      // would otherwise merge and serialize the whole cache on every call), and keeps its facts in
      // memory. A process started later tries again.
      this.#disk = false;
      this.#prune(entries);
      this.#onWriteError?.(error);
      return;
    }
    this.#removeStaleTemps();
  }

  /** Temporary files of processes that died between writing and renaming. Best effort. */
  #removeStaleTemps(): void {
    try {
      const now = Date.now();
      for (const name of readdirSync(this.#dir)) {
        if (!name.startsWith(`${CACHE_FILE}.`) || !name.endsWith(".tmp")) continue;
        const path = join(this.#dir, name);
        if (now - statSync(path).mtimeMs > STALE_TEMP_MS) rmSync(path, { force: true });
      }
    } catch {
      // another process removed or renamed it first, or the directory cannot be listed
    }
  }
}

/** Whether the environment turns the disk cache off. */
export function diskCacheDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CACHE_ENV]?.trim().toLowerCase() === "off";
}

/**
 * The cache an adapter's entry point uses for `root`: on disk, or only in memory when
 * BLUEPRINT_CACHE=off or when the fingerprint cannot be made whole.
 */
export function openAnalysisCache(root: string, options: CacheOptions & { env?: NodeJS.ProcessEnv } = {}): AnalysisCache {
  const fingerprint = diskCacheDisabled(options.env) ? undefined : (options.fingerprint ?? factsFingerprint());
  return new ProjectAnalysisCache(root, fingerprint, options);
}
