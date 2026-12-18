// Refresh grammars/tree-sitter-java.wasm from the tree-sitter-java npm package (ADR-0004).
// Usage: npm run grammar:update [-- <version>]
//
// `npm pack` only downloads the tarball: tree-sitter-java's native install script never runs.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const version = process.argv[2] ?? "0.23.5";
const grammars = fileURLToPath(new URL("../grammars/", import.meta.url));
const runtime = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).dependencies["web-tree-sitter"];

function run(cmd, args, cwd) {
  // npm on Windows is a .cmd shim that cannot be spawned without a shell; under `npm run`
  // npm_execpath points at npm's JS entry, which node can run directly.
  if (cmd === "npm" && process.env.npm_execpath) [cmd, args] = [process.execPath, [process.env.npm_execpath, ...args]];
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed:\n${r.stderr}`);
  return r.stdout.trim();
}

const work = mkdtempSync(join(tmpdir(), "grammar-"));
try {
  const tarball = run("npm", ["pack", `tree-sitter-java@${version}`, "--silent"], work).split("\n").pop();
  // relative paths only: GNU tar would read "C:\..." as a remote host
  run("tar", ["-xzf", tarball, "package/tree-sitter-java.wasm", "package/LICENSE"], work);
  copyFileSync(join(work, "package/tree-sitter-java.wasm"), join(grammars, "tree-sitter-java.wasm"));
  copyFileSync(join(work, "package/LICENSE"), join(grammars, "tree-sitter-java.LICENSE"));
} finally {
  rmSync(work, { recursive: true, force: true });
}

const wasm = readFileSync(join(grammars, "tree-sitter-java.wasm"));
const sha256 = createHash("sha256").update(wasm).digest("hex");
writeFileSync(
  join(grammars, "README.md"),
  `# grammars

Tree-sitter 문법 WASM 파일. 런타임 의존성에 네이티브 설치 단계를 두지 않으려고 저장소와 npm 패키지에 포함한다 ([ADR-0004](../docs/adr/0004-java-parser-web-tree-sitter.md)).

| 파일 | 출처 | 크기 | SHA-256 |
|---|---|---|---|
| \`tree-sitter-java.wasm\` | npm \`tree-sitter-java@${version}\` (MIT, \`tree-sitter-java.LICENSE\`) | ${wasm.length} B | \`${sha256}\` |

- 함께 쓰는 런타임: \`web-tree-sitter@${runtime}\`. 둘 중 하나를 바꾸면 \`npm test\`의 문법 로드 테스트로 ABI 호환을 확인한다.
- 갱신: \`npm run grammar:update -- <버전>\`. 이 파일도 함께 다시 생성된다.
`,
);
console.log(`tree-sitter-java@${version}: ${wasm.length} bytes, sha256 ${sha256}`);
