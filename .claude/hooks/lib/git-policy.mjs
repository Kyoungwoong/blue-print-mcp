// Pure policy for guard-git.mjs. No I/O: repository and PR state come in through `ctx`,
// so the whole policy is unit-testable with fakes.
//
// Policy:
//   - no commit / merge / cherry-pick / revert while on main
//   - no push to main (any refspec form, --all, --mirror)
//   - commits only as the project identity: the author and committer git will actually use
//     (git var), and no --author, -c user.*/author.*/committer.*, GIT_AUTHOR_* overrides
//   - `gh pr merge <number> --squash --match-head-commit <sha>` only, and only when the latest
//     pr-reviewer review by REVIEWER_LOGIN says CLEAN for that exact head commit
//
// This is a guard against mistakes, not a security boundary: scripts, aliases or
// `gh api` can bypass it. Permission deny rules back it up.

export const PROTECTED = "main";
export const IDENTITY = {
  name: "Kyoungwoong",
  email: "43193280+Kyoungwoong@users.noreply.github.com",
};

// pr-reviewer posts from the same GitHub account as the PR author; reviews by anyone
// else (the repository is public) are ignored.
export const REVIEWER_LOGIN = "Kyoungwoong";

const CREATES_COMMIT = new Set(["commit", "merge", "cherry-pick", "revert"]);
const SINGLE_TOKEN = /^[\w.\/@:+~^-]+$/;
const IDENTITY_ENV = /^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)$/;
const IDENTITY_CONFIG = /^(user|author|committer)\.(name|email)=/i;
const REVIEW_MARKER = /^\s*<!--\s*pr-reviewer\b(.*?)-->/;
const REVIEW_VERDICT = /^\s+round:\d+\s+verdict:(CLEAN|CHANGES_NEEDED)\s*$/;
// gh pr merge flags that take a value (the value is not the PR selector)
const MERGE_VALUE_FLAGS = new Set(["-b", "--body", "-F", "--body-file", "-t", "--subject", "-A", "--author-email", "--match-head-commit", "-R", "--repo"]);

const allow = () => ({ decision: "allow" });
const deny = (reason) => ({ decision: "deny", reason });

// Drop text that is data, not commands, so a PR body or commit message that mentions
// "git push origin main" is not a false positive:
//   - heredoc bodies (the rest of the heredoc's first line is kept: "<<'EOF' && git push")
//   - quoted strings, except a single token like "main" or 'HEAD:main', which is unquoted
//   - redirections such as 2>&1 or >/dev/null, which would otherwise look like refspecs
export function stripData(command) {
  return command
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g, " $3")
    .replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_, dq, sq) => {
      const inner = dq ?? sq;
      return SINGLE_TOKEN.test(inner) ? inner : "STR";
    })
    .replace(/\d*[<>]{1,2}&?[ \t]*[^\s;&|<>]*/g, " ");
}

// "FOO=1 git -C dir -c k=v commit -m x"
//   -> { env: ["FOO"], tool: "git", config: ["k=v"], sub: "commit", args: ["-m", "x"] }
function parse(tokens) {
  const env = [];
  let i = 0;
  for (; i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]); i++) {
    env.push(tokens[i].slice(0, tokens[i].indexOf("=")));
  }
  const tool = tokens[i++] ?? "";
  const config = [];
  while (i < tokens.length && tokens[i].startsWith("-")) {
    if (tokens[i] === "-c") config.push(tokens[i + 1] ?? "");
    i += ["-C", "-c", "--git-dir", "--work-tree"].includes(tokens[i]) ? 2 : 1;
  }
  return { env, tool, config, sub: tokens[i] ?? "", args: tokens.slice(i + 1) };
}

// "+HEAD:refs/heads/main" -> "main" (with HEAD/@ resolved to the current branch)
function pushTarget(refspec, branch) {
  let ref = refspec.replace(/^\+/, "");
  if (ref.includes(":")) ref = ref.slice(ref.indexOf(":") + 1);
  ref = ref.replace(/^refs\/heads\//, "");
  return ref === "HEAD" || ref === "@" ? branch : ref;
}

// The marker must be the review's first line. A pr-reviewer marker whose verdict cannot be
// read counts as CHANGES_NEEDED (fail closed); a review without a marker is not ours: null.
export function reviewVerdict(body = "") {
  const m = body.split("\n", 1)[0].match(REVIEW_MARKER);
  if (!m) return null;
  return m[1].match(REVIEW_VERDICT)?.[1] ?? "CHANGES_NEEDED";
}

// ["1", "--subject", "x", "--squash", "--repo=o/r"] -> { positional: ["1"], flags: Map }
function parseMergeArgs(args) {
  const positional = [];
  const flags = new Map();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq >= 0 ? a.slice(0, eq) : a;
    let value = eq >= 0 ? a.slice(eq + 1) : true;
    if (eq < 0 && MERGE_VALUE_FLAGS.has(name)) value = args[++i] ?? "";
    flags.set(name, value);
  }
  return { positional, flags };
}

function checkIdentity({ env, config, args }, ctx) {
  const override =
    env.some((name) => IDENTITY_ENV.test(name)) ||
    config.some((c) => IDENTITY_CONFIG.test(c)) ||
    args.some((a) => a.startsWith("--au")); // git accepts abbreviated long options: --autho=X
  if (override) {
    return deny(
      "이 저장소에서는 작성자를 바꿔서 커밋할 수 없습니다 (--author, -c user.*/author.*/committer.*, GIT_AUTHOR_* 금지).",
    );
  }
  const { author, committer } = ctx.identity();
  for (const [role, who] of [["작성자", author], ["커미터", committer]]) {
    if (who?.name === IDENTITY.name && who?.email === IDENTITY.email) continue;
    return deny(
      `이 저장소의 커밋 ${role}는 ${IDENTITY.name} <${IDENTITY.email}>이어야 합니다 ` +
        `(git이 실제로 쓸 값: ${who?.name || "없음"} <${who?.email || "없음"}>). ` +
        `git config --local user.name "${IDENTITY.name}" && git config --local user.email "${IDENTITY.email}"을 실행하고, ` +
        "author.*/committer.* 설정이나 GIT_AUTHOR_*/GIT_COMMITTER_* 환경변수가 있으면 지우세요.",
    );
  }
  return null;
}

function checkMerge(mergeArgs, ctx) {
  const usage = "`gh pr merge <번호> --squash --delete-branch --match-head-commit <sha>`";
  const { positional, flags } = parseMergeArgs(mergeArgs);
  if (flags.has("--admin") || flags.has("--auto")) return deny("`--admin`/`--auto` 머지는 허용하지 않습니다.");
  if (flags.has("-R") || flags.has("--repo")) return deny("`--repo`로 다른 저장소의 PR을 머지할 수 없습니다.");
  if (!flags.has("--squash")) return deny(`PR은 squash 머지만 허용합니다: ${usage}`);
  // An explicit number: without one gh picks the PR from the shell's cwd, which may not be
  // the directory this hook looked at.
  if (positional.length !== 1 || !/^\d+$/.test(positional[0])) return deny(`PR 번호를 하나 명시하세요: ${usage}`);

  const number = positional[0];
  const pr = ctx.prView(number);
  if (!pr) return deny(`PR #${number} 정보를 가져오지 못해 리뷰 결과를 확인할 수 없습니다.`);
  if (pr.state !== "OPEN") return deny(`PR #${number}은(는) 열려 있지 않습니다 (${pr.state}).`);
  if (!pr.headRefOid) return deny(`PR #${number}의 head 커밋을 확인할 수 없습니다.`);

  const latest = (pr.reviews ?? [])
    .filter((r) => r.author?.login === REVIEWER_LOGIN)
    .map((r) => ({ at: Date.parse(r.submittedAt) || 0, commit: r.commit?.oid, verdict: reviewVerdict(r.body) }))
    .filter((r) => r.verdict)
    .sort((a, b) => a.at - b.at)
    .at(-1);
  if (!latest) return deny(`PR #${number}에 pr-reviewer 리뷰가 없습니다. 리뷰를 먼저 받으세요.`);
  if (latest.verdict !== "CLEAN") {
    return deny(`PR #${number}의 최신 리뷰가 CHANGES_NEEDED입니다. 필수 수정을 반영하고 다시 리뷰를 받으세요.`);
  }
  if (!latest.commit || latest.commit !== pr.headRefOid) {
    return deny(`PR #${number}에 CLEAN 리뷰 이후 새 커밋이 push됐습니다. 최신 커밋을 다시 리뷰받으세요.`);
  }
  // Pin the merge to the reviewed commit, so a push between this check and the merge fails the merge.
  if (flags.get("--match-head-commit") !== pr.headRefOid) {
    const command = ["gh pr merge", number, "--squash", ...(flags.has("--delete-branch") ? ["--delete-branch"] : [])];
    return deny(`리뷰한 커밋으로 머지를 고정하세요: ${command.join(" ")} --match-head-commit ${pr.headRefOid}`);
  }
  return null;
}

/**
 * @param {string} command  the Bash command Claude is about to run
 * @param {{
 *   branch(): string,
 *   identity(): { author: {name: string, email: string}, committer: {name: string, email: string} },
 *   prView(number: string): any,
 * }} ctx
 * @returns {{ decision: "allow" } | { decision: "deny", reason: string }}
 */
export function evaluate(command, ctx) {
  if (!/\b(git|gh)\b/.test(command)) return allow();
  let branch = ctx.branch();

  const segments = stripData(command)
    .split(/&&|\|\||[;|&\n]/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const segment of segments) {
    const parsed = parse(segment.split(/\s+/));
    const { tool, sub, args } = parsed;

    if (tool === "gh" && sub === "pr" && args[0] === "merge") {
      const result = checkMerge(args.slice(1), ctx);
      if (result) return result;
      continue;
    }
    if (tool !== "git") continue;

    const positional = args.filter((a) => !a.startsWith("-"));

    // Track branch switches earlier in the same command: "git switch -c x && git commit"
    if ((sub === "switch" || sub === "checkout") && !args.includes("--")) {
      const createFlag = args.findIndex((a) => ["-c", "-C", "-b", "-B"].includes(a));
      if (createFlag >= 0) branch = args[createFlag + 1] ?? branch;
      else if (positional.length === 1) branch = positional[0]; // "checkout main file" restores a file
      continue;
    }

    if (CREATES_COMMIT.has(sub)) {
      if (branch === PROTECTED) {
        return deny(
          `${PROTECTED} 브랜치에서 직접 ${sub}할 수 없습니다. ` +
            "`git switch -c <type>/<설명>`으로 작업 브랜치를 만든 뒤 커밋하고, PR로 main에 반영하세요.",
        );
      }
      const identityResult = checkIdentity(parsed, ctx);
      if (identityResult) return identityResult;
    }

    if (sub === "push") {
      if (args.includes("--all") || args.includes("--mirror")) {
        return deny("`git push --all`/`--mirror`는 로컬 main까지 push합니다. 작업 브랜치만 push하세요.");
      }
      const refspecs = positional.slice(1); // first positional is the remote
      const targets = refspecs.length > 0 ? refspecs.map((r) => pushTarget(r, branch)) : [branch];
      if (targets.includes(PROTECTED)) {
        return deny(`${PROTECTED}에 직접 push할 수 없습니다. 작업 브랜치를 push하고 PR을 만드세요.`);
      }
    }
  }
  return allow();
}
