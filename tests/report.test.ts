import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { FileRow, RunRecord } from "../src/record.ts";
import { newRunId, projectFolder, writeRecord } from "../src/store.ts";
import { world } from "./world.ts";

const node = process.execPath;
const config = (more: object = {}) => ({
  "still-green.json": JSON.stringify({
    v: 1,
    tiers: { large: { files: ["**/*.large.test.mjs"] } },
    small: { file: "1s", reuse: false },
    budget: "1m",
    ...more,
  }),
});

interface Made {
  files: [path: string, ms: number][];
  ms?: number;
  /** Load per core at the start and at the end. */
  load?: [number, number] | null;
  minutesAgo?: number;
  shard?: string;
  large?: string[];
  /** What the command chose, as the record shows it. */
  select?: string;
  /** Tests in each file. */
  tests?: number;
}

/** A record as a run would have written it, into the store `store`. */
function put(
  store: string,
  { files, ms, load = [0.1, 0.1], minutesAgo = 0, shard, large = [], select = "", tests = 1 }: Made,
): void {
  const at = new Date(Date.now() - minutesAgo * 60_000);
  const rows = files.map(([path, ms]): FileRow => [path, "pass", ms, tests, 0]);
  const record: RunRecord = {
    v: 1,
    id: newRunId(at),
    project: "app",
    tool: "still-green test",
    at: at.toISOString(),
    ms: ms ?? rows.reduce((sum, row) => sum + row[2], 0),
    verdict: "green",
    exit: 0,
    signal: null,
    what: {
      hash: "a".repeat(64),
      runner: "node-test",
      cwd: ".",
      args: [],
      select,
      shard: shard ?? null,
      tier: null,
    },
    key: null,
    reusable: false,
    why: null,
    parts: { runtime: null, os: "linux x64" },
    machine: { name: "box", cores: 8, load: load && [load[0] * 8, load[1] * 8], workers: null },
    counts: null,
    files: rows,
    failed: [],
    large,
  };
  writeRecord(projectFolder({ STILL_GREEN_DIR: store }, "app"), record);
}

interface Json {
  runs: number;
  gate: { ms: number; totalMs: number; budgetMs: number | null; over: boolean } | null;
  tiers: Record<"small" | "large", { files: number; ms: number }>;
  files: { path: string; tier: string; ms: number }[];
  over: { path: string; ms: number }[];
}

function report(w: ReturnType<typeof world>, ...words: string[]): Json {
  const run = w.wrapped(["report", "--json", ...words]);
  assert.equal(run.code, 0, run.err);
  return JSON.parse(run.out) as Json;
}

test("shard folders give one time per file and one total", (t) => {
  const passing = `import test from "node:test"; test("fine", () => {});`;
  const w = world(t, { ...config(), "a.test.mjs": passing, "b.test.mjs": passing, "c.large.test.mjs": passing });
  const folders = [1, 2].map((shard) => join(w.temp, `shard-${shard}`));
  for (const [at, folder] of folders.entries()) {
    const command = [node, "--test", `--test-shard=${at + 1}/2`];
    assert.equal(w.wrapped(command, { env: { STILL_GREEN_DIR: folder } }).code, 0);
  }
  const merged = report(w, ...folders);
  assert.equal(merged.runs, 2);
  assert.deepEqual(merged.files.map((file) => file.path).sort(), ["a.test.mjs", "b.test.mjs", "c.large.test.mjs"]);
  assert.deepEqual([merged.tiers.small.files, merged.tiers.large.files], [2, 1]);
  assert.equal(
    merged.tiers.small.ms + merged.tiers.large.ms,
    merged.files.reduce((sum, file) => sum + file.ms, 0),
  );
});

test("shards side by side take as long as the slowest, and cost their sum", (t) => {
  const w = world(t, config());
  const [one, two] = [join(w.temp, "one"), join(w.temp, "two")];
  put(one, { files: [["a.test.mjs", 40_000]], ms: 45_000, shard: "1/2" });
  put(two, { files: [["b.test.mjs", 70_000]], ms: 80_000, shard: "2/2" });
  const { gate } = report(w, one, two);
  assert.deepEqual(gate, { ms: 80_000, totalMs: 125_000, runs: 2, budgetMs: 60_000, over: true });
  // The same, when the folders were unpacked into one.
  assert.deepEqual(report(w, w.temp).gate, gate);
  const text = w.wrapped(["report", one, two]);
  assert.equal(text.code, 0);
  assert.match(text.out, /gate 1m20s, over the budget of 1m00s/);
  assert.match(text.out, /total 2m05s in 2 runs/);
  assert.match(text.out, /1m10s\s+b\.test\.mjs/);
});

test("the gate of the store is its latest run of the most files", (t) => {
  const w = world(t, config());
  const both: [string, number][] = [
    ["a.test.mjs", 100],
    ["b.test.mjs", 200],
  ];
  put(w.store, { files: both, ms: 9000, minutesAgo: 30 });
  put(w.store, { files: both, ms: 5000, minutesAgo: 20 });
  put(w.store, { files: [["a.test.mjs", 100]], ms: 300, minutesAgo: 10, select: "a.test.mjs" });
  put(w.store, { files: [["gone.test.mjs", 1]], minutesAgo: 8 * 24 * 60 });
  const all = report(w);
  assert.deepEqual([all.runs, all.gate?.ms, all.gate?.over], [3, 5000, false]);
  assert.equal(report(w, "--since", "15m").gate?.ms, 300);
  assert.equal(report(w, "--since=30d").runs, 4);
});

test("a later run of the same files and fewer tests is not the gate", (t) => {
  const w = world(t, config());
  const files: [string, number][] = [["a.test.mjs", 100]];
  put(w.store, { files, tests: 9, ms: 9000, minutesAgo: 20 });
  put(w.store, { files, ms: 300, minutesAgo: 10, select: "by name" });
  assert.equal(report(w).gate?.ms, 9000);
});

test("shards of two jobs, a folder each, are not added up", (t) => {
  const w = world(t, config());
  const folders = ["unit", "e2e"].map((job) => join(w.temp, job));
  for (const folder of folders) put(folder, { files: [["a.test.mjs", 100]], ms: 30_000, shard: "1/1" });
  assert.equal(report(w, ...folders).gate?.ms, 30_000);
});

test("one slow run under load crosses nothing, five quiet ones do", (t) => {
  const w = world(t, config());
  const slow = (more: Partial<Made>) => put(w.store, { files: [["a.test.mjs", 4000]], ...more });
  // Quiet as it began: a whole suite loads the machine by itself.
  slow({ load: [0.1, 0.9] });
  assert.deepEqual(report(w).over, []);
  slow({ load: [0.9, 0.1] });
  slow({ load: null });
  for (let i = 0; i < 3; i++) slow({ minutesAgo: 5 });
  assert.deepEqual(report(w).over, []);
  slow({ minutesAgo: 1 });
  assert.deepEqual(report(w).over, [{ path: "a.test.mjs", ms: 4000 }]);
  // The median of the last five, so two later slow ones among three fast do not count.
  for (let i = 0; i < 3; i++) put(w.store, { files: [["a.test.mjs", 500]] });
  assert.deepEqual(report(w).over, []);
});

test("a large file has no time limit", (t) => {
  const w = world(t, config());
  for (let i = 0; i < 5; i++) put(w.store, { files: [["a.large.test.mjs", 4000]], large: ["a.large.test.mjs"] });
  assert.deepEqual(report(w).over, []);
});

test("a run says which of its small files are over the limit, and stays green", (t) => {
  const w = world(t, {
    ...config(),
    "slow.test.mjs": `import test from "node:test"; test("slow", () => new Promise((done) => setTimeout(done, 1100)));`,
  });
  const before = () => put(w.store, { files: [["slow.test.mjs", 2000]], minutesAgo: 1 });
  for (let i = 0; i < 3; i++) before();
  // Slow runs under load say nothing, however many.
  for (let i = 0; i < 5; i++) put(w.store, { files: [["slow.test.mjs", 9000]], load: [2, 2], minutesAgo: 1 });
  const early = w.wrapped([node, "--test"]);
  assert.deepEqual([early.code, early.err], [0, ""]);
  before();
  before();
  const run = w.wrapped([node, "--test"]);
  assert.equal(run.code, 0);
  assert.match(run.err, /^still-green: over 1\.0s .*slow\.test\.mjs 2\.0s\n$/);
});

test("folders given are read whole unless a time is asked", (t) => {
  const w = world(t, config());
  const folder = join(w.temp, "artifact");
  put(folder, { files: [["a.test.mjs", 100]], minutesAgo: 30 * 24 * 60 });
  put(folder, { files: [["b.test.mjs", 100]] });
  assert.equal(report(w, folder).runs, 2);
  assert.equal(report(w, "--since", "7d", folder).runs, 1);
});

test("report says when there is nothing, and ends 1 or 2 only when it cannot read or was asked wrongly", (t) => {
  const w = world(t, config());
  const empty = w.wrapped(["report"]);
  assert.equal(empty.code, 0);
  assert.match(empty.out, /no record/);
  assert.equal(report(w).gate, null);
  assert.equal(w.wrapped(["report", "nowhere"]).code, 1);
  assert.equal(w.wrapped(["report", "--since", "soon"]).code, 2);
  assert.equal(w.wrapped(["report", "--fast"]).code, 2);
  w.write("still-green.json", "{");
  assert.equal(w.wrapped(["report"]).code, 1);
});

test("eight shards of a thousand files are reported in under 2 s", (t) => {
  const w = world(t, config());
  const folders = Array.from({ length: 8 }, (_, shard) => join(w.temp, `shard-${shard}`));
  for (const [shard, folder] of folders.entries()) {
    const files = Array.from({ length: 1000 }, (_, i): [string, number] => [`tests/${shard}-${i}.test.mjs`, i]);
    put(folder, { files, shard: `${shard + 1}/8` });
  }
  const began = performance.now();
  assert.equal(report(w, ...folders).files.length, 8000);
  const ms = performance.now() - began;
  t.diagnostic(`${Math.round(ms)} ms`);
  assert.ok(ms < 2000, `${ms} ms`);
});
