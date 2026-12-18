// PreToolUse hook (Bash): enforce the branch -> PR -> review workflow.
//   - no commit / merge while on main
//   - no push to main
//   - no PR merge by the agent (the user merges)
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const PROTECTED = "main";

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
  const r = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

// "git -C dir -c k=v commit -m x" -> { sub: "commit", args: ["-m", "x"] }
function parseGit(tokens) {
  let i = 1;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    i += tokens[i] === "-C" || tokens[i] === "-c" ? 2 : 1;
  }
  return { sub: tokens[i] ?? "", args: tokens.slice(i + 1) };
}

const input = readStdin();
const command = input?.tool_input?.command ?? "";
if (!/\b(git|gh)\b/.test(command)) process.exit(0);

const root = process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd();
let branch = currentBranch(root);

const segments = command.split(/&&|\|\||;|\||\n/).map((s) => s.trim()).filter(Boolean);

for (const segment of segments) {
  const tokens = segment.replace(/["']/g, "").split(/\s+/);

  if (tokens[0] === "gh" && tokens[1] === "pr" && tokens[2] === "merge") {
    deny("PR 머지는 사용자가 직접 합니다. 리뷰 결과를 보고하고 머지 여부를 사용자에게 맡기세요.");
  }
  if (tokens[0] !== "git") continue;

  const { sub, args } = parseGit(tokens);
  const positional = args.filter((a) => !a.startsWith("-"));

  // Track branch switches earlier in the same command: "git switch -c x && git commit"
  if ((sub === "switch" || sub === "checkout") && !args.includes("--")) {
    const createFlag = args.findIndex((a) => ["-c", "-C", "-b", "-B"].includes(a));
    const target = createFlag >= 0 ? args[createFlag + 1] : positional[0];
    if (target) branch = target;
    continue;
  }

  if ((sub === "commit" || sub === "merge") && branch === PROTECTED) {
    deny(
      `${PROTECTED} 브랜치에서 직접 ${sub}할 수 없습니다. ` +
        "`git switch -c <type>/<설명>`으로 작업 브랜치를 만든 뒤 커밋하고, PR로 main에 반영하세요.",
    );
  }

  if (sub === "push") {
    const refspecs = positional.slice(1); // first positional is the remote
    const targetsMain = refspecs.some((r) => r === PROTECTED || r.endsWith(`:${PROTECTED}`));
    const implicitMain = refspecs.length === 0 && branch === PROTECTED;
    if (targetsMain || implicitMain) {
      deny(`${PROTECTED}에 직접 push할 수 없습니다. 작업 브랜치를 push하고 PR을 만드세요.`);
    }
  }
}
