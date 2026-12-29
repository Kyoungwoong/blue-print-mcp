# blue-print-mcp

[한국어](README.md)

> An MCP server that reads the **actual source code** of a Java project, and tells AI coding agents about its architecture, its rule violations and the impact of a change.
>
> The npm package is **`java-blueprint-mcp`**. The similarly named `blueprint-mcp` is a different project.

**Status:** the planned roadmap (Phases 0–4) is done. The core engine (Java parsing → dependency graph → cycle detection) is a library. The MCP tools `get_dependency_graph`, `detect_architecture_violation`, `analyze_change_impact` and `compare_architecture` are served over stdio, and a Claude Code hook reports violations and the tests to run at the end of a turn that edited Java files. Rules live in `blueprint.yml` at the root of your project.

The design documents (ADRs) linked below are in Korean.

---

## The problem

When a project grows through "vibe coding" with an AI agent, the same things keep happening.

1. **The AI ignores the existing architecture rules.**
   It writes a controller that calls a repository directly, or a domain layer that depends on JPA or Spring, without a second thought. It does not mean to break the rules. It does not know them, because nothing tells it.
2. **The bigger the project, the harder it is to see the whole structure.**
   Neither a person nor an AI can hold a whole project in a context window, so both judge from a few files.
3. **The architecture document drifts away from the code.**
   It is written once and never updated. Once people cannot trust it, nobody reads it.
4. **It is hard to know how far a change reaches.**
   The AI makes a "small" edit to a shared class and moves on without checking what it affects.

### Why MCP, and not a plain CLI or API

Tools such as ArchUnit and jdeps already analyze dependencies and check rules. But they are **checks that people run afterwards**, in CI or in tests.

blue-print-mcp is meant to be **called by the AI agent itself, inside its work loop**.

```
 ┌──────────────── the AI agent's work loop ────────────────┐
 │                                                          │
 │  1. before writing code  →  look up rules and structure  │
 │  2. right after writing  →  detect violations            │
 │  3. before finishing     →  analyze the impact           │
 │                                                          │
 └──────────────────────────────────────────────────────────┘
```

So the main task is to design **output that an LLM can read and act on at once**, not a report for people. For example, it has to summarize within a context budget, and give the reason for a violation together with the way to fix it.

---

## Getting started

### 1. Requirements

- Node.js 22.18 or later
- git (only for `compare_architecture`)

The Java project you analyze does not have to be built, and you do not need a JDK.

### 2. Register the MCP server

Give the directory of your Java project as the argument. Without it, the server analyzes its working directory. With Claude Code, run this in your Java project:

```sh
claude mcp add blue-print -- npx -y java-blueprint-mcp /path/to/java-project
```

The first connection can take a few seconds longer, while the package is downloaded. You can also write it in `.mcp.json` yourself. Other MCP clients that support stdio servers take the same command and arguments.

```json
{
  "mcpServers": {
    "blue-print": {
      "command": "npx",
      "args": ["-y", "java-blueprint-mcp", "/path/to/java-project"]
    }
  }
}
```

### 3. Write the rules

`get_dependency_graph` and `analyze_change_impact` work without any rules. To find violations, put a `blueprint.yml` at the root of your Java project. This example has four layers and two rules.

```yaml
version: 1

layers:
  presentation:   { packages: ["..controller.."] }
  application:    { packages: ["..service.."] }
  domain:         { packages: ["..domain.."] }
  infrastructure: { packages: ["..repository.."] }

rules:
  - id: layer-direction
    type: layers
    allow:                                      # only the directions listed here
      presentation:   [application]
      application:    [domain, infrastructure]
      infrastructure: [domain]
      domain:         []
    reason: Controllers reach business logic only through services.

  - id: no-package-cycles
    type: no-cycles
    level: package
    reason: Package cycles block module separation.
```

- `..service..` is every package with a segment named `service`. `com.example.order..` is that package and everything below it.
- There are four kinds of rule: `layers` (directions between layers), `modules` (directions between business modules, and their public packages), `forbidden` (no dependency on certain packages) and `no-cycles`.
- A class that matches two layers is a configuration error. A class that matches none is reported as a warning.
- `reason` is printed with each violation, so that the agent knows which way to fix it.

Instead of writing it yourself, you can ask the agent: "Create a `blueprint.yml` that fits this project." The full syntax is in [ADR-0003](docs/adr/0003-rule-file-format.md).

### 4. Ask the agent

Say "run the architecture rule check", and the agent calls `detect_architecture_violation`. With the rules above, it gets a result like this:

```
Architecture check: 1 violation (1 error, 0 warnings) from 3 rules (2 without violations) on 4 source types.

## layer-direction [error] layers: 1 violation from 1 type. Controllers reach business logic only through services.
### presentation -> infrastructure (allowed: application)
- com.example.shop.order.controller.OrderController -> com.example.shop.order.repository.OrderRepository [import,uses] x2 (src/main/java/com/example/shop/order/controller/OrderController.java:3, :8)
```

If your project already has many violations, freeze them in a [baseline](#baseline-freezing-existing-violations) and see only the new ones. To have the agent get results without calling a tool, add the [hook](#agent-hook-claude-code).

---

## Usage in detail

The tools read only the directory you set when you registered the server, and take no path to another one as a parameter ([ADR-0008](docs/adr/0008-mcp-server-adapter.md)).

With a `blueprint.yml` at its root, the rules are checked, and **every tool analyzes only the `.java` files within `project.sourceRoots` and `exclude`** (`analyze_change_impact` alone adds test sources). If you set neither, the scope is `src/main/java` at any depth (`**/src/main/java`), without test sources (`**/src/test/**`) and Gradle's `buildSrc`, so single-module and multi-module projects both work as they are. If you set `sourceRoots` or `exclude`, exactly that scope is used and the default exclusions no longer apply, so add them if you need them ([ADR-0012](docs/adr/0012-default-source-roots.md)). It is a configuration error if the scope holds no `.java` file, or if an entry of `sourceRoots` matches no directory with `.java` files. If there is a `src/main/java` outside the scope, the error names it.

If there is no `blueprint.yml`, or its syntax or scope is broken so that the scope cannot be applied, `get_dependency_graph` analyzes the whole root including test code, and says how much of it is test code in the first line (for example `504 source types (172 in test code)`). The first line gives this count too when the scope in `blueprint.yml` includes tests. Test code here means the files under `src/test/java` (the same rule as the test sources of `analyze_change_impact` below). Types in folders with another name, such as `src/integrationTest/java`, are not in this count even if they are analyzed. For the rule file syntax see [ADR-0003](docs/adr/0003-rule-file-format.md), and for scope and output see [ADR-0010](docs/adr/0010-detect-violation-tool.md).

`analyze_change_impact` takes a list of changed file paths (such as the output of `git diff --name-only`). It lists the types that depend directly on the types in those files (with locations), the test types to run, and the types reached further away (with the distance and the type in between). This tool alone adds test sources to the scope above (files where the first `src/test/` in the path is followed by `java/`, without `buildSrc`), and it resolves names so that non-test code does not see test types. Impact is per type: whichever part of a type changed, every type that depends on it is listed ([ADR-0013](docs/adr/0013-change-impact-tool.md)).

`compare_architecture` takes a git base (`base`: a branch, tag or commit). It compares the point where the current branch left that base (the merge-base of `base` and `HEAD`) with the working tree, uncommitted edits included ([ADR-0018](docs/adr/0018-compare-architecture.md)). Nothing is stored for the base: it is read from git and analyzed at each call.

- It lists, in this order: new violations and violation entries that are gone (with the same keys as the baseline), package dependencies that appeared or disappeared (with up to 3 type dependencies as evidence, and locations), types that appeared or disappeared, and the change in type dependencies within package dependencies present on both sides. Dependencies on external libraries are not compared. The first line also gives the number of violations that were already there at the base. A cycle has one gone entry for each dependency in it, so when the number of violations differs from the number of entries, it is given in parentheses.
- Both points are judged by the **current** `blueprint.yml` and its scope, and the baseline file is not used. If `blueprint.yml` was different at the base, the output says so. If the current rules cannot be applied to the base (for example because a type that existed only there matches two layers), only the violations are left out, with the reason.
- git is only read (`rev-parse`, `merge-base`, `ls-tree`, `cat-file`). The working tree, the index and branches are not touched, and in a partial clone no objects are downloaded (`--no-lazy-fetch`; if your git is too old to know this option, you are told to upgrade it). If a shallow clone has no common ancestor, you are told to run `git fetch --unshallow`. If a partial clone lacks the objects of the base, you are told to run `git fetch --refetch --no-filter origin` (this downloads the whole history again without a filter; a plain `git fetch` does not fill them in).
- Files inside submodules that existed at the base, and symbolic links, are not compared. Files of a submodule that the branch adds appear as new types. The analyzed root may be a subdirectory of the repository.
- The cursor holds the commit that was compared, so if `base` moves while you fetch the next page, the same commit is used (the first line says so). Give the same `base` again with the cursor.

### When the rule file does not match the code

If a package was renamed, or a pattern has a typo, the rules on that layer have nothing to check and always pass. `detect_architecture_violation` tells you about this ([ADR-0021](docs/adr/0021-unmatched-selectors.md)).

- **Selectors of a layer, a module or a `forbidden.from` that match no class:** the first line gives their number, and "unmatched selectors" shows the line number and the patterns. They do not count as violations, and the other rules are checked as usual. If you wrote the layer ahead for a package you have yet to create, leave it as it is. The agent, too, is told to ask you instead of deleting it unless a package was renamed or mistyped. Selectors used only by rules that are off are not reported.
- **A `basePackage` that holds no type:** nothing would be left to check, so this is a configuration error.
- A typo in a pattern written directly in `forbidden.to` cannot be found. It looks the same as the normal state, where nobody uses the forbidden library. One dead pattern among several is not reported either.
- The hook and `compare_architecture` do not report empty selectors. If a branch renames a package and does not update `blueprint.yml`, violations may look fixed in the comparison.

### Checking a design document

There is no separate tool that checks a prose design document against the code. Ask the agent: "Check whether `docs/architecture.md` matches the current code, and show me where it does not, with evidence." It looks up the packages in the document with `get_dependency_graph`. Structure that must always hold is better written as rules in `blueprint.yml` than in prose. Those are compared with the code at every call of `detect_architecture_violation` and, with the hook, for the types the agent edited ([ADR-0020](docs/adr/0020-drop-check-document-drift.md)).

### Baseline: freezing existing violations

A project that adopts rules for the first time already has violations. If you freeze them in a baseline, `detect_architecture_violation` and the hook show only the **new violations** that appear afterwards ([ADR-0016](docs/adr/0016-violation-baseline.md)).

```sh
npm install -g java-blueprint-mcp
node "$(npm root -g)/java-blueprint-mcp/dist/cli/main.js" baseline --root /path/to/java-project
```

- It writes `blueprint-baseline.json` at the root. Commit it together with `blueprint.yml`. Entries are sorted and written one per line, so diffs and merge conflicts show up entry by entry.
- The command runs a file of the globally installed package with `node` (`npm root -g` prints where it is). Only the MCP server can be run through `npx` ([ADR-0022](docs/adr/0022-npm-package.md)).
- Without `--root`, the current directory is used. Running it again rewrites the file and prints how many entries were added and removed.
- If `blueprint.yml` is missing or has a problem, nothing is written and the exit code is not 0.
- A key is the unit that the rule judges. For a dependency violation it is a pair of types, for a class in no layer or module it is that type, and for a cycle it is each edge at that level. So when a frozen cycle gains an edge, that is a new violation, and the new edge is marked `(new)`. Package and module cycles go by pairs of packages or modules, so more type dependencies along a frozen package edge are not a new violation.
- `detect_architecture_violation` gives the number of frozen violations in its summary, and with `baseline: "all"` it also shows them, marked `(frozen)`. Entries that match no violation any more, because it was fixed, are reported as "stale baseline entries". Running the baseline command again drops them, but it also freezes the new violations there are at that moment. If the rule of such an entry uses a selector that matches no class, the violation may only look fixed, so the output says to check the selector first.
- If the file cannot be read (a JSON error, an unknown `version`, a malformed entry), all violations are shown without a baseline, with the reason in one line.
- The MCP tools and the hook never write this file. Freezing is a person's decision.
- **Do not have an agent run this command**, and do not put it on a list of allowed commands. An agent that runs it freezes the violations it has just made, and they vanish from the report. This note and code review are the only safeguards, so look at the diff of `blueprint-baseline.json` in pull requests.

### Agent hook (Claude Code)

This hook gives the agent results at the end of a turn that edited Java files, even if it called no tool ([ADR-0014](docs/adr/0014-agent-hook-integration.md)). At each edit (PostToolUse) it only records the `.java` path. At the end of the turn (Stop) it analyzes once, for all files edited since the last report. If there is something to say, the agent continues once more and receives the following, within 4,000 characters:

- rule violations that start from the changed types
- the tests to run
- the number of direct dependents of each changed type

If there are no violations, tests or direct dependents, it does nothing. If the analysis fails or runs out of time, it does not block the agent.

Install the package globally (`npm install -g java-blueprint-mcp`) and add this to `.claude/settings.json` (or `~/.claude/settings.json`). Replace `<npm root -g>` with the path that command prints. Use `/` in Windows paths too. Written as `command` and `args`, it does not go through a shell, so paths need no quoting on Windows either (`node` must be on the PATH).

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit",
        "hooks": [{ "type": "command", "command": "node", "args": ["<npm root -g>/java-blueprint-mcp/dist/hook/main.js", "record"], "timeout": 10 }]
      }
    ],
    "Stop": [
      {
        "hooks": [{ "type": "command", "command": "node", "args": ["<npm root -g>/java-blueprint-mcp/dist/hook/main.js", "report"], "timeout": 60 }]
      }
    ]
  }
}
```

- The analyzed root is Claude Code's project directory (`CLAUDE_PROJECT_DIR`). If you registered the MCP server for a subdirectory, add `"--root", "/path/to/java-project"` after `report` to give the same directory. Files outside the root are dropped.
- Records are kept in `blue-print-hook/<session>.txt` in the operating system's temporary directory, and records older than 7 days are deleted.
- Files changed through Bash (sed, `git checkout`, formatters and so on) are not recorded.
- With a baseline (`blueprint-baseline.json`), only the new violations of the changed types are reported. Without one, violations those types already had are reported too.

### Analysis cache

The MCP server, the hook and the `baseline` command keep the parsing result of each file in `.blueprint/cache/java-facts.json` under the analyzed root, by content hash. Files whose content has not changed are not parsed again ([ADR-0017](docs/adr/0017-analysis-cache.md)).

- The result is the same as without the cache. The cache only skips parsing.
- `.blueprint/cache/` comes with its own `.gitignore` that keeps it out of git, so you do not have to change your project's `.gitignore`.
- When the grammar, the parser runtime, or the parsing and extraction code changes, the whole cache is dropped and filled again. Entries not used for more than 7 days are deleted.
- In a directory that cannot be written (such as a read-only checkout), everything works without the cache. After one failure the process does not try to write again, and the MCP server leaves one line about it on stderr. It tries again after a restart.
- To turn it off, set the environment variable `BLUEPRINT_CACHE=off`. Even then no file is parsed twice within one run, and the MCP server keeps parsing results in memory.
- The MCP tools use this cache but keep `readOnlyHint: true`, because they do not change the files you manage, such as sources, rules and the baseline.

---

## MCP tools

| Tool | What it does | Added in |
|---|---|---|
| `get_dependency_graph` | Look up dependencies between packages and classes | Phase 2 |
| `detect_architecture_violation` | Find violations of your own rules | Phase 2 |
| `analyze_change_impact` | From a list of changed files, find the affected types and the tests to run | Phase 3 |
| `compare_architecture` | Compare the structure at a git base (merge-base) with the working tree | Phase 4 |

---

## Technical challenges

- AST-based static analysis of Java sources (parsing Java from TypeScript)
- Building the dependency graph and finding cycles (SCC)
- Incremental analysis from git diffs, and caching by file hash
- Comparing the architecture between versions (no stored snapshots: the base is analyzed from git when asked)
- An engine for user-defined architecture rules (`blueprint.yml`)
- **Output designed for LLMs**: fitting a graph of thousands of nodes into a context budget

Design decisions are recorded as ADRs in [`docs/adr/`](docs/adr/) (in Korean).

---

## Roadmap

- [x] **Phase 0**: scope, repository setup, rule file format
- [x] **Phase 1**: the core engine without MCP (Java parsing → dependency graph → cycle detection)
- [x] **Phase 2**: a minimal MCP server (`get_dependency_graph`, `detect_architecture_violation`) + dogfooding
- [x] **Phase 3**: `analyze_change_impact` and the agent hook + dogfooding
- [x] **Phase 4** ([ADR-0015](docs/adr/0015-phase4-scope.md)): baseline (freezing existing violations, [ADR-0016](docs/adr/0016-violation-baseline.md)) → analysis cache (reusing per-file parsing results, [ADR-0017](docs/adr/0017-analysis-cache.md)) → `compare_architecture` (a git base against the working tree, [ADR-0018](docs/adr/0018-compare-architecture.md)). `analyze_architecture` is not built, because the existing tools are enough ([ADR-0019](docs/adr/0019-drop-analyze-architecture.md))

Phase 5 of the first plan (`check_document_drift`, finding where design documents and code disagree) is not built either, because the existing tools are enough ([ADR-0020](docs/adr/0020-drop-check-document-drift.md)).

## Tech stack

- Written in TypeScript (Node.js)
- Analyzes Java (Spring projects first)

## Development

```sh
git clone https://github.com/Kyoungwoong/blue-print-mcp.git
cd blue-print-mcp
npm install
npm run build
npm run typecheck
npm test
npm run test:hooks
```

Run the built server with `node dist/mcp/main.js /path/to/java-project`. Pull requests run the same checks on Windows, Linux and macOS. Before a change to the design, read the related ADR in [`docs/adr/`](docs/adr/).

## License

[MIT](LICENSE). The bundled Java grammar (`grammars/tree-sitter-java.wasm`) comes from tree-sitter-java, and its MIT license notice is in [`grammars/tree-sitter-java.LICENSE`](grammars/tree-sitter-java.LICENSE).
