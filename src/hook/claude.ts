// Claude Code hook adapter (ADR-0014): parses the hook input, keeps the per-session record of
// edited Java files, and writes the hook output. The analysis is the engine's (reportChanges);
// nothing here imports the MCP SDK, zod or the MCP adapter.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** Record files older than this are removed by `record`. */
export const RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);

/** The session's record file: the session id with only file-name-safe characters. */
export function recordFile(dir: string, sessionId: unknown): string {
  const id = (text(sessionId) ?? "unknown").replace(/[^A-Za-z0-9_-]/g, "_");
  return join(dir, `${id}.txt`);
}

function prune(dir: string, now: number) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs > RECORD_MAX_AGE_MS) rmSync(path, { force: true });
    } catch {
      // another hook removed it first
    }
  }
}

/**
 * PostToolUse: appends the edited file's absolute path when it is a .java file. One append of one
 * line, so that parallel tool calls do not mix their lines.
 */
export function record(input: Record<string, unknown>, dir: string, now = Date.now()): void {
  const toolInput = input.tool_input as Record<string, unknown> | undefined;
  const file = text(toolInput?.file_path);
  if (!file || !file.toLowerCase().endsWith(".java")) return;
  const path = isAbsolute(file) ? file : resolve(text(input.cwd) ?? process.cwd(), file);
  mkdirSync(dir, { recursive: true });
  prune(dir, now);
  appendFileSync(recordFile(dir, input.session_id), `${path}\n`);
}

/** The analysis root: --root, else the project directory Claude Code gives, else the hook's cwd. */
export function analysisRoot(input: Record<string, unknown>, rootArg: string | undefined, env: NodeJS.ProcessEnv): string {
  return resolve(rootArg ?? text(env.CLAUDE_PROJECT_DIR) ?? text(input.cwd) ?? process.cwd());
}

/**
 * Stop: when this stop is not already a continuation, takes the record (renamed first, so that an
 * edit recorded meanwhile goes to the next report) and reports on it. Returns the hook output, or
 * undefined to let the agent stop. On a continuation the record is left for the next report.
 */
export async function report(
  input: Record<string, unknown>,
  dir: string,
  root: string,
  analyze: (root: string, files: readonly string[]) => Promise<string | undefined>,
): Promise<string | undefined> {
  if (input.stop_hook_active === true) return undefined;
  const file = recordFile(dir, input.session_id);
  const taken = `${file}.${process.pid}.reporting`;
  try {
    renameSync(file, taken);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let files: string[];
  try {
    files = readFileSync(taken, "utf8").split("\n").filter((l) => l !== "");
  } catch (error) {
    // Removed meanwhile by another session's clean-up: as if there were no record.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  rmSync(taken, { force: true });
  const reportText = await analyze(root, files);
  return reportText === undefined ? undefined : JSON.stringify({ decision: "block", reason: reportText });
}
