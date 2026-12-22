// Read-only git access for compare_architecture (ADR-0018): which commit a base names, the files of
// that commit and their contents. Knows neither Java nor MCP. Four plumbing commands only
// (rev-parse, merge-base, ls-tree, cat-file), each run without a shell, with lazy fetching off, so
// nothing is fetched or written; no command here touches the working tree or the index.
import { execFile, spawn } from "node:child_process";
import { dirname } from "node:path";

/** Why git could not give a base point; each kind has a fix for the person (ADR-0018). */
export type GitErrorKind =
  | "invalid-base"
  | "no-git"
  | "old-git"
  | "not-repository"
  | "unsafe-repository"
  | "no-head"
  | "unknown-base"
  | "unknown-commit"
  | "shallow"
  | "unrelated"
  | "missing-object"
  | "failed";

export interface GitError {
  kind: GitErrorKind;
  /** What git said, one line, or what was refused. */
  detail: string;
}

export class GitFailure extends Error {
  readonly gitError: GitError;
  constructor(gitError: GitError) {
    super(`${gitError.kind}: ${gitError.detail}`);
    this.gitError = gitError;
  }
}

/** Environment variables that would point git at another repository or other settings (ADR-0018). */
const CLEARED_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_COMMON_DIR",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
];
const CLEARED_PREFIXES = ["GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"];

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (CLEARED_ENV.includes(upper) || CLEARED_PREFIXES.some((p) => upper.startsWith(p))) continue;
    env[key] = value;
  }
  // English output, so failures can be told apart; no prompt can wait for an answer.
  env.LC_ALL = "C";
  env.LANGUAGE = "C";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/** Not the analysis root: a git.exe placed there must not be the one that runs. */
const SAFE_CWD = dirname(process.execPath);
const TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 512 * 1024 * 1024;

const firstLine = (text: string) => text.split(/\r?\n/).find((l) => l.trim() !== "")?.trim() ?? "";

/** The failures every command can have, from what git wrote. Undefined: the caller decides. */
function commonFailure(stderr: string): GitError | undefined {
  if (/unknown option:\s*--no-lazy-fetch/.test(stderr)) return { kind: "old-git", detail: firstLine(stderr) };
  if (/dubious ownership/i.test(stderr)) return { kind: "unsafe-repository", detail: firstLine(stderr) };
  if (/not a git repository/i.test(stderr)) return { kind: "not-repository", detail: firstLine(stderr) };
  return undefined;
}

interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** Runs `git --no-lazy-fetch -C dir args…` and returns its exit code and output; rejects only when git cannot run. */
function run(dir: string, args: readonly string[], input?: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const argv = ["--no-lazy-fetch", "-C", dir, ...args];
    if (input === undefined) {
      execFile("git", argv, { cwd: SAFE_CWD, env: gitEnv(), encoding: "buffer", maxBuffer: MAX_OUTPUT, timeout: TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
        const code = (error as (Error & { code?: unknown; killed?: boolean }) | null)?.code;
        if (error && (error as { killed?: boolean }).killed) {
          return reject(new GitFailure({ kind: "failed", detail: `git ${args[0]} did not finish within ${TIMEOUT_MS / 1000} s` }));
        }
        if (error && code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          return reject(new GitFailure({ kind: "failed", detail: `git ${args[0]} wrote more than ${MAX_OUTPUT / 1024 / 1024} MiB` }));
        }
        if (error && typeof code !== "number") return reject(spawnFailure(error));
        resolve({ code: typeof code === "number" ? code : 0, stdout, stderr: stderr.toString("utf8") });
      });
      return;
    }
    const child = spawn("git", argv, { cwd: SAFE_CWD, env: gitEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, TIMEOUT_MS);
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(spawnFailure(error));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(new GitFailure({ kind: "failed", detail: `git ${args[0]} did not finish within ${TIMEOUT_MS / 1000} s` }));
      if (signal) return reject(new GitFailure({ kind: "failed", detail: `git ${args[0]} was ended by ${signal}` }));
      resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") });
    });
    child.stdin.on("error", () => {}); // a git that exits early closes its stdin; the exit code tells why
    child.stdin.end(input);
  });
}

function spawnFailure(error: Error): GitFailure | Error {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return new GitFailure({ kind: "no-git", detail: "the git command was not found" });
  return error;
}

function fail(result: RunResult, fallback: GitErrorKind = "failed"): never {
  throw new GitFailure(commonFailure(result.stderr) ?? { kind: fallback, detail: firstLine(result.stderr) || `git exited with ${result.code}` });
}

/**
 * A base as the tool takes it: a name git resolves to one commit. Options are refused, not passed
 * on: rev-parse would echo --end-of-options back into its output, which is read by position, so a
 * leading "-" is refused instead (ADR-0018 asked for --end-of-options; the other commands get only
 * commit ids). Ranges ("a..b", "a...b") name several commits and are refused too.
 */
export function baseError(base: string): string | undefined {
  if (base.trim() === "") return "base is empty";
  if (base.startsWith("-")) return "base may not start with \"-\"";
  if (base.includes("..")) return "base must name one commit, not a range";
  if (/[\u0000-\u001f\u007f]/.test(base)) return "base may not contain control characters";
  return undefined;
}

const COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
export const isCommitId = (text: string) => COMMIT_ID.test(text);

export interface ResolvedBase {
  /** The repository's top-level directory, as git writes it. */
  top: string;
  /** The analysis root's path below `top`, "/"-separated with a trailing "/", or "" at the top. */
  prefix: string;
  /** The commit compared with: the merge base of base and HEAD, or the pinned commit. */
  commit: string;
  /** The commit base itself names. */
  baseCommit: string;
  /** How many merge bases there are (1 usually; 0 when a pinned commit's base and HEAD have none now). */
  mergeBases: number;
  /** The merge base now, when a pinned commit is compared with instead and they differ. */
  moved?: string;
}

/**
 * The commit to compare with (ADR-0018 3a): the merge base of `base` and HEAD. A `pinned` commit
 * (a cursor's) is used instead of the merge base when it still exists.
 */
export async function resolveBase(root: string, base: string, pinned?: string): Promise<ResolvedBase> {
  const refused = baseError(base);
  if (refused) throw new GitFailure({ kind: "invalid-base", detail: refused });
  if (pinned !== undefined && !isCommitId(pinned)) throw new GitFailure({ kind: "unknown-commit", detail: "the cursor names no commit" });
  const revs = ["HEAD^{commit}", `${base}^{commit}`, ...(pinned ? [`${pinned}^{commit}`] : [])];
  const parsed = await run(root, ["rev-parse", "--show-toplevel", "--show-prefix", "--is-shallow-repository", ...revs]);
  if (parsed.code !== 0) {
    const common = commonFailure(parsed.stderr);
    if (common) throw new GitFailure(common);
    const said = firstLine(parsed.stderr);
    if (said.includes("'HEAD^{commit}'")) throw new GitFailure({ kind: "no-head", detail: said });
    if (pinned && said.includes(`'${pinned}^{commit}'`)) throw new GitFailure({ kind: "unknown-commit", detail: said });
    if (said.includes(`'${base}^{commit}'`) || /unknown revision|bad revision|needed a single revision|expected commit type|path '.*' (does not exist|exists on disk)/.test(parsed.stderr)) {
      throw new GitFailure({ kind: "unknown-base", detail: said });
    }
    fail(parsed);
  }
  const lines = parsed.stdout.toString("utf8").replace(/\r?\n$/, "").split(/\r?\n/);
  // --show-prefix writes an empty line at the top level, so the lines are taken by position; a
  // revision that names several commits (a..b, a^!) would shift them, so it is refused.
  if (lines.length !== 3 + revs.length || lines.slice(3).some((l) => !isCommitId(l))) {
    throw new GitFailure({ kind: "invalid-base", detail: "base must name one commit, not a range" });
  }
  const [top = "", prefix = "", shallow = "", head = "", baseCommit = "", pinnedCommit = ""] = lines;
  if (!isCommitId(head) || !isCommitId(baseCommit)) throw new GitFailure({ kind: "failed", detail: "git rev-parse gave no commit" });
  if (pinned && !isCommitId(pinnedCommit)) throw new GitFailure({ kind: "failed", detail: "git rev-parse gave no commit" });

  const merged = await run(top, ["merge-base", "--all", head, baseCommit]);
  const bases = merged.stdout.toString("utf8").split(/\r?\n/).filter(isCommitId);
  if (pinned) {
    // The cursor's commit is compared with either way; the merge base now only says whether base moved.
    if (merged.code !== 0 && merged.code !== 1) fail(merged);
    return { top, prefix, commit: pinnedCommit, baseCommit, mergeBases: bases.length, ...(bases[0] !== pinnedCommit ? { moved: bases[0] ?? "none" } : {}) };
  }
  if (merged.code !== 0 || bases.length === 0) {
    if (merged.code !== 1) fail(merged);
    throw new GitFailure({
      kind: shallow.trim() === "true" ? "shallow" : "unrelated",
      detail: `${base} and HEAD have no common ancestor${shallow.trim() === "true" ? " in this shallow clone" : ""}`,
    });
  }
  return { top, prefix, commit: bases[0]!, baseCommit, mergeBases: bases.length };
}

/** A file or other entry of a commit's tree, below the analysis root. */
export interface TreeFile {
  /** Root-relative "/" path. */
  path: string;
  /** "file" for a regular file (100644, 100755), "link" for a symbolic link, "submodule" for a gitlink. */
  kind: "file" | "link" | "submodule";
  object: string;
}

/** Every entry of the commit's tree under the analysis root (ls-tree -r: no directories). */
export async function listTree(resolved: ResolvedBase): Promise<TreeFile[]> {
  const listed = await run(resolved.top, ["ls-tree", "-r", "-z", resolved.commit, "--", resolved.prefix === "" ? "." : resolved.prefix]);
  // The commit is known to exist, so a tree git cannot read is one a partial clone left out.
  if (listed.code !== 0) fail(listed, /not a tree object|could not read/i.test(listed.stderr) ? "missing-object" : "failed");
  const files: TreeFile[] = [];
  for (const record of listed.stdout.toString("utf8").split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const [mode = "", , object = ""] = record.slice(0, tab).split(" ");
    const full = record.slice(tab + 1);
    if (!full.startsWith(resolved.prefix)) continue;
    const path = full.slice(resolved.prefix.length);
    const kind = mode === "100644" || mode === "100755" ? "file" : mode === "120000" ? "link" : mode === "160000" ? "submodule" : undefined;
    if (kind && path !== "") files.push({ path, kind, object });
  }
  return files;
}

/** The contents of these blobs, decoded as the file system reads sources (UTF-8, a leading BOM dropped). */
export async function readBlobs(resolved: ResolvedBase, objects: readonly string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(objects)];
  const contents = new Map<string, string>();
  if (wanted.length === 0) return contents;
  const read = await run(resolved.top, ["cat-file", "--batch"], `${wanted.join("\n")}\n`);
  if (read.code !== 0) fail(read);
  const out = read.stdout;
  const decoder = new TextDecoder("utf-8");
  let at = 0;
  for (const object of wanted) {
    const end = out.indexOf(10, at);
    if (end < 0) throw new GitFailure({ kind: "failed", detail: "git cat-file ended early" });
    const header = out.subarray(at, end).toString("utf8");
    if (header.endsWith(" missing")) throw new GitFailure({ kind: "missing-object", detail: `object ${object} is not in this repository` });
    const [id, type, size] = header.split(" ");
    if (id !== object || type !== "blob" || size === undefined) throw new GitFailure({ kind: "failed", detail: `git cat-file answered ${header}` });
    const start = end + 1;
    const length = Number(size);
    contents.set(object, decoder.decode(out.subarray(start, start + length)).replace(/^\uFEFF/, ""));
    at = start + length + 1;
  }
  return contents;
}
