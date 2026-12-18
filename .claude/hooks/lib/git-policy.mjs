// Pure policy for guard-git.mjs. No I/O: repository and PR state come in through `ctx`,
// so the whole policy is unit-testable with fakes.
//
// Policy:
//   - no commit / merge / cherry-pick / revert while on main
//   - no push to main (any refspec form, --all, --mirror)
//   - commits only as the project identity (no --author, -c user.*, GIT_AUTHOR_* overrides)
//   - `gh pr merge` only with --squash, and only when the latest pr-reviewer review
//     says CLEAN for the PR's current head commit
//
// This is a guard against mistakes, not a security boundary: scripts, aliases or
// `gh api` can bypass it. Permission deny rules back it up.

export const PROTECTED = "main";
export const IDENTITY = {
  name: "Kyoungwoong",
  email: "43193280+Kyoungwoong@users.noreply.github.com",
};

const CREATES_COMMIT = new Set(["commit", "merge", "cherry-pick", "revert"]);
const SINGLE_TOKEN = /^[\w.\/@:+~^-]+$/;
const IDENTITY_ENV = /^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)$/;
const REVIEW_MARKER = /<!--\s*pr-reviewer\s+round:(\d+)(?:\s+verdict:(CLEAN|CHANGES_NEEDED))?\s*-->/;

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

export function reviewVerdict(body = "") {
  const m = body.match(REVIEW_MARKER);
  if (!m) return null;
  if (m[2]) return m[2];
  // reviews posted before the marker carried a verdict
  return /\*\*결과:\*\*\s*머지 가능/.test(body) ? "CLEAN" : "CHANGES_NEEDED";
}

function checkIdentity({ env, config, args }, ctx) {
  const override =
    env.some((name) => IDENTITY_ENV.test(name)) ||
    config.some((c) => /^user\.(name|email)=/.test(c)) ||
    args.some((a) => a === "--author" || a.startsWith("--author="));
  if (override) {
    return deny("이 저장소에서는 작성자를 바꿔서 커밋할 수 없습니다 (--author, -c user.*, GIT_AUTHOR_* 금지).");
  }
  const { name, email } = ctx.identity();
  if (name !== IDENTITY.name || email !== IDENTITY.email) {
    return deny(
      `이 저장소의 커밋 작성자는 ${IDENTITY.name} <${IDENTITY.email}>이어야 합니다 ` +
        `(현재: ${name || "없음"} <${email || "없음"}>). 다음을 실행하세요: ` +
        `git config --local user.name "${IDENTITY.name}" && git config --local user.email "${IDENTITY.email}"`,
    );
  }
  return null;
}

function checkMerge(mergeArgs, ctx) {
  if (mergeArgs.includes("--admin") || mergeArgs.includes("--auto")) {
    return deny("`--admin`/`--auto` 머지는 허용하지 않습니다.");
  }
  if (!mergeArgs.includes("--squash")) {
    return deny("PR은 squash 머지만 허용합니다: `gh pr merge <번호> --squash --delete-branch`");
  }
  const selector = mergeArgs.find((a) => !a.startsWith("-")) ?? "";
  const pr = ctx.prView(selector);
  if (!pr) return deny("PR 정보를 가져오지 못해 리뷰 결과를 확인할 수 없습니다. PR 번호를 명시해 다시 시도하세요.");
  if (pr.state !== "OPEN") return deny(`PR #${pr.number}은(는) 열려 있지 않습니다 (${pr.state}).`);

  const reviews = (pr.reviews ?? [])
    .map((r) => ({ commit: r.commit?.oid, verdict: reviewVerdict(r.body) }))
    .filter((r) => r.verdict);
  const latest = reviews.at(-1);
  if (!latest) return deny(`PR #${pr.number}에 pr-reviewer 리뷰가 없습니다. 리뷰를 먼저 받으세요.`);
  if (latest.verdict !== "CLEAN") {
    return deny(`PR #${pr.number}의 최신 리뷰가 CHANGES_NEEDED입니다. 필수 수정을 반영하고 다시 리뷰를 받으세요.`);
  }
  if (latest.commit !== pr.headRefOid) {
    return deny(`PR #${pr.number}에 CLEAN 리뷰 이후 새 커밋이 push됐습니다. 최신 커밋을 다시 리뷰받으세요.`);
  }
  return null;
}

/**
 * @param {string} command  the Bash command Claude is about to run
 * @param {{ branch(): string, identity(): {name: string, email: string}, prView(selector: string): any }} ctx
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
