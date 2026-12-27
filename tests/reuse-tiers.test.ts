import assert from "node:assert/strict";
import test from "node:test";
import type { RunRecord } from "../src/record.ts";
import { counted, node, repo } from "./repo.ts";

const files = { "a.test.mjs": counted, "b.large.test.mjs": counted, ".gitignore": "made/\n" };
const how = { config: { outputs: ["made"], tiers: { large: { files: ["**/*.large.test.mjs"] } } } };
const command = [node, "--test", "**/*.test.mjs"];
type Repo = ReturnType<typeof repo>;

const go = (w: Repo, ...words: string[]) => {
  const before = w.ran();
  const { code, err, out } = w.wrapped(words);
  return { code, err, out, ran: w.ran() - before };
};
const last = (w: Repo) =>
  w
    .records()
    .sort((a, b) => (a.at < b.at ? -1 : 1))
    .at(-1) as RunRecord;

test("the small tier is reused, for the files it chose", (t) => {
  const w = repo(t, files, how);
  const small = ["--tier", "small", ...command];
  assert.deepEqual([go(w, ...small).ran, go(w, ...small).ran], [1, 0]);
  assert.match(go(w, "why", ...small).out, /^reuse: passed/);
  // Git's tree does not have this file, and yet the tier now holds it.
  w.write("made/c.test.mjs", counted);
  const { ran, code } = go(w, ...small);
  assert.deepEqual([ran, code], [2, 0]);
  assert.match(last(w).why ?? "", /made\/c\.test\.mjs is neither in git nor an input/);
});

test("the large tier always runs, asked for or not", (t) => {
  const w = repo(t, files, how);
  for (const [words, count, why] of [
    [["--tier", "large"], 1, /the large tier always runs/],
    [["--tier", "all"], 2, /b\.large\.test\.mjs is in the large tier/],
    [[], 2, /b\.large\.test\.mjs is in the large tier/],
  ] as const) {
    for (const _ of [1, 2]) assert.deepEqual([go(w, ...words, ...command).ran, last(w).verdict], [count, "green"]);
    assert.deepEqual([last(w).reusable, w.wrapped(["--reuse-only", ...words, ...command]).code], [false, 75]);
    assert.match(last(w).why ?? "", why);
  }
});

test("a tier that cannot be told runs the whole command and is not reused", (t) => {
  const w = repo(t, files, how);
  for (const _ of [1, 2]) {
    const { ran, code, err } = go(w, "--tier", "small", node, "--test", "a.test.mjs", "--mine");
    assert.deepEqual([ran, code], [1, 0]);
    assert.match(err, /the files of its tier cannot be told/);
  }
  assert.equal(last(w).reusable, false);
});

test("--reuse-only with a tier still answers 0 or 75 and runs nothing", (t) => {
  const w = repo(t, { ...files, "only/c.large.test.mjs": counted }, how);
  const small = ["--tier", "small", ...command];
  const ask = (...words: string[]) => {
    const { ran, code } = go(w, ...words);
    assert.equal(ran, 0);
    return code;
  };
  assert.equal(ask("--reuse-only", ...small), 75);
  assert.equal(go(w, ...small).code, 0);
  assert.equal(ask("--reuse-only", ...small), 0);
  for (const words of [
    ["--tier", "small", node, "a.test.mjs"],
    ["--tier", "small", node, "--test", "only/*.test.mjs"],
    ["--allow-empty", "--tier", "small", node, "--test", "only/*.test.mjs"],
    ["--tier", "tiny", ...command],
  ])
    assert.equal(ask("--reuse-only", ...words), 75, words.join(" "));
  assert.equal(ask("--tier", "--reuse-only", ...command), 75);
});

test("a red of one tier counts against the other", (t) => {
  const failing = `import test from "node:test"; test("bad", () => { throw new Error("no"); });`;
  const w = repo(t, { ...files, "b.large.test.mjs": failing }, how);
  assert.equal(go(w, "--tier", "small", ...command).ran, 1);
  assert.equal(go(w, "--tier", "large", ...command).code, 1);
  const { ran, err } = go(w, "--tier", "small", ...command);
  assert.equal(ran, 1);
  assert.match(err, /failed .* on the same inputs/);
});
