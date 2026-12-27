import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { cli, suite, world } from "./world.ts";

const node = process.execPath;
const large = { files: ["**/*.large.test.mjs"] };
const config = { "still-green.json": JSON.stringify({ v: 1, tiers: { large }, small: { reuse: false } }) };
const passing = `import test from "node:test"; test("fine", () => {});`;

const files = (...names: string[]) => Object.fromEntries(names.map((name) => [name, passing]));

/** What one command ran: its exit code, what it said and the paths in its record. */
function ran(w: ReturnType<typeof world>, words: string[], env: NodeJS.ProcessEnv = {}) {
  const before = new Set(w.records().map((record) => record.id));
  const run = w.wrapped(words, { env });
  const [record] = w.records().filter((one) => !before.has(one.id));
  return { ...run, record, paths: record?.files.map(([path]) => path) ?? [] };
}

test("a new large file is left out of the small tier by its place alone", (t) => {
  const w = world(t, { ...config, ...files("a.test.mjs", "b.large.test.mjs") });
  const command = [node, "--test", "*.test.mjs"];
  assert.deepEqual(ran(w, ["--tier", "small", ...command]).paths, ["a.test.mjs"]);
  w.write("x.large.test.mjs", passing);
  w.write("y.test.mjs", passing);
  const small = ran(w, ["--tier=small", ...command]);
  assert.deepEqual(small.paths, ["a.test.mjs", "y.test.mjs"]);
  assert.deepEqual([small.code, small.record?.what.tier, small.record?.what.select], [0, "small", "*.test.mjs"]);
  const large = ran(w, ["--tier", "large", ...command]);
  assert.deepEqual(large.paths, ["b.large.test.mjs", "x.large.test.mjs"]);
  assert.deepEqual(large.record?.large, large.paths);
});

test("without --tier the command selects, and the record only says which files are large", (t) => {
  const w = world(t, { ...config, ...files("a.test.mjs", "b.large.test.mjs") });
  const { paths, record } = ran(w, [node, "--test"]);
  assert.deepEqual(paths, ["a.test.mjs", "b.large.test.mjs"]);
  assert.deepEqual([record?.what.tier, record?.large], [null, ["b.large.test.mjs"]]);
});

/** Places Node looks in, places it passes over, and names a glob could mistake. */
const places = files(
  "test.mjs",
  "test-a.js",
  "b_test.cjs",
  "c.test.mjs",
  "c.large.test.mjs",
  "test/helper.mjs",
  "test/deep/er.large.test.mjs",
  "src/d-test.mjs",
  "src/[id].test.mjs",
  "src/(group)/e.test.mjs",
  "node_modules/dep/f.test.mjs",
  ".hidden/g.test.mjs",
  "src/not-a-test.mjs",
);

for (const patterns of [
  [],
  ["**/*.test.mjs"],
  ["src/**/*.mjs", "{c,c.large}.test.mjs", "test.mjs"],
  ["c.test.mjs", "c.large.test.mjs", "test/**/*"],
]) {
  test(`all takes what Node takes and small and large split it: ${patterns.join(" ") || "no pattern"}`, (t) => {
    const w = world(t, { ...config, ...places });
    // Node takes a directory a pattern matches for a test file, which no tier can split.
    const typed = patterns.map((pattern) => pattern.replace("test/**/*", "test/**/*.mjs"));
    const command = [node, "--test", ...typed];
    const bare = ran(w, command).paths;
    const small = ran(w, ["--tier", "small", ...command]);
    const large = ran(w, ["--tier", "large", ...command]);
    assert.deepEqual(ran(w, ["--tier", "all", ...command]).paths, bare);
    assert.deepEqual([...small.paths, ...large.paths].sort(), [...bare].sort());
    assert.ok(small.paths.every((path) => !path.includes(".large.")));
    assert.ok(large.paths.length > 0 && large.paths.every((path) => path.includes(".large.")));
    assert.equal(small.err + large.err, "");
  });
}

test("a file given by its whole path is tiered by its place in the project", (t) => {
  const w = world(t, { ...config, ...files("a.test.mjs", "b.large.test.mjs") });
  const command = [node, "--test", join(w.cwd, "a.test.mjs"), join(w.cwd, "b.large.test.mjs")];
  assert.deepEqual(ran(w, ["--tier", "small", ...command]).paths, ["a.test.mjs"]);
});

test("a tier comes from the place under the config, wherever the command starts", (t) => {
  const w = world(t, {
    "still-green.json": JSON.stringify({ v: 1, tiers: { large: { files: ["./pkg/e2e/**"] } } }),
    ...files("pkg/a.test.mjs", "pkg/e2e/b.test.mjs"),
  });
  const run = spawnSync(node, [cli, "--tier", "large", node, "--test"], { cwd: join(w.cwd, "pkg"), env: w.env });
  assert.equal(run.status, 0);
  assert.deepEqual(
    w.record().files.map(([path]) => path),
    ["pkg/e2e/b.test.mjs"],
  );
});

test("a folder named large holds large files only", (t) => {
  const paths = [
    "tests/a.test.mjs",
    "tests/e2e-not/b.test.mjs",
    "tests/e2e/c.test.mjs",
    "tests/e2e/deep/.x/d.test.mjs",
  ];
  for (const [folder, small] of [
    ["tests/e2e", 2],
    ["./tests/e2e/", 2],
    ["tests/*2e", 2],
    ["./", 0],
  ] as const) {
    const tiers = { large: { files: [folder] } };
    const w = world(t, { "still-green.json": JSON.stringify({ v: 1, tiers }), ...files(...paths) });
    const tier = (name: string) => ran(w, ["--tier", name, node, "--test", ...paths]).paths;
    assert.deepEqual([tier("small"), tier("large")], [paths.slice(0, small), paths.slice(small)], folder);
  }
});

test("shards split the tier's files, each once", (t) => {
  const small = ["a", "b", "c", "d", "e"].map((name) => `${name}.test.mjs`);
  const w = world(t, { ...config, ...files(...small, "a.large.test.mjs", "c.large.test.mjs") });
  const shards = (total: number) =>
    Array.from({ length: total }, (_, at) =>
      ran(w, ["--tier", "small", node, "--test", `--test-shard=${at + 1}/${total}`]),
    );
  for (const total of [2, 3, 7]) {
    const runs = shards(total);
    assert.deepEqual(runs.flatMap((run) => run.paths).sort(), small);
    assert.deepEqual(
      runs.map((run) => run.code),
      runs.map(() => 0),
    );
  }
});

test("an empty tier that was asked for ends 126 and runs nothing", (t) => {
  // Node never takes a file under node_modules for a test.
  const w = world(t, {
    ...config,
    "a.test.mjs": `throw new Error("ran");`,
    ...files("node_modules/x/y.large.test.mjs"),
  });
  const command = [node, "--test", "**/*.test.mjs"];
  const run = ran(w, ["--tier", "large", ...command]);
  assert.deepEqual([run.code, run.record], [126, undefined]);
  assert.match(run.err, /no file .*tier large/);
  assert.doesNotMatch(run.out + run.err, /Error: ran/);
  assert.equal(ran(w, ["--allow-empty", "--tier", "large", ...command]).code, 0);
});

test("a project without any test has an empty tier, all included", (t) => {
  const w = world(t, config);
  for (const tier of ["small", "large", "all"]) assert.equal(w.wrapped(["--tier", tier, node, "--test"]).code, 126);
});

test("a file that is not there stays Node's red with a tier", (t) => {
  const w = world(t, { ...config, ...files("a.test.mjs") });
  const command = ["--allow-empty", "--tier", "small", node, "--test", "none.test.mjs"];
  assert.equal(w.wrapped(command).code, 1);
});

for (const { name, words, says } of [
  { name: "a word before the files that is no file", words: ["--inspect-port", "0"], says: /whole command runs/ },
  { name: "an option still-green does not know", words: ["--no-such-thing"], says: /whole command runs/ },
]) {
  test(`${name} runs the whole command`, (t) => {
    const w = world(t, { ...config, ...files("a.test.mjs", "b.large.test.mjs") });
    const command = [node, "--test", ...words, "a.test.mjs", "b.large.test.mjs"];
    const bare = w.bare(command);
    const run = ran(w, ["--tier", "small", ...command]);
    assert.equal(run.code, bare.code);
    assert.match(run.err, says);
    if (bare.code === 0) assert.deepEqual([run.paths.length, run.record?.what.tier], [2, null]);
  });
}

test("a directory among the matches runs the whole command", (t) => {
  const w = world(t, { ...config, ...files("tests/index.js", "b.large.test.mjs") });
  const command = [node, "--test", "tests", "b.large.test.mjs"];
  const run = ran(w, ["--tier", "small", ...command]);
  assert.equal(run.code, w.bare(command).code);
  assert.match(run.err, /whole command runs/);
});

test("--tier is for node --test", (t) => {
  const w = world(t, config);
  const run = w.wrapped(["--tier", "small", node, "-e", "console.log('ran')"]);
  assert.deepEqual([run.code, run.out], [2, ""]);
  assert.match(run.err, /node --test/);
  assert.equal(w.wrapped(["--tier", "medium", node, "--test"]).code, 2);
});

test("a run inside a run still takes its tier, and STILL_GREEN=off takes none", (t) => {
  const w = world(t, { ...config, ...files("a.test.mjs", "b.large.test.mjs") });
  const command = ["--tier", "small", node, "--test", "--test-reporter=tap"];
  const nested = w.wrapped(command, { env: { STILL_GREEN_RUN: "outer" } });
  assert.match(nested.out, /# tests 1\b/);
  const off = w.wrapped(command, { env: { STILL_GREEN: "off" } });
  assert.match(off.out, /# tests 2\b/);
  assert.equal(w.records().length, 0);
});

test("a tier keeps the runner's own output and its red", (t) => {
  const w = world(t, { ...config, ...suite, "z.large.test.mjs": passing });
  const run = ran(w, ["--tier", "small", node, "--test", "--test-reporter=tap"]);
  assert.equal(run.code, 1);
  assert.match(run.out, /printed by one/);
  assert.ok(run.paths.length === Object.keys(suite).length);
});
