// PreToolUse hook (Bash): enforce the branch -> PR -> review workflow.
//   - no commit / merge / cherry-pick / revert while on main
//   - no push to main (any refspec form)
//   - no PR merge by the agent (the user merges)
//
// This is a guard against mistakes, not a security boundary: a determined command
// (scripts, aliases, `gh api`) can bypass it. Permission deny rules back it up.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const PROTECTED = "main";
const WRITES_ON_BRANCH = new Set(["commit", "merge", "cherry-pick", "revert"]);

function readStdin() {
  try {
    return JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return {};
  }
}

function deny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }),
  );
  process.exit(0);
}

function currentBranch(cwd) {
  // symbolic-ref also works on an unborn branch (no commits yet); detached HEAD -> ""
  const r = spawnSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

const SINGLE_TOKEN = /^[\w.\/@:+~^-]+$/;

// Drop text that is data, not commands, so a PR body or commit message that mentions
// "git push origin main" is not a false positive:
//   - heredoc bodies (the rest of the heredoc's first line is kept: "<<'EOF' && git push")
//   - quoted strings, except a single token like "main" or 'HEAD:main', which is unquoted
//   - redirections such as 2>&1 or >/dev/null, which would otherwise look like refspecs
function stripData(command) {
  return command
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g, " $3")
    .replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_, dq, sq) => {
      const inner = dq ?? sq;
      return SINGLE_TOKEN.test(inner) ? inner : "STR";
    })
    .replace(/\d*[<>]{1,2}&?\s*[^\s;&|<>]*/g, " ");
}

// "FOO=1 git -C dir -c k=v commit -m x" -> { tool: "git", sub: "commit", args: [...] }
function parse(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++; // env prefix
  const tool = tokens[i] ?? "";
  i++;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    i += ["-C", "-c", "--git-dir", "--work-tree"].includes(tokens[i]) ? 2 : 1;
  }
  return { tool, sub: tokens[i] ?? "", args: tokens.slice(i + 1) };
}

// "+HEAD:refs/heads/main" -> "main" (with HEAD/@ resolved to the current branch)
function pushTarget(refspec, branch) {
  let ref = refspec.replace(/^\+/, "");
  if (ref.includes(":")) ref = ref.slice(ref.indexOf(":") + 1);
  ref = ref.replace(/^refs\/heads\//, "");
  return ref === "HEAD" || ref === "@" ? branch : ref;
}

const input = readStdin();
const command = input?.tool_input?.command ?? "";
if (!/\b(git|gh)\b/.test(command)) process.exit(0);

const cwd = input?.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
let branch = currentBranch(cwd);

const segments = stripData(command)
  .split(/&&|\|\||[;|&\n]/)
  .map((s) => s.trim())
  .filter(Boolean);

for (const segment of segments) {
  const { tool, sub, args } = parse(segment.split(/\s+/));

  if (tool === "gh" && sub === "pr" && args[0] === "merge") {
    deny("PR 머지는 사용자가 직접 합니다. 리뷰 결과를 보고하고 머지 여부를 사용자에게 맡기세요.");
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

  if (WRITES_ON_BRANCH.has(sub) && branch === PROTECTED) {
    deny(
      `${PROTECTED} 브랜치에서 직접 ${sub}할 수 없습니다. ` +
        "`git switch -c <type>/<설명>`으로 작업 브랜치를 만든 뒤 커밋하고, PR로 main에 반영하세요.",
    );
  }

  if (sub === "push") {
    if (args.includes("--all") || args.includes("--mirror")) {
      deny("`git push --all`/`--mirror`는 로컬 main까지 push합니다. 작업 브랜치만 push하세요.");
    }
    const refspecs = positional.slice(1); // first positional is the remote
    const targets = refspecs.length > 0 ? refspecs.map((r) => pushTarget(r, branch)) : [branch];
    if (targets.includes(PROTECTED)) {
      deny(`${PROTECTED}에 직접 push할 수 없습니다. 작업 브랜치를 push하고 PR을 만드세요.`);
    }
  }
}
