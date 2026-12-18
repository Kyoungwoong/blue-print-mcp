// Tests for guard-git.mjs and lib/git-policy.mjs. Run: node --test ".claude/hooks/*.test.mjs"
//   - policy cases: evaluate() with fake repository / PR state (fast, no I/O)
//   - wiring cases: the real hook process against throwaway git repositories
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { evaluate, IDENTITY, reviewVerdict } from "./lib/git-policy.mjs";

const HEAD = "head-sha";
const review = (round, verdict, commit = HEAD) => ({
  commit: { oid: commit },
  body: `<!-- pr-reviewer round:${round}${verdict ? ` verdict:${verdict}` : ""} -->\n## 🤖 PR 리뷰`,
});
const PRS = {
  clean: { number: 1, state: "OPEN", headRefOid: HEAD, reviews: [review(1, "CHANGES_NEEDED", "old"), review(2, "CLEAN")] },
  changes: { number: 2, state: "OPEN", headRefOid: HEAD, reviews: [review(1, "CHANGES_NEEDED")] },
  stale: { number: 3, state: "OPEN", headRefOid: HEAD, reviews: [review(1, "CLEAN", "old")] },
  none: { number: 4, state: "OPEN", headRefOid: HEAD, reviews: [{ commit: { oid: HEAD }, body: "LGTM" }] },
  closed: { number: 5, state: "MERGED", headRefOid: HEAD, reviews: [review(1, "CLEAN")] },
  legacy: {
    number: 6,
    state: "OPEN",
    headRefOid: HEAD,
    reviews: [{ commit: { oid: HEAD }, body: "<!-- pr-reviewer round:3 -->\n**결과:** 머지 가능" }],
  },
};

function ctx({ branch = "feat/x", identity = IDENTITY, pr } = {}) {
  return {
    branch: () => branch,
    identity: () => identity,
    prView: (selector) => (pr !== undefined ? pr : (Object.values(PRS).find((p) => String(p.number) === selector) ?? null)),
  };
}

const decide = (command, options) => evaluate(command, ctx(options)).decision;

describe("policy: branch protection", () => {
  const cases = [
    // ordinary work on a feature branch
    ["git commit -m x", "feat/x", "allow"],
    ["git push -u origin feat/x", "feat/x", "allow"],
    ["git push -u origin HEAD", "feat/x", "allow"],
    ["git push origin main:feat/y", "feat/x", "allow"],
    ["git status 2>&1", "feat/x", "allow"],
    ["gh pr create --base main", "feat/x", "allow"],
    ["git checkout main file.txt && git commit -m x", "feat/x", "allow"],
    ["git -C . switch -c feat/a && git commit -m x", "feat/x", "allow"],
    ["git switch main && git pull", "feat/x", "allow"],
    ["ls -la", "main", "allow"],

    // push to main in any refspec form
    ["git push origin main", "feat/x", "deny"],
    ["git push origin HEAD:main", "feat/x", "deny"],
    ["git push origin +main", "feat/x", "deny"],
    ["git push origin HEAD:refs/heads/main", "feat/x", "deny"],
    ["git push origin refs/heads/main", "feat/x", "deny"],
    ["git push origin @:main", "feat/x", "deny"],
    ["git push origin :main", "feat/x", "deny"],
    ["git push --all origin", "feat/x", "deny"],
    ["git push --mirror origin", "feat/x", "deny"],
    ["git push", "main", "deny"],
    ["git push origin HEAD", "main", "deny"],
    ["git push -u origin HEAD", "main", "deny"],

    // writes while on main
    ["git commit -m x", "main", "deny"],
    ["git merge feat/x", "main", "deny"],
    ["git cherry-pick abc", "main", "deny"],
    ["git revert abc", "main", "deny"],
    ["FOO=1 git commit -m x", "main", "deny"],
    ["git --git-dir .git commit -m x", "main", "deny"],
    ["git switch main && git commit -m x", "feat/x", "deny"],
    ["git switch main & git commit -m x", "feat/x", "deny"],

    // data is not a command: quoted text and heredoc bodies
    ['git commit -m "docs: git push origin main && git push origin main"', "feat/x", "allow"],
    ["gh pr create --body-file - <<'EOF'\ngit push origin main\nEOF", "feat/x", "allow"],
    ["git commit -F - <<EOF\nfix\nEOF\ngit push origin main", "feat/x", "deny"],

    // quoted single tokens and the rest of a heredoc's first line are still commands
    ['git push origin "main"', "feat/x", "deny"],
    ["git push origin 'HEAD:main'", "feat/x", "deny"],
    ['git checkout "main" && git commit -m x', "feat/x", "deny"],
    ["git switch 'main' && git commit -m x", "feat/x", "deny"],
    ["cat <<'EOF' | git commit -F -\nmsg\nEOF", "main", "deny"],
    ["git commit -F - <<'EOF' && git push origin main\nmsg\nEOF", "feat/x", "deny"],

    // redirections are not refspecs
    ["git push origin 2>&1", "main", "deny"],
    ["git push origin 2>/dev/null", "main", "deny"],
    ["git push origin > /dev/null", "main", "deny"],
  ];
  for (const [command, branch, expected] of cases) {
    test(`[${branch}] ${command.replace(/\n/g, "⏎")} -> ${expected}`, () => {
      assert.equal(decide(command, { branch }), expected);
    });
  }
});

describe("policy: commit identity", () => {
  const other = { name: "youngwoong.kim", email: "someone@example.com" };
  test("commit as the project identity is allowed", () => {
    assert.equal(decide("git commit -m x"), "allow");
  });
  test("commit with a different configured identity is denied", () => {
    assert.equal(decide("git commit -m x", { identity: other }), "deny");
  });
  test("commit with no configured identity is denied", () => {
    assert.equal(decide("git commit -m x", { identity: { name: "", email: "" } }), "deny");
  });
  test("deny reason tells how to fix it", () => {
    const { reason } = evaluate("git commit -m x", ctx({ identity: other }));
    assert.match(reason, /git config --local user\.name "Kyoungwoong"/);
  });
  for (const command of [
    'git commit --author "X <x@example.com>" -m x',
    "git commit --author=X -m x",
    "git -c user.name=X commit -m x",
    "git -c user.email=x@example.com commit -m x",
    "GIT_AUTHOR_NAME=X git commit -m x",
    "GIT_COMMITTER_EMAIL=x@example.com git commit -m x",
    "git -c user.name=X merge feat/y",
  ]) {
    test(`identity override is denied: ${command}`, () => {
      assert.equal(decide(command), "deny");
    });
  }
});

describe("policy: PR merge gate", () => {
  const cases = [
    ["gh pr merge 1 --squash --delete-branch", "allow", "latest review CLEAN on head"],
    ["gh pr merge 6 --squash --delete-branch", "allow", "legacy marker with 머지 가능"],
    ["gh pr merge 2 --squash", "deny", "latest review CHANGES_NEEDED"],
    ["gh pr merge 3 --squash", "deny", "CLEAN review is for an older commit"],
    ["gh pr merge 4 --squash", "deny", "no pr-reviewer review"],
    ["gh pr merge 5 --squash", "deny", "PR not open"],
    ["gh pr merge 99 --squash", "deny", "PR not found"],
    ["gh pr merge 1 --merge", "deny", "not a squash merge"],
    ["gh pr merge 1", "deny", "no merge method"],
    ["gh pr merge 1 --squash --admin", "deny", "--admin"],
    ["gh pr merge 1 --squash --auto", "deny", "--auto"],
    ["GH_TOKEN=x gh pr merge 2 --squash", "deny", "env prefix does not hide it"],
    ["gh pr create --body-file - <<'EOF' && gh pr merge 2 --squash\nbody\nEOF", "deny", "after a heredoc"],
  ];
  for (const [command, expected, why] of cases) {
    test(`${why}: ${command.replace(/\n/g, "⏎")} -> ${expected}`, () => {
      assert.equal(decide(command), expected);
    });
  }
  test("merge without a PR number uses the current branch's PR", () => {
    assert.equal(decide("gh pr merge --squash", { pr: PRS.clean }), "allow");
    assert.equal(decide("gh pr merge --squash", { pr: PRS.stale }), "deny");
  });
  test("reviewVerdict reads the marker", () => {
    assert.equal(reviewVerdict("<!-- pr-reviewer round:2 verdict:CLEAN -->"), "CLEAN");
    assert.equal(reviewVerdict("<!-- pr-reviewer round:2 verdict:CHANGES_NEEDED -->"), "CHANGES_NEEDED");
    assert.equal(reviewVerdict("<!-- pr-reviewer round:1 -->\n**결과:** 수정 필요"), "CHANGES_NEEDED");
    assert.equal(reviewVerdict("LGTM"), null);
  });
});

describe("wiring: hook process against real repositories", () => {
  const HOOK = fileURLToPath(new URL("./guard-git.mjs", import.meta.url));
  const repos = {};
  const git = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  };
  function makeRepo(branch, identity) {
    const dir = mkdtempSync(join(tmpdir(), "guard-git-"));
    git(dir, "init", "-q", "-b", branch);
    if (identity) {
      git(dir, "config", "user.name", identity.name);
      git(dir, "config", "user.email", identity.email);
    }
    return dir;
  }
  function hook(command, repo) {
    const input = JSON.stringify({ tool_name: "Bash", cwd: repo, tool_input: { command } });
    const env = { ...process.env };
    delete env.CLAUDE_PROJECT_DIR;
    const r = spawnSync(process.execPath, [HOOK], { input, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : "allow";
  }

  before(() => {
    repos.main = makeRepo("main", IDENTITY);
    repos.feat = makeRepo("feat/x", IDENTITY);
    repos.stranger = makeRepo("feat/x", { name: "someone", email: "someone@example.com" });
  });
  after(() => Object.values(repos).forEach((d) => rmSync(d, { recursive: true, force: true })));

  test("reads the real current branch", () => {
    assert.equal(hook("git commit -m x", repos.main), "deny");
    assert.equal(hook("git commit -m x", repos.feat), "allow");
  });
  test("reads the real configured identity", () => {
    assert.equal(hook("git commit -m x", repos.stranger), "deny");
  });
  test("ignores commands that are not git or gh", () => {
    assert.equal(hook("ls -la", repos.main), "allow");
  });
});
