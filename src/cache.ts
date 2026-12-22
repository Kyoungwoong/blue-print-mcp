// The analysis cache on disk (ADR-0017): every file's facts by content hash, in one JSON file under
// the analysis root's .blueprint/cache/, which ignores itself in git. Only the adapters' entry
// points open it; the library analyzes without it unless given a store. A cache that cannot be read
// starts empty, and one that cannot be written leaves the analysis as it was: it is never an error.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JavaFileFacts } from "./lang/java/extract.ts";
import { factsFingerprint, type FactsStore, MemoryFactsStore, restoredFacts, storedFacts } from "./lang/java/facts-store.ts";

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

/** The cache of one analysis root on disk, kept in memory between saves (a server keeps it for its life, ADR-0017 7a). */
export class DiskAnalysisCache implements AnalysisCache {
  readonly #dir: string;
  readonly #file: string;
  readonly #fingerprint: string;
  readonly #today: () => string;
  readonly #onWriteError: ((error: unknown) => void) | undefined;
  #entries: Map<string, Entry> | undefined;
  #changed = false;

  constructor(root: string, fingerprint: string, options: CacheOptions = {}) {
    this.#dir = join(root, ...CACHE_DIR.split("/"));
    this.#file = join(this.#dir, CACHE_FILE);
    this.#fingerprint = fingerprint;
    this.#today = options.today ?? utcToday;
    this.#onWriteError = options.onWriteError;
  }

  /** Read on first use only: later analyses in the same process use what is in memory. */
  #load(): Map<string, Entry> {
    if (!this.#entries) {
      this.#entries = readEntries(this.#file, this.#fingerprint) ?? new Map();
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

  save(): void {
    if (!this.#changed || !this.#entries) return;
    const today = this.#today();
    const oldest = Date.parse(today) - CACHE_KEEP_DAYS * DAY_MS;
    try {
      // Another process (the hook, a server) may have written since this one read: keep its entries.
      const onDisk = readEntries(this.#file, this.#fingerprint);
      for (const [hash, entry] of onDisk ?? []) {
        const mine = this.#entries.get(hash);
        if (!mine) this.#entries.set(hash, entry);
        else if (entry.used > mine.used) mine.used = entry.used;
      }
      for (const [hash, entry] of this.#entries) {
        if (Date.parse(entry.used) < oldest) this.#entries.delete(hash);
      }
      const entries: Record<string, { used: string; facts: unknown }> = {};
      for (const [hash, entry] of this.#entries) entries[hash] = { used: entry.used, facts: entry.facts ? storedFacts(entry.facts) : entry.stored };
      const text = JSON.stringify({ format: CACHE_FORMAT, fingerprint: this.#fingerprint, entries });

      mkdirSync(this.#dir, { recursive: true });
      const ignore = join(this.#dir, ".gitignore");
      if (!existsSync(ignore)) writeFileSync(ignore, "*\n", "utf8");
      // Written aside and renamed, so a reader never sees half a file; the name is this process's own.
      const temp = join(this.#dir, `${CACHE_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
      try {
        writeFileSync(temp, text, "utf8");
        renameSync(temp, this.#file);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
      this.#changed = false;
    } catch (error) {
      this.#onWriteError?.(error);
    }
  }
}

/** Shares facts within a process only. */
class MemoryAnalysisCache extends MemoryFactsStore implements AnalysisCache {
  save(): void {}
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
  if (diskCacheDisabled(options.env)) return new MemoryAnalysisCache();
  const fingerprint = options.fingerprint ?? factsFingerprint();
  return fingerprint === undefined ? new MemoryAnalysisCache() : new DiskAnalysisCache(root, fingerprint, options);
}
