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

// "Name <email> 1700000000 +0900" -> { name, email }. git var resolves what a commit would
// really use: GIT_AUTHOR_* env, author.* / committer.* config, then user.*.
function ident(variable) {
  const m = (run("git", ["var", variable], cwd) ?? "").match(/^(.*) <([^>]*)>/);
  return m ? { name: m[1], email: m[2] } : { name: "", email: "" };
}

// Test seam: a node script standing in for gh (set only by guard-git.test.mjs).
const gh = process.env.GUARD_GIT_GH_SCRIPT
  ? (args) => run(process.execPath, [process.env.GUARD_GIT_GH_SCRIPT, ...args], cwd, 15_000)
  : (args) => run("gh", args, cwd, 15_000);

const result = evaluate(command, {
  // symbolic-ref also works on an unborn branch (no commits yet); detached HEAD -> ""
  branch: () => run("git", ["symbolic-ref", "--short", "HEAD"], cwd) ?? "",
  identity: () => ({ author: ident("GIT_AUTHOR_IDENT"), committer: ident("GIT_COMMITTER_IDENT") }),
  prView: (number) => {
    const out = gh(["pr", "view", number, "--json", "number,state,headRefOid,reviews"]);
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
