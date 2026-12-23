// compare_architecture (ADR-0018): small git repositories built per test, expectations written by hand.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { compareWithBase, type BaseComparison } from "../src/compare.ts";
import { compareArchitecture } from "../src/core/compare.ts";
import { GraphBuilder } from "../src/core/graph.ts";
import { cursorCommit, renderComparison, renderGitError } from "../src/core/output/compare-view.ts";
import { selectJavaPaths } from "../src/project.ts";
import { createServer } from "../src/mcp/server.ts";
import type { GitError } from "../src/git.ts";

const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** The environment without GIT_* variables, so a run from inside a git hook cannot act on the outer repository. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_")));

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: cleanEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function newRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "bp-compare-"));
  made.push(dir);
  git(dir, "init", "-q", "-b", "trunk");
  git(dir, "config", "user.name", "test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "config", "commit.gpgsign", "false");
  return dir;
}

function write(dir: string, path: string, content: string) {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

const commit = (dir: string, message: string) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
};

const BLUEPRINT = `version: 1
project:
  basePackage: com.shop
layers:
  domain:
    packages: ["..domain.."]
  app:
    packages: ["..app.."]
  infra:
    packages: ["..infra.."]
  util:
    packages: ["..util.."]
rules:
  - id: layer-direction
    type: layers
    allow:
      app: [domain, util]
      infra: [domain]
      domain: []
      util: []
    reason: The domain knows nothing of the application.
`;

const J = "src/main/java/com/shop";
const ORDER_SERVICE = "package com.shop.app;\nimport com.shop.domain.Order;\npublic class OrderService {\n  Order order;\n}\n";

/**
 * The project sits in shop/ of the repository. At the base: Order -> OrderService breaks
 * layer-direction, Legacy -> Util is the only app -> util dependency, and two copies of a type sit in
 * directories the walk skips. On work, after trunk moved on: Order is fixed and Legacy deleted
 * (committed), Price -> OrderService breaks the rule again and infra appears (uncommitted), and
 * OrderService only changes its line endings.
 */
function scenario() {
  const repo = newRepo();
  const p = (path: string) => `shop/${path}`;
  write(repo, p("blueprint.yml"), BLUEPRINT);
  write(repo, p(`${J}/domain/Order.java`), "package com.shop.domain;\nimport com.shop.app.OrderService;\npublic class Order {\n  OrderService service;\n}\n");
  write(repo, p(`${J}/app/OrderService.java`), ORDER_SERVICE);
  write(repo, p(`${J}/app/Legacy.java`), "package com.shop.app;\nimport com.shop.util.Util;\npublic class Legacy {\n  Util util;\n}\n");
  write(repo, p(`${J}/util/Util.java`), "package com.shop.util;\npublic class Util {}\n");
  write(repo, p(`node_modules/pkg/${J}/app/Hidden.java`), "package com.shop.app;\npublic class Hidden {}\n");
  write(repo, p(`build/${J}/app/Generated.java`), "package com.shop.app;\npublic class Generated {}\n");
  write(repo, "README.md", "outside the project\n");
  commit(repo, "base");
  const forked = git(repo, "rev-parse", "HEAD");

  git(repo, "switch", "-q", "-c", "work");
  write(repo, p(`${J}/domain/Order.java`), "package com.shop.domain;\npublic class Order {\n}\n");
  rmSync(join(repo, p(`${J}/app/Legacy.java`)));
  commit(repo, "fix order, drop legacy");

  git(repo, "switch", "-q", "trunk");
  write(repo, p(`${J}/app/Extra.java`), "package com.shop.app;\npublic class Extra {}\n");
  commit(repo, "trunk moves on");
  const trunk = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "-q", "work");

  write(repo, p(`${J}/domain/Price.java`), "package com.shop.domain;\nimport com.shop.app.OrderService;\npublic class Price {\n  OrderService service;\n}\n");
  write(repo, p(`${J}/infra/Repo.java`), "package com.shop.infra;\nimport com.shop.domain.Order;\npublic class Repo {\n  Order order;\n}\n");
  write(repo, p(`${J}/app/OrderService.java`), ORDER_SERVICE.replace(/\n/g, "\r\n"));
  return { repo, root: join(repo, "shop"), forked, trunk };
}

const ok = (r: BaseComparison | { error: GitError }): BaseComparison => {
  if ("error" in r) assert.fail(`git failed: ${r.error.kind} ${r.error.detail}`);
  return r;
};
const failure = (r: BaseComparison | { error: GitError }): GitError => {
  if (!("error" in r)) assert.fail("expected a git failure");
  return r.error;
};
const ids = (nodes: readonly { id: string }[]) => nodes.map((n) => n.id);
const pairs = (changes: readonly { from: string; to: string }[]) => changes.map((c) => `${c.from} -> ${c.to}`);

describe("compareWithBase", () => {
  const s = scenario();

  test("compares the working tree with the merge base, not with where trunk is now", async () => {
    const r = ok(await compareWithBase(s.root, "trunk"));
    assert.equal(r.commit, s.forked);
    assert.equal(r.baseCommit, s.trunk);
    assert.equal(r.mergeBases, 1);
    assert.equal(r.blueprint, "same");
    // Order changed, Price and Repo added, Legacy deleted; OrderService only changed line endings.
    assert.equal(r.changedFiles, 4);
    const c = r.comparison;
    // Extra exists only on trunk after the fork, so it is not "gone"; Hidden and Generated sit in skipped directories at both points.
    assert.deepEqual(ids(c.types.added), ["com.shop.domain.Price", "com.shop.infra.Repo"]);
    assert.deepEqual(ids(c.types.removed), ["com.shop.app.Legacy"]);
    assert.deepEqual(pairs(c.namespaces.added), ["com.shop.infra -> com.shop.domain"]);
    assert.deepEqual(pairs(c.namespaces.removed), ["com.shop.app -> com.shop.util"]);
    // domain -> app stays: Order's dependency went, Price's came.
    assert.deepEqual(c.namespaces.shifted, [{ from: "com.shop.domain", to: "com.shop.app", added: 1, removed: 1 }]);
    assert.deepEqual(ids(c.namespaces.removed[0]!.dependencies.map((d) => ({ id: `${d.from} -> ${d.to}` }))), ["com.shop.app.Legacy -> com.shop.util.Util"]);
    assert.equal(c.namespaces.removed[0]!.dependencies[0]!.locations[0]?.file, `${J}/app/Legacy.java`);
    assert.ok("applied" in c.violations);
    const v = c.violations;
    if (!("applied" in v)) return;
    assert.deepEqual(v.applied.fresh.map((x) => x.kind === "layer" ? `${x.from} -> ${x.to}` : x.kind), ["com.shop.domain.Price -> com.shop.app.OrderService"]);
    assert.deepEqual(v.applied.stale.map((e) => (e.kind === "unassigned" ? e.type : `${e.from} -> ${e.to}`)), ["com.shop.domain.Order -> com.shop.app.OrderService"]);
  });

  test("renders new violations, gone entries, package dependencies and types in that order", async () => {
    const r = ok(await compareWithBase(s.root, "trunk"));
    const { baseGraph, currentGraph, comparison, ...subject } = r;
    const out = renderComparison(subject, baseGraph, currentGraph, comparison);
    assert.equal(out.ok, true);
    const first = out.text.split("\n")[0]!;
    assert.match(first, new RegExp(`^Compared with "trunk" \\(merge base ${s.forked.slice(0, 7)}\\) -> working tree: 4 source files changed;`));
    assert.match(first, /violations \+1 new, 1 gone entry, 0 already at the base; package dependencies \+1 -1 \(1 changed inside\); types \+2 -1\./);
    // ADR-0018: violations, package dependencies, types, then the counts inside package dependencies both points have.
    const order = ["## New: ", "## Gone: 1 violation entry", "## New package dependencies: 1.", "## Gone package dependencies: 1.", "## New types: 2.", "## Gone types: 1", "## Package dependencies both points have"];
    const at = order.map((h) => out.text.indexOf(h));
    assert.ok(at.every((i) => i > 0), `missing a group: ${JSON.stringify(at)}`);
    assert.deepEqual([...at].sort((a, b) => a - b), at);
    assert.match(out.text, /rule "layer-direction" layer: com\.shop\.domain\.Order -> com\.shop\.app\.OrderService/);
    assert.match(out.text, /Legacy -> Util .*\(src\/main\/java\/com\/shop\/app\/Legacy\.java:/);
  });

  test("narrows by namespace and section, and keeps both in the scope line", async () => {
    const r = ok(await compareWithBase(s.root, "trunk"));
    const { baseGraph, currentGraph, comparison, ...subject } = r;
    const out = renderComparison(subject, baseGraph, currentGraph, comparison, { query: { namespaces: ["com.shop.util"], section: "dependencies" } });
    assert.match(out.text.split("\n")[0]!, /violations \+0 new, 0 gone entries, 0 already at the base; package dependencies \+0 -1; types \+0 -0\. Scope: namespaces=\["com\.shop\.util"\] section="dependencies"\./);
    assert.ok(!out.text.includes("## New types"));
    const unknown = renderComparison(subject, baseGraph, currentGraph, comparison, { query: { namespaces: ["com.shop.nowhere"] } });
    assert.equal(unknown.ok, false);
  });

  test("a long base name does not push the scope out of the first line", async () => {
    const r = ok(await compareWithBase(s.root, "trunk"));
    const { baseGraph, currentGraph, comparison, ...subject } = r;
    const out = renderComparison({ ...subject, base: `feature/${"long-name-".repeat(15)}` }, baseGraph, currentGraph, comparison, { query: { section: "types" } });
    assert.match(out.text.split("\n")[0]!, new RegExp(`^Compared with "feature/long-name-.*…" \\(merge base ${s.forked.slice(0, 7)}\\).* Scope: section="types"\\.$`));
  });

  test("a type that exists only at the base still counts as a known namespace", async () => {
    // com.shop.util has a type at both points; com.shop.app's Legacy only at the base: both narrow fine.
    const r = ok(await compareWithBase(s.root, "trunk"));
    const { baseGraph, currentGraph, comparison, ...subject } = r;
    assert.equal(renderComparison(subject, baseGraph, currentGraph, comparison, { query: { namespaces: ["com.shop.app"] } }).ok, true);
  });

  test("a pinned commit is compared with instead of the merge base", async () => {
    const r = ok(await compareWithBase(s.root, "trunk", { commit: s.trunk }));
    assert.equal(r.commit, s.trunk);
    assert.equal(r.mergeBases, 1);
    assert.equal(r.moved, s.forked);
    // From trunk's tip, Extra is gone too.
    assert.deepEqual(ids(r.comparison.types.removed), ["com.shop.app.Extra", "com.shop.app.Legacy"]);
    assert.equal(failure(await compareWithBase(s.root, "trunk", { commit: "0".repeat(40) })).kind, "unknown-commit");
  });

  test("a base that names nothing, looks like an option, or names a range is refused before any comparison", async () => {
    assert.equal(failure(await compareWithBase(s.root, "nowhere")).kind, "unknown-base");
    assert.equal(failure(await compareWithBase(s.root, "--output=x")).kind, "invalid-base");
    // A range would shift rev-parse's lines and compare HEAD with the working tree, silently.
    assert.equal(failure(await compareWithBase(s.root, "trunk...HEAD")).kind, "invalid-base");
    assert.equal(failure(await compareWithBase(s.root, "trunk..HEAD")).kind, "invalid-base");
    // Other notations for several commits fail too (git refuses them with ^{commit}; the line count would catch the rest).
    assert.ok(["invalid-base", "unknown-base"].includes(failure(await compareWithBase(s.root, "HEAD^!")).kind));
  });

  test("git variables of the caller's environment do not point the comparison elsewhere", async () => {
    const other = newRepo();
    write(other, "x.txt", "other\n");
    commit(other, "other");
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = join(other, ".git");
    process.env.GIT_WORK_TREE = other;
    try {
      const r = ok(await compareWithBase(s.root, "trunk"));
      assert.equal(r.commit, s.forked);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("blueprint.yml changed since the base is reported, and both points use the current one", async () => {
    const repo = newRepo();
    write(repo, "blueprint.yml", BLUEPRINT);
    write(repo, `${J}/domain/Order.java`, "package com.shop.domain;\nimport com.shop.app.OrderService;\npublic class Order {\n  OrderService service;\n}\n");
    write(repo, `${J}/app/OrderService.java`, ORDER_SERVICE);
    commit(repo, "base");
    write(repo, "blueprint.yml", BLUEPRINT.replace("domain: []", "domain: [app]"));
    const r = ok(await compareWithBase(repo, "trunk"));
    assert.equal(r.blueprint, "changed");
    assert.equal(r.changedFiles, 0);
    // The current rules allow domain -> app, so the violation is gone at neither point: nothing to report.
    const v = r.comparison.violations;
    assert.ok("applied" in v && v.applied.fresh.length === 0 && v.applied.stale.length === 0);
    const { baseGraph, currentGraph, comparison, ...subject } = r;
    const out = renderComparison(subject, baseGraph, currentGraph, comparison);
    assert.match(out.text, /no architectural change/);
    assert.match(out.text, /blueprint\.yml differs at the base; both points were judged by the current one\./);
  });

  test("the first line says how many violations the gone entries were, and how many were there before", async () => {
    // Three packages in one cycle (domain <-> app <-> infra), and Util -> Repo, which nobody touches.
    const repo = newRepo();
    write(repo, "blueprint.yml", `${BLUEPRINT}  - id: no-package-cycles\n    type: no-cycles\n    level: package\n`);
    const source = (path: string, name: string, uses: string[]) =>
      write(repo, `${J}/${path}/${name}.java`, `package com.shop.${path};\n${uses.map((u) => `import com.shop.${u};\n`).join("")}public class ${name} {\n${uses.map((u, i) => `  ${u.split(".").pop()} f${i};\n`).join("")}}\n`);
    source("domain", "Order", ["app.OrderService"]);
    source("app", "OrderService", ["domain.Order", "infra.Repo"]);
    source("infra", "Repo", ["app.OrderService"]);
    source("util", "Util", ["infra.Repo"]);
    commit(repo, "base");
    const firstLine = async (query: { namespaces?: string[] } = {}) => {
      const r = ok(await compareWithBase(repo, "trunk"));
      const { baseGraph, currentGraph, comparison, ...subject } = r;
      const out = renderComparison(subject, baseGraph, currentGraph, comparison, { query });
      return { first: out.text.split("\n")[0]!, text: out.text };
    };
    // Order -> OrderService, OrderService -> Repo, Repo -> OrderService and Util -> Repo break layer-direction; the cycle is one more.
    assert.match((await firstLine()).first, /no architectural change \(types, package dependencies and violations are the same; 5 violations already at the base\)\./);

    // The cycle only shrinks (infra no longer uses app): its two entries on infra go, the violation stays.
    source("infra", "Repo", []);
    const shrunk = await firstLine();
    // Repo -> OrderService is fixed as a whole, so three entries are gone but only one violation.
    assert.match(shrunk.first, /violations \+0 new, 3 gone entries \(1 violation\), 4 already at the base;/);
    assert.match(shrunk.text, /## Gone: 3 violation entries of the base no longer violated \(1 violation; a cycle has an entry for each dependency in it\)/);

    // Now the cycle is gone too: its four entries are one violation.
    source("domain", "Order", []);
    assert.match((await firstLine()).first, /violations \+0 new, 6 gone entries \(3 violations\), 2 already at the base;/);
    // Narrowed: Util -> Repo and OrderService -> Repo touch infra; of the gone ones, Repo -> OrderService and the cycle.
    assert.match((await firstLine({ namespaces: ["com.shop.infra"] })).first, /violations \+0 new, 3 gone entries \(2 violations\), 2 already at the base;/);
  });

  test("when the current rules cannot be applied at the base, violations are not compared but the rest is", async () => {
    const repo = newRepo();
    write(repo, "blueprint.yml", BLUEPRINT);
    write(repo, `${J}/app/OrderService.java`, ORDER_SERVICE);
    write(repo, `${J}/domain/Order.java`, "package com.shop.domain;\npublic class Order {}\n");
    // At the base a type sits in both the domain and the app layer.
    write(repo, `${J}/domain/app/Both.java`, "package com.shop.domain.app;\npublic class Both {}\n");
    commit(repo, "base");
    rmSync(join(repo, `${J}/domain/app/Both.java`));
    const r = ok(await compareWithBase(repo, "trunk"));
    const v = r.comparison.violations;
    assert.ok("unavailable" in v && v.unavailable === "base");
    assert.deepEqual(ids(r.comparison.types.removed), ["com.shop.domain.app.Both"]);
    const { baseGraph, currentGraph, comparison, ...subject } = r;
    const out = renderComparison(subject, baseGraph, currentGraph, comparison);
    assert.match(out.text.split("\n")[0]!, /violations not compared; .* types \+0 -1\./);
    assert.match(out.text, /cannot be applied at the base: /);
  });

  test("a basePackage whose first classes the branch adds is no problem at the base; one without classes now is (ADR-0021)", async () => {
    const repo = newRepo();
    write(repo, "blueprint.yml", BLUEPRINT);
    write(repo, "src/main/java/com/old/Thing.java", "package com.old;\npublic class Thing {}\n");
    commit(repo, "base");
    write(repo, `${J}/app/OrderService.java`, "package com.shop.app;\npublic class OrderService {}\n");
    write(repo, `${J}/domain/Order.java`, "package com.shop.domain;\nimport com.shop.app.OrderService;\npublic class Order {\n  OrderService service;\n}\n");
    const firstLine = async () => {
      const r = ok(await compareWithBase(repo, "trunk"));
      const { baseGraph, currentGraph, comparison, ...subject } = r;
      return { violations: comparison.violations, first: renderComparison(subject, baseGraph, currentGraph, comparison).text.split("\n")[0]! };
    };
    assert.match((await firstLine()).first, /violations \+1 new, 0 gone entries, 0 already at the base;/);

    write(repo, "blueprint.yml", BLUEPRINT.replace("com.shop", "com.shpo"));
    const typo = await firstLine();
    assert.ok("unavailable" in typo.violations && typo.violations.unavailable === "current");
    assert.match(typo.first, /violations not compared;/);
  });

  test("without a usable blueprint.yml the base takes every .java file too", async () => {
    const repo = newRepo();
    write(repo, "blueprint.yml", "version: 1\nproject:\n  sourceRoots: [nowhere]\n");
    write(repo, `${J}/app/OrderService.java`, ORDER_SERVICE);
    write(repo, "tools/Gen.java", "package tools;\npublic class Gen {}\n");
    commit(repo, "base");
    const r = ok(await compareWithBase(repo, "trunk"));
    // The current side falls back to all .java files; so must the base, or both types would look new.
    assert.deepEqual(ids(r.comparison.types.added), []);
    assert.deepEqual(ids(r.comparison.types.removed), []);
    assert.ok("unavailable" in r.comparison.violations && r.comparison.violations.unavailable === "current");
    assert.ok(r.blueprintProblems! > 0);
  });

  test("files inside a submodule of the base are compared at neither point", async () => {
    const repo = newRepo();
    write(repo, `${J}/app/OrderService.java`, ORDER_SERVICE);
    commit(repo, "base");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${git(repo, "rev-parse", "HEAD")},${J}/vendor`);
    git(repo, "commit", "-q", "-m", "submodule");
    write(repo, `${J}/vendor/Vendored.java`, "package com.shop.vendor;\npublic class Vendored {}\n");
    const r = ok(await compareWithBase(repo, "HEAD"));
    assert.deepEqual(ids(r.comparison.types.added), []);
    assert.equal(r.changedFiles, 0);
  });

  test("a basePackage whose classes all sit in a submodule is no problem in blueprint.yml (ADR-0021)", async () => {
    const repo = newRepo();
    write(repo, "blueprint.yml", BLUEPRINT);
    write(repo, "src/main/java/com/tool/Tool.java", "package com.tool;\npublic class Tool {}\n");
    commit(repo, "base");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${git(repo, "rev-parse", "HEAD")},lib`);
    git(repo, "commit", "-q", "-m", "submodule");
    // Not checked out: nothing is left out of the comparison, so a basePackage without classes is a problem.
    const missing = ok(await compareWithBase(repo, "HEAD")).comparison.violations;
    assert.ok("unavailable" in missing && missing.unavailable === "current");

    write(repo, `lib/${J}/domain/Order.java`, "package com.shop.domain;\npublic class Order {}\n");
    const { baseGraph, currentGraph, comparison, ...subject } = ok(await compareWithBase(repo, "HEAD"));
    assert.ok(!("unavailable" in comparison.violations), JSON.stringify(comparison.violations));
    assert.match(renderComparison(subject, baseGraph, currentGraph, comparison).text, /no architectural change \(types, package dependencies and violations are the same\)\./);

    // Left-out files do not excuse a basePackage that holds no class there either.
    write(repo, "blueprint.yml", BLUEPRINT.replace("com.shop", "com.shpo"));
    const typo = ok(await compareWithBase(repo, "HEAD")).comparison.violations;
    assert.ok("unavailable" in typo && typo.unavailable === "current", JSON.stringify(typo));
    assert.match(typo.problem ?? "", /^"com\.shpo" holds none of the 1 source type,/);
  });
});

describe("git failures", () => {
  test("no repository, no commit, no common history, a shallow clone", async () => {
    const plain = mkdtempSync(join(tmpdir(), "bp-compare-plain-"));
    made.push(plain);
    // A temporary directory may sit inside some repository on a developer machine; ceiling the search.
    const prev = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = dirname(plain);
    try {
      assert.equal(failure(await compareWithBase(plain, "main")).kind, "not-repository");
    } finally {
      if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prev;
    }

    const empty = newRepo();
    assert.equal(failure(await compareWithBase(empty, "trunk")).kind, "no-head");

    const repo = newRepo();
    write(repo, `${J}/app/A.java`, "package com.shop.app;\npublic class A {}\n");
    commit(repo, "one");
    git(repo, "switch", "-q", "--orphan", "other");
    write(repo, `${J}/app/B.java`, "package com.shop.app;\npublic class B {}\n");
    commit(repo, "unrelated");
    assert.equal(failure(await compareWithBase(repo, "trunk")).kind, "unrelated");

    git(repo, "switch", "-q", "trunk");
    git(repo, "switch", "-q", "-c", "work");
    write(repo, `${J}/app/C.java`, "package com.shop.app;\npublic class C {}\n");
    commit(repo, "two");
    const shallow = mkdtempSync(join(tmpdir(), "bp-compare-shallow-"));
    made.push(shallow);
    const url = `file:///${repo.replace(/\\/g, "/").replace(/^\//, "")}`;
    const cloned = spawnSync("git", ["clone", "-q", "--depth", "1", "--no-single-branch", "-b", "work", url, shallow], { encoding: "utf8", env: cleanEnv() });
    assert.equal(cloned.status, 0, cloned.stderr);
    git(shallow, "config", "core.autocrlf", "false");
    assert.equal(failure(await compareWithBase(shallow, "origin/trunk")).kind, "shallow");
  });

  test("a base that names a tree or a directory names no commit", async () => {
    const repo = newRepo();
    write(repo, `${J}/app/A.java`, "package com.shop.app;\npublic class A {}\n");
    commit(repo, "one");
    assert.equal(failure(await compareWithBase(repo, "trunk^{tree}")).kind, "unknown-base");
    assert.equal(failure(await compareWithBase(repo, "trunk:src")).kind, "unknown-base");
  });

  test("a partial clone without the base's objects: nothing is fetched, and the advised command works", async () => {
    const repo = newRepo();
    git(repo, "config", "uploadpack.allowFilter", "true");
    write(repo, `${J}/app/A.java`, "package com.shop.app;\npublic class A {}\n");
    commit(repo, "one");
    git(repo, "switch", "-q", "-c", "work");
    write(repo, `${J}/app/A.java`, "package com.shop.app;\npublic class A {\n  int x;\n}\n");
    commit(repo, "two");
    const url = `file:///${repo.replace(/\\/g, "/").replace(/^\//, "")}`;
    // Without the base's file contents, and without its directory listings either.
    for (const filter of ["blob:none", "tree:0"]) {
      const partial = mkdtempSync(join(tmpdir(), "bp-compare-partial-"));
      made.push(partial);
      const cloned = spawnSync("git", ["clone", "-q", `--filter=${filter}`, "-b", "work", url, partial], { encoding: "utf8", env: cleanEnv() });
      assert.equal(cloned.status, 0, cloned.stderr);
      const error = failure(await compareWithBase(partial, "origin/trunk"));
      assert.equal(error.kind, "missing-object", filter);
      const advised = /git (fetch [^,;()]*origin)/.exec(renderGitError(error, "origin/trunk").text)?.[1];
      assert.ok(advised, "the error names a command");
      git(partial, ...advised.split(" "));
      assert.equal(ok(await compareWithBase(partial, "origin/trunk")).changedFiles, 1, filter);
    }
  });

  test("every failure says what to do, and none is a plain parameter error but a bad base", () => {
    for (const kind of ["no-git", "old-git", "not-repository", "unsafe-repository", "no-head", "unknown-commit", "shallow", "unrelated", "missing-object", "failed"] as const) {
      const out = renderGitError({ kind, detail: "said" }, "main");
      assert.equal(out.ok, false, kind);
      assert.match(out.text, /\S/);
    }
    assert.match(renderGitError({ kind: "shallow", detail: "" }, "main").text, /git fetch --unshallow/);
    assert.match(renderGitError({ kind: "old-git", detail: "" }, "main").text, /update git/);
    assert.match(renderGitError({ kind: "unknown-base", detail: "" }, "nope").text, /"nope" names no commit/);
  });
});

describe("the base-side walk", () => {
  test("skips the same directories as the file system walk", () => {
    const tree: Record<string, { name: string; kind: "file" | "directory" | "other" }[]> = {
      "": [
        { name: "pom.xml", kind: "file" },
        { name: "target", kind: "directory" },
        { name: "src", kind: "directory" },
        { name: ".git", kind: "directory" },
        { name: "lib", kind: "directory" },
      ],
      target: [{ name: "T.java", kind: "file" }],
      src: [{ name: "A.java", kind: "file" }, { name: "link.java", kind: "other" }, { name: "build", kind: "directory" }],
      // build under src is not a module root's build output: kept.
      "src/build": [{ name: "B.java", kind: "file" }],
      ".git": [{ name: "G.java", kind: "file" }],
      lib: [{ name: "target", kind: "directory" }],
      // lib has no build file and no src: its target is kept.
      "lib/target": [{ name: "L.java", kind: "file" }],
    };
    assert.deepEqual(selectJavaPaths((dir) => tree[dir] ?? []), ["lib/target/L.java", "src/A.java", "src/build/B.java"]);
  });
});

describe("compareArchitecture", () => {
  const graph = (nodes: [string, string][], edges: [string, string][]) => {
    const b = new GraphBuilder();
    for (const [id, ns] of nodes) b.addNode({ id, name: id.split(".").pop()!, namespace: ns, origin: "source" });
    b.addNode({ id: "java.util.List", name: "List", namespace: "java.util", origin: "external" });
    for (const [from, to] of edges) b.addEdge(from, to, "uses", { file: "X.java", line: 1 });
    return b.build([], 1, 0, { total: 0, resolvedSource: 0, resolvedExternal: 0, unresolved: 0, ambiguous: 0, externalCandidate: 0 });
  };

  test("leaves out dependencies inside a namespace and on external types", () => {
    const base = graph([["a.X", "a"], ["a.Y", "a"]], [["a.X", "a.Y"]]);
    const current = graph([["a.X", "a"], ["a.Y", "a"]], [["a.X", "java.util.List"], ["a.Y", "a.X"]]);
    const c = compareArchitecture(base, current, undefined, undefined);
    assert.deepEqual(c.namespaces, { added: [], removed: [], shifted: [] });
    assert.deepEqual(c.violations, { unavailable: "no-rules" });
  });

  test("ranks a package dependency's type dependencies by references", () => {
    const current = graph(
      [["a.X", "a"], ["a.Y", "a"], ["b.Z", "b"]],
      [["a.X", "b.Z"], ["a.Y", "b.Z"], ["a.Y", "b.Z"]],
    );
    const c = compareArchitecture(graph([["a.X", "a"]], []), current, undefined, undefined);
    assert.deepEqual(c.namespaces.added[0]!.dependencies.map((d) => d.from), ["a.Y", "a.X"]);
  });
});

describe("compare_architecture over MCP", () => {
  const s = scenario();
  async function connect(compare?: (root: string, base: string, commit: string | undefined) => Promise<BaseComparison | { error: GitError }>) {
    const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
    const server = createServer({ root: s.root, ...(compare ? { compare } : {}) });
    const client = new Client({ name: "test", version: "0.0.0" });
    await server.connect(serverEnd);
    await client.connect(clientEnd);
    return { client, close: async () => { await client.close(); await server.close(); } };
  }
  const textOf = (result: { content: unknown }) => (result.content as { text: string }[])[0]!.text;

  test("is listed read-only with base required", async () => {
    const { client, close } = await connect();
    const { tools } = await client.listTools();
    await close();
    const tool = tools.find((t) => t.name === "compare_architecture")!;
    assert.deepEqual(tool.annotations, { readOnlyHint: true, idempotentHint: true, openWorldHint: false });
    const schema = tool.inputSchema as { properties: Record<string, { enum?: string[] }>; required?: string[] };
    assert.deepEqual(Object.keys(schema.properties).sort(), ["base", "budget", "cursor", "namespaces", "section"]);
    assert.deepEqual(schema.required, ["base"]);
    assert.deepEqual(schema.properties.section?.enum, ["all", "violations", "dependencies", "types"]);
  });

  test("compares, refuses an option-like base, and reports git's failures as errors", async () => {
    const { client, close } = await connect();
    const good = await client.callTool({ name: "compare_architecture", arguments: { base: "trunk" } });
    assert.ok(!good.isError);
    assert.match(textOf(good), /^Compared with "trunk" \(merge base /);
    const option = await client.callTool({ name: "compare_architecture", arguments: { base: "-c" } });
    const range = await client.callTool({ name: "compare_architecture", arguments: { base: "trunk...HEAD" } });
    assert.equal(range.isError, true);
    assert.match(textOf(range), /not a range/);
    assert.equal(option.isError, true);
    const unknown = await client.callTool({ name: "compare_architecture", arguments: { base: "nowhere" } });
    assert.equal(unknown.isError, true);
    assert.match(textOf(unknown), /names no commit/);
    await close();
  });

  test("a cursor keeps comparing with its first page's commit even after the base moved", async () => {
    // Enough new types for several pages at the smallest budget.
    for (let i = 0; i < 60; i++) {
      write(s.root, `${J}/infra/generated/Generated${"Long".repeat(10)}${i}.java`, `package com.shop.infra.generated;\npublic class Generated${"Long".repeat(10)}${i} {}\n`);
    }
    const seen: (string | undefined)[] = [];
    const { client, close } = await connect(async (root, base, pinned) => {
      seen.push(pinned);
      return compareWithBase(root, base, pinned ? { commit: pinned } : {});
    });
    const first = await client.callTool({ name: "compare_architecture", arguments: { base: "trunk", section: "types", budget: 5000 } });
    const cursor = /cursor="([^"]+)"/.exec(textOf(first))?.[1];
    assert.ok(cursor, textOf(first).slice(0, 300));
    assert.equal(cursorCommit(cursor), s.forked);

    // trunk now points at work's commit: the merge base moved, the working tree did not, and the cursor still says the fork point.
    git(s.repo, "branch", "-f", "trunk", "work");
    const second = await client.callTool({ name: "compare_architecture", arguments: { base: "trunk", cursor } });
    assert.ok(!second.isError, textOf(second));
    assert.deepEqual(seen, [undefined, s.forked]);
    assert.match(textOf(second).split("\n")[0]!, new RegExp(`at the cursor's commit ${s.forked.slice(0, 7)} \\(merge base now [0-9a-f]{7}\\)`));
    // The first line has a 300-character limit: 62 new types and 1 gone, and the scope at the end is still whole.
    assert.match(textOf(second).split("\n")[0]!, /Showing items \d+-\d+ of 63\. Scope: section="types"\.$/);

    const other = await client.callTool({ name: "compare_architecture", arguments: { base: "work", cursor } });
    assert.equal(other.isError, true);
    await close();
  });
});
