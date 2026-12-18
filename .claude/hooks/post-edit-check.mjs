// PostToolUse hook (Edit|Write): fast checks after a file changes.
// Problems are fed back to Claude via `decision: "block"` so it fixes them in the same turn.
//   1. ADR files            -> must be listed in docs/adr/README.md
//   2. .claude/hooks/*.mjs  -> run the hook's <name>.test.mjs, if it exists
//   3. .ts files            -> typecheck with the local tsc, once tsconfig.json and node_modules exist
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";

const MAX_OUTPUT = 4000;

function readStdin() {
  try {
    return JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return {};
  }
}

function feedback(reason) {
  process.stdout.write(JSON.stringify({ decision: "block", reason }));
  process.exit(0);
}

const input = readStdin();
const filePath = input?.tool_input?.file_path ?? input?.tool_response?.filePath ?? "";
const root = process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd();
if (!filePath) process.exit(0);

// 1. ADR index consistency
if (/[\\/]docs[\\/]adr[\\/]\d{4}-[^\\/]+\.md$/.test(filePath)) {
  const indexPath = join(root, "docs", "adr", "README.md");
  const name = basename(filePath);
  if (existsSync(indexPath) && !readFileSync(indexPath, "utf8").includes(name)) {
    feedback(`ADR ${name}이(가) docs/adr/README.md 목록에 없습니다. 번호·제목·상태를 목록 표에 추가하세요.`);
  }
  process.exit(0);
}

// 2. Harness hooks -> run their node:test regression tests
const hookMatch = filePath.match(/[\\/]\.claude[\\/]hooks[\\/]([\w-]+?)(\.test)?\.mjs$/);
if (hookMatch) {
  const testFile = join(root, ".claude", "hooks", `${hookMatch[1]}.test.mjs`);
  if (!existsSync(testFile)) process.exit(0);
  const result = spawnSync(process.execPath, ["--test", testFile], {
    cwd: root,
    encoding: "utf8",
    timeout: 110_000,
  });
  if (result.status !== 0) {
    const failed = `${result.stdout ?? ""}`
      .split("\n")
      .filter((l) => /^(✖|not ok)|^\s+(expected|actual)/.test(l))
      .join("\n");
    feedback(`hook 회귀 테스트 실패 (${basename(testFile)}):\n${failed.slice(0, MAX_OUTPUT)}`);
  }
  process.exit(0);
}

// 3. TypeScript typecheck (skipped until the toolchain exists)
if (/\.(ts|tsx|mts|cts)$/.test(filePath)) {
  const tsconfig = join(root, "tsconfig.json");
  const tscBin = join(root, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tsconfig) || !existsSync(tscBin)) process.exit(0);

  const result = spawnSync(process.execPath, [tscBin, "--noEmit", "-p", tsconfig], {
    cwd: root,
    encoding: "utf8",
    timeout: 110_000,
  });
  if (result.status !== 0) {
    const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    feedback(`타입체크 실패 (tsc --noEmit):\n${out.slice(0, MAX_OUTPUT)}`);
  }
}
