import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { findProject, milliseconds } from "../src/config.ts";
import { world } from "./world.ts";

const full = {
  v: 1,
  project: "named",
  git: "tree",
  inputs: ["dist/gui"],
  outputs: ["dist/server"],
  noReuse: ["tests/twin.test.ts"],
  ignoreEnv: ["MINE"],
  facts: [["git", "--version"]],
  tiers: { large: { files: ["tests/**/*.large.test.ts"] } },
  small: { file: "30s", reuse: false },
  budget: "10m",
};

test("the nearest config up to the git root names the project", (t) => {
  const w = world(t, {
    "still-green.json": JSON.stringify({ v: 1, project: "outside" }),
    "repo/.git/HEAD": "",
    "repo/package.json": `{ "name": "@scope/repo" }`,
    "repo/deep/er/file": "",
    "repo/part/still-green.json": JSON.stringify(full),
    "repo/part/tests/file": "",
  });
  const repo = join(w.cwd, "repo");
  assert.deepEqual(findProject(join(repo, "part", "tests")), { root: join(repo, "part"), name: "named", config: full });
  assert.deepEqual(findProject(join(repo, "deep", "er")), { root: repo, name: "@scope/repo", config: null });
});

test("without git the folder is the project", (t) => {
  const { cwd } = world(t);
  assert.deepEqual(findProject(cwd), { root: cwd, name: "app", config: null });
});

test("a config with a word nobody knows, or a wrong value, is refused by name", (t) => {
  const w = world(t);
  for (const [change, message] of [
    [{ noReus: [] }, /unknown "noReus"/],
    [{ v: 2 }, /"v" cannot be 2/],
    [{ v: undefined }, /"v": 1 is missing/],
    [{ inputs: "dist" }, /"inputs" cannot be "dist"/],
    [{ facts: ["git --version"] }, /"facts" cannot be/],
    [{ budget: "10 minutes" }, /"budget" cannot be/],
    [{ small: { reuse: true } }, /"small\.reuse" cannot be true/],
    [{ tiers: { large: { file: ["a"] } } }, /unknown "tiers\.large\.file"/],
    [{ tiers: [] }, /tiers is no object/],
    // They have no effect, and whoever writes them expects one.
    [{ tiers: { heavy: { files: ["a"] } } }, /unknown "tiers\.heavy"/],
    [{ tiers: { small: { reuse: false } } }, /unknown "tiers\.small"/],
    [{ tiers: { large: { reuse: "24h" } } }, /unknown "tiers\.large\.reuse"/],
    [{ tiers: { large: { project: ["a"] } } }, /unknown "tiers\.large\.project"/],
    [{ tiers: { large: { category: ["a"] } } }, /unknown "tiers\.large\.category"/],
    [{ tiers: { large: { marker: ["a"] } } }, /unknown "tiers\.large\.marker"/],
    [{ small: { network: "refuse" } }, /unknown "small\.network"/],
  ] as const) {
    w.write("still-green.json", JSON.stringify({ ...full, ...change }));
    assert.throws(() => findProject(w.cwd), message);
  }
});

test("durations", () => {
  assert.deepEqual(["30s", "10m", "24h", "7d", "", "1.5h", "h"].map(milliseconds), [
    30_000,
    600_000,
    86_400_000,
    604_800_000,
    null,
    null,
    null,
  ]);
});
