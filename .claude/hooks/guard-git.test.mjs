// Tests for guard-git.mjs and lib/git-policy.mjs. Run: node --test ".claude/hooks/*.test.mjs"
//   - policy cases: evaluate() with fake repository / PR state (fast, no I/O)
//   - wiring cases: the real hook process against throwaway git repositories
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { evaluate, IDENTITY, REVIEWER_LOGIN, reviewVerdict } from "./lib/git-policy.mjs";

const HEAD = "head-sha";
let clock = 0;
const review = (round, verdict, { commit = HEAD, login = REVIEWER_LOGIN, body } = {}) => ({
  author: { login },
  submittedAt: new Date(Date.UTC(2026, 0, 1, 0, clock++)).toISOString(),
  commit: commit === null ? null : { oid: commit },
  body: body ?? `<!-- pr-reviewer round:${round}${verdict ? ` verdict:${verdict}` : ""} -->\n## 🤖 PR 리뷰`,
});
const open = (number, reviews, extra = {}) => ({ number, state: "OPEN", headRefOid: HEAD, reviews, ...extra });
const PRS = {
  clean: open(1, [review(1, "CHANGES_NEEDED", { commit: "old" }), review(2, "CLEAN")]),
  changes: open(2, [review(1, "CHANGES_NEEDED")]),
  stale: open(3, [review(1, "CLEAN", { commit: "old" })]),
  none: open(4, [review(0, null, { body: "LGTM" })]),
  closed: { ...open(5, [review(1, "CLEAN")]), state: "MERGED" },
  legacy: open(6, [review(3, null, { body: "<!-- pr-reviewer round:3 -->\n**결과:** 머지 가능" })]),
  // someone else's review must neither unlock nor block the gate
  foreignClean: open(7, [review(1, "CHANGES_NEEDED"), review(2, "CLEAN", { login: "random-user" })]),
  foreignBlock: open(8, [review(1, "CLEAN"), review(2, "CHANGES_NEEDED", { login: "random-user" })]),
  // "latest" means latest submittedAt, not array position
  unordered: open(9, [review(2, "CLEAN"), review(1, "CHANGES_NEEDED")].reverse()),
  // a marker that is malformed still counts as the latest review, and fails closed
  malformed: open(10, [review(1, "CLEAN"), review(2, null, { body: "<!-- pr-reviewer round:2 verdikt:CLEAN -->" })]),
  // the marker only counts on the first line
  quoted: open(11, [review(1, "CHANGES_NEEDED"), review(2, null, { body: "> <!-- pr-reviewer round:2 verdict:CLEAN -->" })]),
  noCommit: open(12, [review(1, "CLEAN", { commit: null })]),
  noHead: open(13, [review(1, "CLEAN")], { headRefOid: undefined }),
};

function ctx({ branch = "feat/x", identity = IDENTITY, committer = identity, pr } = {}) {
  return {
    branch: () => branch,
    identity: () => ({ author: identity, committer }),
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
  test("commit whose committer differs is denied", () => {
    assert.equal(decide("git commit -m x", { committer: other }), "deny");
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
    "git -c author.email=x@example.com commit -m x",
    "git -c author.name=X commit -m x",
    "git -c committer.email=x@example.com commit -m x",
    "git -c User.Name=X commit -m x",
    "git commit --autho=X -m x",
    "git commit --au X -m x",
  ]) {
    test(`identity override is denied: ${command}`, () => {
      assert.equal(decide(command), "deny");
    });
  }
});

describe("policy: PR merge gate", () => {
  const cases = [
    ["gh pr merge 1 --squash --delete-branch --match-head-commit head-sha", "allow", "latest review CLEAN on head"],
    ["gh pr merge 1 --squash --delete-branch --match-head-commit=head-sha", "allow", "--flag=value form"],
    ["gh pr merge 6 --squash --delete-branch --match-head-commit head-sha", "deny", "legacy marker without verdict"],
    ["gh pr merge 7 --squash --match-head-commit head-sha", "deny", "CLEAN from another account"],
    ["gh pr merge 8 --squash --match-head-commit head-sha", "allow", "CHANGES_NEEDED from another account is ignored"],
    ["gh pr merge 9 --squash --match-head-commit head-sha", "deny", "latest by submittedAt is CHANGES_NEEDED"],
    ["gh pr merge 10 --squash --match-head-commit head-sha", "deny", "malformed marker on the latest review"],
    ["gh pr merge 11 --squash --match-head-commit head-sha", "deny", "marker not on the first line"],
    ["gh pr merge 12 --squash --match-head-commit head-sha", "deny", "review without a commit"],
    ["gh pr merge 13 --squash --match-head-commit head-sha", "deny", "PR without a head commit"],
    ["gh pr merge 1 --squash", "deny", "no --match-head-commit"],
    ["gh pr merge 1 --squash --match-head-commit other-sha", "deny", "--match-head-commit is not the head"],
    ["gh pr merge --subject 1 2 --squash --match-head-commit head-sha", "deny", "flag value is not the PR selector"],
    ["gh pr merge -t 1 2 --squash --match-head-commit head-sha", "deny", "short flag value is not the PR selector"],
    ["gh pr merge 1 -R other/repo --squash --match-head-commit head-sha", "deny", "--repo"],
    ["gh pr merge 1 --repo=other/repo --squash --match-head-commit head-sha", "deny", "--repo=value"],
    ["gh pr merge --squash --match-head-commit head-sha", "deny", "no PR number"],
    ["gh pr merge feat/x --squash --match-head-commit head-sha", "deny", "selector is not a number"],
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
  test("deny reason for a missing --match-head-commit gives the full command", () => {
    const { reason } = evaluate("gh pr merge 1 --squash --delete-branch", ctx());
    assert.match(reason, /gh pr merge 1 --squash --delete-branch --match-head-commit head-sha/);
  });
  test("reviewVerdict reads the first-line marker and fails closed", () => {
    assert.equal(reviewVerdict("<!-- pr-reviewer round:2 verdict:CLEAN -->\nbody"), "CLEAN");
    assert.equal(reviewVerdict("<!-- pr-reviewer round:2 verdict:CHANGES_NEEDED -->"), "CHANGES_NEEDED");
    assert.equal(reviewVerdict("<!-- pr-reviewer round:1 -->\n**결과:** 머지 가능"), "CHANGES_NEEDED");
    assert.equal(reviewVerdict("intro\n<!-- pr-reviewer round:2 verdict:CLEAN -->"), null);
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
  function makeRepo(branch, identity, extraConfig = {}) {
    const dir = mkdtempSync(join(tmpdir(), "guard-git-"));
    git(dir, "init", "-q", "-b", branch);
    if (identity) {
      git(dir, "config", "user.name", identity.name);
      git(dir, "config", "user.email", identity.email);
    }
    for (const [k, v] of Object.entries(extraConfig)) git(dir, "config", k, v);
    return dir;
  }
  // A fake gh: exits 1 unless called with exactly the expected arguments, then prints `output`.
  function fakeGh(output) {
    const file = join(mkdtempSync(join(tmpdir(), "guard-gh-")), "gh.mjs");
    const expected = ["pr", "view", "1", "--json", "number,state,headRefOid,reviews"];
    writeFileSync(
      file,
      `const want = ${JSON.stringify(expected)};
       if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(want)) process.exit(1);
       process.stdout.write(${JSON.stringify(output)});`,
    );
    return file;
  }
  function hook(command, repo, extraEnv = {}) {
    const input = JSON.stringify({ tool_name: "Bash", cwd: repo, tool_input: { command } });
    const env = { ...process.env, ...extraEnv };
    delete env.CLAUDE_PROJECT_DIR;
    for (const k of Object.keys(env)) if (/^GIT_(AUTHOR|COMMITTER)_/.test(k)) delete env[k];
    const r = spawnSync(process.execPath, [HOOK], { input, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : "allow";
  }

  before(() => {
    repos.main = makeRepo("main", IDENTITY);
    repos.feat = makeRepo("feat/x", IDENTITY);
    repos.stranger = makeRepo("feat/x", { name: "someone", email: "someone@example.com" });
    repos.authorOverride = makeRepo("feat/x", IDENTITY, { "author.email": "other@example.com" });
    repos.committerOverride = makeRepo("feat/x", IDENTITY, { "committer.name": "someone" });
  });
  after(() => Object.values(repos).forEach((d) => rmSync(d, { recursive: true, force: true })));

  test("reads the real current branch", () => {
    assert.equal(hook("git commit -m x", repos.main), "deny");
    assert.equal(hook("git commit -m x", repos.feat), "allow");
  });
  test("reads the real configured identity", () => {
    assert.equal(hook("git commit -m x", repos.stranger), "deny");
  });
  test("reads the identity git will actually use (author.* / committer.* win over user.*)", () => {
    assert.equal(hook("git commit -m x", repos.authorOverride), "deny");
    assert.equal(hook("git commit -m x", repos.committerOverride), "deny");
  });
  test("merge gate asks gh for the PR and parses its JSON", () => {
    const merge = "gh pr merge 1 --squash --delete-branch --match-head-commit head-sha";
    const ok = fakeGh(JSON.stringify(PRS.clean));
    assert.equal(hook(merge, repos.feat, { GUARD_GIT_GH_SCRIPT: ok }), "allow");
    assert.equal(hook(merge, repos.feat, { GUARD_GIT_GH_SCRIPT: fakeGh("not json") }), "deny");
    assert.equal(hook(merge.replace("merge 1", "merge 2"), repos.feat, { GUARD_GIT_GH_SCRIPT: ok }), "deny");
  });
  test("ignores commands that are not git or gh", () => {
    assert.equal(hook("ls -la", repos.main), "allow");
  });
});
