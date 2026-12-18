// PreToolUse hook (Bash): wires lib/git-policy.mjs to the real repository and GitHub.
// See lib/git-policy.mjs for the policy itself.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { evaluate } from "./lib/git-policy.mjs";

function readStdin() {
  try {
    return JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return {};
  }
}

function run(cmd, args, cwd, timeout = 10_000) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout });
  return r.status === 0 ? r.stdout.trim() : null;
}

const input = readStdin();
const command = input?.tool_input?.command ?? "";
const cwd = input?.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();

const result = evaluate(command, {
  // symbolic-ref also works on an unborn branch (no commits yet); detached HEAD -> ""
  branch: () => run("git", ["symbolic-ref", "--short", "HEAD"], cwd) ?? "",
  identity: () => ({
    name: run("git", ["config", "user.name"], cwd) ?? "",
    email: run("git", ["config", "user.email"], cwd) ?? "",
  }),
  prView: (selector) => {
    const args = ["pr", "view", ...(selector ? [selector] : []), "--json", "number,state,headRefOid,reviews"];
    const out = run("gh", args, cwd, 20_000);
    try {
      return out ? JSON.parse(out) : null;
    } catch {
      return null;
    }
  },
});

if (result.decision === "deny") {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: result.reason,
      },
    }),
  );
}
