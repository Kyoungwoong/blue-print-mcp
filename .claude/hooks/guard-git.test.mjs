// Regression tests for guard-git.mjs. Run: node --test ".claude/hooks/*.test.mjs"
// Each case runs the hook against a throwaway repo whose current branch is `main` or `feat/x`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("./guard-git.mjs", import.meta.url));
const repos = {};

function makeRepo(branch) {
  const dir = mkdtempSync(join(tmpdir(), "guard-git-"));
  spawnSync("git", ["init", "-q", "-b", branch], { cwd: dir });
  return dir;
}

function decide(command, branch) {
  const input = JSON.stringify({ tool_name: "Bash", cwd: repos[branch], tool_input: { command } });
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  const r = spawnSync(process.execPath, [HOOK], { input, encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : "allow";
}

before(() => {
  repos.main = makeRepo("main");
  repos.feat = makeRepo("feat/x");
});
after(() => Object.values(repos).forEach((d) => rmSync(d, { recursive: true, force: true })));

// [command, current branch, expected]
const cases = [
  // ordinary work on a feature branch
  ["git commit -m x", "feat", "allow"],
  ["git push -u origin feat/x", "feat", "allow"],
  ["git push -u origin HEAD", "feat", "allow"],
  ["git push origin main:feat/y", "feat", "allow"],
  ["git status 2>&1", "feat", "allow"],
  ["gh pr create --base main", "feat", "allow"],
  ["git checkout main file.txt && git commit -m x", "feat", "allow"],
  ["git -C . switch -c feat/a && git commit -m x", "feat", "allow"],
  ["git switch main && git pull", "feat", "allow"],

  // push to main in any refspec form (round 1)
  ["git push origin main", "feat", "deny"],
  ["git push origin HEAD:main", "feat", "deny"],
  ["git push origin +main", "feat", "deny"],
  ["git push origin HEAD:refs/heads/main", "feat", "deny"],
  ["git push origin refs/heads/main", "feat", "deny"],
  ["git push origin @:main", "feat", "deny"],
  ["git push origin :main", "feat", "deny"],
  ["git push --all origin", "feat", "deny"],
  ["git push --mirror origin", "feat", "deny"],
  ["git push", "main", "deny"],
  ["git push origin HEAD", "main", "deny"],
  ["git push -u origin HEAD", "main", "deny"],

  // writes while on main (round 1)
  ["git commit -m x", "main", "deny"],
  ["git merge feat/x", "main", "deny"],
  ["git cherry-pick abc", "main", "deny"],
  ["git revert abc", "main", "deny"],
  ["FOO=1 git commit -m x", "main", "deny"],
  ["git --git-dir .git commit -m x", "main", "deny"],
  ["git switch main && git commit -m x", "feat", "deny"],
  ["git switch main & git commit -m x", "feat", "deny"],

  // agent must not merge PRs
  ["gh pr merge 3 --squash", "feat", "deny"],
  ["GH_TOKEN=x gh pr merge 3", "feat", "deny"],

  // data is not a command: quoted text and heredoc bodies (round 1)
  ['git commit -m "docs: git push origin main && git push origin main"', "feat", "allow"],
  ["gh pr create --body-file - <<'EOF'\ngit push origin main\nEOF", "feat", "allow"],
  ["git commit -F - <<EOF\nfix\nEOF\ngit push origin main", "feat", "deny"],

  // round 2 regressions: quoted single tokens and the rest of a heredoc's first line
  ['git push origin "main"', "feat", "deny"],
  ["git push origin 'HEAD:main'", "feat", "deny"],
  ['git checkout "main" && git commit -m x', "feat", "deny"],
  ["git switch 'main' && git commit -m x", "feat", "deny"],
  ["cat <<'EOF' | git commit -F -\nmsg\nEOF", "main", "deny"],
  ["git commit -F - <<'EOF' && git push origin main\nmsg\nEOF", "feat", "deny"],
  ["gh pr create --body-file - <<'EOF' && gh pr merge 1\nbody\nEOF", "feat", "deny"],

  // round 2: redirections are not refspecs
  ["git push origin 2>&1", "main", "deny"],
  ["git push origin 2>/dev/null", "main", "deny"],
  ["git push origin > /dev/null", "main", "deny"],
];

for (const [command, branch, expected] of cases) {
  test(`[${branch}] ${command.replace(/\n/g, "⏎")} -> ${expected}`, () => {
    assert.equal(decide(command, branch), expected);
  });
}
