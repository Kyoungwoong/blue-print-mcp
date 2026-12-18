// PreToolUse hook (Edit|Write): ask the user before modifying an Accepted ADR.
// ADR-0001: accepted ADRs are immutable; changes go into a new ADR that supersedes the old one.
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";

const ADR_FILE = /[\\/]docs[\\/]adr[\\/]\d{4}-[^\\/]+\.md$/;
const ACCEPTED = /\*\*상태:\*\*\s*Accepted/;

function readStdin() {
  try {
    return JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return {};
  }
}

const input = readStdin();
const filePath = input?.tool_input?.file_path ?? "";

if (!ADR_FILE.test(filePath) || !existsSync(filePath)) process.exit(0);
if (!ACCEPTED.test(readFileSync(filePath, "utf8"))) process.exit(0);

process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason:
        `${basename(filePath)}은(는) Accepted 상태의 ADR입니다. ` +
        "ADR-0001에 따라 내용을 바꾸려면 새 ADR을 작성하고 기존 ADR을 Superseded로 표시해야 합니다. " +
        "오타 수정이나 상태 표기 변경처럼 결정 내용이 바뀌지 않는 수정만 승인하세요.",
    },
  }),
);
