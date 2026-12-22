// The analysis cache (ADR-0017): with a cache the results equal those without one, files are parsed
// only when their content is new, and the cache file is read, merged, pruned and written as decided.
// Every test that writes a cache works on a fresh copy of fixtures/cache, never on the fixture itself.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { reportChanges } from "../src/change-report.ts";
import { CACHE_DIR, CACHE_FILE, ProjectAnalysisCache, openAnalysisCache } from "../src/cache.ts";
import type { JavaFileFacts } from "../src/lang/java/extract.ts";
import { contentHash, factsFingerprint, type FactsStore, MemoryFactsStore, restoredFacts, storedFacts } from "../src/lang/java/facts-store.ts";
import { createServer } from "../src/mcp/server.ts";
import { analyzeImpactProject, analyzeProject } from "../src/project.ts";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const repo = fileURLToPath(new URL("../", import.meta.url));
const fixture = join(repo, "fixtures", "cache");
const MAIN = "src/main/java/com/shop";
const ORDER_FILE = `${MAIN}/order/Order.java`;
const FINGERPRINT = "f".repeat(40);

const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function copy(): string {
  const dir = mkdtempSync(join(tmpdir(), "blueprint-cache-"));
  temps.push(dir);
  cpSync(fixture, dir, { recursive: true });
  return dir;
}

const cacheFile = (root: string) => join(root, ...CACHE_DIR.split("/"), CACHE_FILE);
const readCache = (root: string) => JSON.parse(readFileSync(cacheFile(root), "utf8")) as { format: number; fingerprint: string; entries: Record<string, { used: string; facts: unknown }> };

/** Counts the files parsed: every miss is put once. */
function counting<T extends FactsStore>(store: T): T & { puts: number; gets: number } {
  const counted = store as T & { puts: number; gets: number };
  counted.puts = 0;
  counted.gets = 0;
  const get = store.get.bind(store);
  const put = store.put.bind(store);
  counted.get = (hash) => {
    counted.gets++;
    return get(hash);
  };
  counted.put = (hash, facts) => {
    counted.puts++;
    put(hash, facts);
  };
  return counted;
}

const day = (s: string) => () => s;
const graphOf = async (root: string, store?: FactsStore) => (await analyzeProject(root, store ? { store } : {})).graph;
const impactOf = async (root: string, store?: FactsStore) => {
  const result = await analyzeImpactProject(root, [ORDER_FILE], store ? { store } : {});
  assert.ok(!("outside" in result));
  return result.graph;
};

describe("results with a cache equal those without one", () => {
  test("the fixture exercises what the cache could get wrong (expected results written by hand)", async () => {
    const graph = await impactOf(fixture);
    const edges = graph.edges.map((e) => `${e.from} -> ${e.to} @ ${e.locations.map((l) => l.file).join(",")}`);
    assert.deepEqual(edges, [
      `com.shop.order.Basket -> com.shop.order.Order @ ${MAIN}/order/Basket.java`,
      `com.shop.order.Broken -> com.shop.order.Order @ ${MAIN}/order/Broken.java`,
      "com.shop.order.Fake -> com.shop.order.Order @ src/test/java/com/shop/order/Fake.java",
      // import com.shop.order.Order.* names Order's nested type Line (nestedTypes)
      `com.shop.web.OrderPage -> com.shop.order.Order @ ${MAIN}/web/OrderPage.java`,
    ]);
    const diagnostics = graph.diagnostics.map((d) => `${d.code} ${d.file} ${d.name ?? ""}`.trim());
    assert.deepEqual(diagnostics, [
      `syntax-error ${MAIN}/order/Broken.java`,
      // the main copy of Probe does not see the test-only Fake (ADR-0013), though the test copy has the same content
      `unresolved ${MAIN}/order/Probe.java Fake`,
      `duplicate-type ${MAIN}/order/copy/Basket.java com.shop.order.Basket`,
      "duplicate-type src/test/java/com/shop/order/Probe.java com.shop.order.Probe",
    ]);
  });

  test("empty, full and partly matching stores give the graphs an analysis without a store gives", async () => {
    const root = copy();
    const plainGraph = await graphOf(root);
    const plainImpact = await impactOf(root);

    const store = counting(new MemoryFactsStore());
    assert.deepEqual(await impactOf(root, store), plainImpact, "empty store");
    // 8 files, 6 distinct contents: the two Basket files and the two Probe files share facts
    assert.equal(store.puts, 6);
    assert.deepEqual(await impactOf(root, store), plainImpact, "full store");
    assert.deepEqual(await graphOf(root, store), plainGraph, "full store, rules scope");
    assert.equal(store.puts, 6);

    writeFileSync(join(root, ORDER_FILE), "package com.shop.order;\n\npublic class Order {\n    public static class Line {\n    }\n    Basket basket;\n}\n");
    assert.deepEqual(await impactOf(root, store), await impactOf(root), "partly matching store");
    assert.equal(store.puts, 7, "only the changed file is parsed again");
  });

  test("stored facts round-trip through JSON, nestedTypes included", async () => {
    const store = new MemoryFactsStore();
    await impactOf(fixture, store);
    const order = store.get(contentHash(readFileSync(join(fixture, ORDER_FILE), "utf8")))!;
    assert.deepEqual([...order.types[0]!.nestedTypes], ["Line"]);
    const back = restoredFacts(JSON.parse(JSON.stringify(storedFacts(order))));
    assert.deepEqual(back, order);
    assert.ok(back!.types[0]!.nestedTypes instanceof Set);
  });

  test("the analysis never changes the facts it is given", async () => {
    const plain = await impactOf(fixture);
    const frozen = (value: unknown): unknown => {
      if (value instanceof Set) {
        const set = new Set(value);
        for (const name of ["add", "delete", "clear"] as const) {
          Object.defineProperty(set, name, { value: () => assert.fail(`Set.${name} on stored facts`) });
        }
        return Object.freeze(set);
      }
      if (value !== null && typeof value === "object") {
        for (const key of Object.keys(value)) (value as Record<string, unknown>)[key] = frozen((value as Record<string, unknown>)[key]);
        return Object.freeze(value);
      }
      return value;
    };
    const source = new MemoryFactsStore();
    await impactOf(fixture, source);
    const store: FactsStore = {
      get: (hash) => {
        const facts = source.get(hash);
        return facts && (frozen(restoredFacts(JSON.parse(JSON.stringify(storedFacts(facts))))) as JavaFileFacts);
      },
      put: () => assert.fail("every file is in the store"),
    };
    assert.deepEqual(await impactOf(fixture, store), plain);
    assert.deepEqual(await impactOf(fixture, store), plain, "the same frozen objects again");
  });

  test("the hook report parses each file once for both of its graphs, and says what it says without a store", async () => {
    const plain = await reportChanges(fixture, [ORDER_FILE], { store: new MemoryFactsStore() });
    const store = counting(new MemoryFactsStore());
    assert.equal(await reportChanges(fixture, [ORDER_FILE], { store }), plain);
    assert.equal(store.puts, 6);
    assert.equal(store.gets, 8 + 6, "the impact graph's 8 files, then the rules graph's 6, all from the store");
    assert.equal(await reportChanges(fixture, [ORDER_FILE]), plain);
  });
});

describe("the cache file", () => {
  test("a run fills it with a .gitignore beside it, and the next run parses nothing", async () => {
    const root = copy();
    const first = counting(new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22") }));
    const plain = await impactOf(root);
    assert.deepEqual(await impactOf(root, first), plain);
    first.save();
    assert.equal(readFileSync(join(root, ".blueprint", "cache", ".gitignore"), "utf8"), "*\n");
    const file = readCache(root);
    assert.equal(file.format, 1);
    assert.equal(file.fingerprint, FINGERPRINT);
    assert.equal(Object.keys(file.entries).length, 6);
    assert.ok(Object.values(file.entries).every((e) => e.used === "2026-12-22"));

    const second = counting(new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-23") }));
    assert.deepEqual(await impactOf(root, second), plain);
    assert.equal(second.puts, 0);
    second.save();
    assert.ok(Object.values(readCache(root).entries).every((e) => e.used === "2026-12-23"));
  });

  test("a run that changes nothing does not write", async () => {
    const root = copy();
    const first = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22") });
    await impactOf(root, first);
    first.save();
    const second = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22") });
    await impactOf(root, second);
    writeFileSync(cacheFile(root), "sentinel");
    second.save();
    assert.equal(readFileSync(cacheFile(root), "utf8"), "sentinel");
  });

  test("a different fingerprint or format, or a file that is not JSON, is thrown away and written again", async () => {
    for (const damage of [
      (text: string) => text.replace(FINGERPRINT, "0".repeat(40)),
      (text: string) => text.replace('"format":1', '"format":2'),
      () => "{ not json",
    ]) {
      const root = copy();
      const first = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22") });
      await impactOf(root, first);
      first.save();
      writeFileSync(cacheFile(root), damage(readFileSync(cacheFile(root), "utf8")));
      const second = counting(new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22") }));
      assert.deepEqual(await impactOf(root, second), await impactOf(root));
      assert.equal(second.puts, 6);
      second.save();
      assert.equal(readCache(root).fingerprint, FINGERPRINT);
      assert.equal(Object.keys(readCache(root).entries).length, 6);
    }
  });

  test("an entry that is not facts is dropped alone", async () => {
    const root = copy();
    const first = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22") });
    await impactOf(root, first);
    first.save();
    const file = readCache(root);
    const order = contentHash(readFileSync(join(root, ORDER_FILE), "utf8"));
    file.entries[order]!.facts = { packageName: 1 };
    writeFileSync(cacheFile(root), JSON.stringify(file));
    const second = counting(new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22") }));
    assert.deepEqual(await impactOf(root, second), await impactOf(root));
    assert.equal(second.puts, 1);
  });

  test("entries unused for more than 7 days are dropped when the file is written", async () => {
    const root = copy();
    const first = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-01") });
    await impactOf(root, first);
    first.save();
    // only the main files on 12-08 (7 days later): the test files' entries are kept
    const second = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-08") });
    await graphOf(root, second);
    second.save();
    assert.equal(Object.keys(readCache(root).entries).length, 6);
    // the main files again on 12-09: the test files' entries, last used 12-01, are 8 days old
    const third = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-09") });
    await graphOf(root, third);
    third.save();
    const used = Object.values(readCache(root).entries).map((e) => e.used);
    assert.deepEqual(used, ["2026-12-09", "2026-12-09", "2026-12-09", "2026-12-09", "2026-12-09"]);
  });

  test("two caches written in turn keep each other's entries", async () => {
    const root = copy();
    const server = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22") });
    await graphOf(root, server); // read the (missing) file before the hook writes
    const hook = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22") });
    await impactOf(root, hook);
    hook.save();
    // the server parses a new version of a file and writes: the hook's test-file entries stay
    writeFileSync(join(root, ORDER_FILE), "package com.shop.order;\n\npublic class Order {\n}\n");
    await graphOf(root, server);
    server.save();
    assert.equal(Object.keys(readCache(root).entries).length, 7);
  });

  test("merging keeps the later day an entry was used", async () => {
    const root = copy();
    const early = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-01") });
    await graphOf(root, early);
    const late = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-05") });
    await graphOf(root, late);
    late.save();
    writeFileSync(join(root, ORDER_FILE), "package com.shop.order;\n\npublic class Order {\n}\n");
    await graphOf(root, early);
    early.save();
    const order = contentHash(readFileSync(join(root, ORDER_FILE), "utf8"));
    const used = Object.entries(readCache(root).entries).map(([hash, e]) => (hash === order ? "new" : e.used));
    assert.deepEqual(used.sort(), ["2026-12-05", "2026-12-05", "2026-12-05", "2026-12-05", "2026-12-05", "new"]);
  });

  test("a cache that cannot be written leaves the analysis as it is and says so to whoever asked", async () => {
    const root = copy();
    writeFileSync(join(root, ".blueprint"), "a file where the directory would go");
    const errors: unknown[] = [];
    const cache = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22"), onWriteError: (e) => errors.push(e) });
    assert.deepEqual(await impactOf(root, cache), await impactOf(root));
    cache.save();
    assert.equal(errors.length, 1);
    assert.deepEqual(await impactOf(root, cache), await impactOf(root), "the facts stay in memory");
    const silent = new ProjectAnalysisCache(root, FINGERPRINT);
    await impactOf(root, silent);
    assert.doesNotThrow(() => silent.save());
  });

  test("after a failed write the process does not try again; it keeps its facts in memory", async () => {
    const root = copy();
    writeFileSync(join(root, ".blueprint"), "a file where the directory would go");
    const errors: unknown[] = [];
    const cache = counting(new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22"), onWriteError: (e) => errors.push(e) }));
    await impactOf(root, cache);
    cache.save();
    // writable now, and there is something new to write: still nothing is written
    rmSync(join(root, ".blueprint"));
    writeFileSync(join(root, ORDER_FILE), "package com.shop.order;\n\npublic class Order {\n}\n");
    await impactOf(root, cache);
    cache.save();
    assert.equal(errors.length, 1);
    assert.equal(existsSync(join(root, ".blueprint")), false);
    assert.equal(cache.puts, 7, "only the changed file was parsed again");
  });

  test("temporary files older than an hour are removed after a write; newer ones may still be renamed", async () => {
    const root = copy();
    const dir = join(root, ...CACHE_DIR.split("/"));
    mkdirSync(dir, { recursive: true });
    const old = join(dir, `${CACHE_FILE}.123.abcd.tmp`);
    const fresh = join(dir, `${CACHE_FILE}.456.ef01.tmp`);
    writeFileSync(old, "{");
    writeFileSync(fresh, "{");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    const cache = new ProjectAnalysisCache(root, FINGERPRINT, { today: day("2026-12-22") });
    await impactOf(root, cache);
    cache.save();
    assert.deepEqual(readdirSync(dir).sort(), [".gitignore", CACHE_FILE, `${CACHE_FILE}.456.ef01.tmp`]);
  });

  test("a cache in memory only drops entries unused for more than 7 days too", async () => {
    const root = copy();
    let today = "2026-12-01";
    const cache = counting(new ProjectAnalysisCache(root, undefined, { today: () => today }));
    await impactOf(root, cache);
    cache.save();
    today = "2026-12-09";
    await graphOf(root, cache); // the main files only
    cache.save();
    assert.equal(existsSync(join(root, ".blueprint")), false);
    const before = cache.puts;
    await impactOf(root, cache);
    assert.equal(cache.puts - before, 1, "Fake, last used 8 days ago, was dropped; the test copy of Probe has the main copy's content");
  });

  test("BLUEPRINT_CACHE=off keeps the facts in memory and writes nothing", async () => {
    const root = copy();
    for (const value of ["off", " OFF "]) {
      const cache = counting(openAnalysisCache(root, { env: { BLUEPRINT_CACHE: value } }));
      await impactOf(root, cache);
      await graphOf(root, cache);
      cache.save();
      assert.equal(cache.puts, 6);
      assert.equal(existsSync(join(root, ".blueprint")), false);
    }
    const on = openAnalysisCache(root, { env: {}, fingerprint: FINGERPRINT });
    await impactOf(root, on);
    on.save();
    assert.ok(existsSync(cacheFile(root)));
  });
});

describe("the fingerprint", () => {
  test("is a SHA-1 made once per process", () => {
    const value = factsFingerprint();
    assert.match(value ?? "", /^[0-9a-f]{40}$/);
    assert.equal(factsFingerprint(), value);
  });

  // The fingerprint hashes these modules' own text; a module they load at run time would change the
  // facts without changing the fingerprint. Node's own modules are left out.
  test("parser, extract and facts-store load nothing at run time but each other, web-tree-sitter and Node's modules", () => {
    const text = (file: string) => readFileSync(join(repo, "src", "lang", "java", file), "utf8");
    const runtimeImports = (file: string) =>
      [...text(file).matchAll(/^(?:import|export)\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms)]
        .filter((m) => m[1] === undefined)
        .map((m) => m[2]!)
        .filter((name) => !name.startsWith("node:"))
        .sort();
    assert.deepEqual(runtimeImports("extract.ts"), []);
    assert.deepEqual(runtimeImports("parser.ts"), ["./extract.ts", "web-tree-sitter"]);
    assert.deepEqual(runtimeImports("facts-store.ts"), ["./extract.ts", "./parser.ts"]);
    for (const file of ["extract.ts", "parser.ts", "facts-store.ts"]) {
      assert.doesNotMatch(text(file), /\bimport\s*\(|\brequire\s*\(/, `${file} loads a module at run time`);
    }
  });
});

describe("the MCP server", () => {
  test("its entry point says once that the cache cannot be written, however many calls fail to write it", async () => {
    const root = copy();
    writeFileSync(join(root, ".blueprint"), "a file where the directory would go");
    const transport = new StdioClientTransport({ command: process.execPath, args: [join(repo, "src", "mcp", "main.ts"), root], stderr: "pipe", env: getDefaultEnvironment() });
    let stderr = "";
    transport.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(transport);
    try {
      await client.callTool({ name: "get_dependency_graph", arguments: {} });
      writeFileSync(join(root, ORDER_FILE), "package com.shop.order;\n\npublic class Order {\n}\n");
      await client.callTool({ name: "detect_architecture_violation", arguments: {} });
      await client.callTool({ name: "analyze_change_impact", arguments: { files: [ORDER_FILE] } });
    } finally {
      await client.close();
    }
    const lines = stderr.split("\n").filter((l) => l.includes("analysis cache"));
    assert.equal(lines.length, 1, stderr);
    assert.match(lines[0]!, /^blue-print-mcp: the analysis cache could not be written; analyzing without it: /);
  });

  test("shares one cache across calls and saves it after each", async () => {
    let saves = 0;
    const store = counting(new MemoryFactsStore());
    const cache = Object.assign(store, { save: () => void saves++ });
    const server = createServer({ root: fixture, cache });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientSide);
    try {
      await client.callTool({ name: "get_dependency_graph", arguments: {} });
      assert.equal(store.puts, 5, "6 main files, the two Basket files with one content");
      await client.callTool({ name: "detect_architecture_violation", arguments: {} });
      await client.callTool({ name: "analyze_change_impact", arguments: { files: [ORDER_FILE] } });
      assert.equal(store.puts, 6, "only Fake was new: the test copy of Probe has the main copy's content");
      assert.equal(saves, 3);
    } finally {
      await client.close();
    }
  });
});
