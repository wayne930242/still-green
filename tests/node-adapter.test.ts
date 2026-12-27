import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { cli, posix, suite, world } from "./world.ts";

const node = process.execPath;

/** Rows without their time: path, result, tests, skipped. */
const rows = (record: { files: [string, string, number, number, number][] }) =>
  record.files.map(([path, result, , tests, skipped]) => [path, result, tests, skipped]);

test("each file has a row, and a file that crashed has failed", (t) => {
  const w = world(t, suite);
  assert.equal(w.wrapped([node, "--test"]).code, 1);
  const record = w.record();
  assert.deepEqual(rows(record), [
    ["crash.test.mjs", "fail", 0, 0],
    ["fail.test.mjs", "fail", 2, 0],
    ["pass.test.mjs", "pass", 4, 0],
    ["plain.test.mjs", "pass", 0, 0],
    ["skipped.test.mjs", "pass", 2, 2],
  ]);
  assert.deepEqual(record.failed.sort(), [
    ["crash.test.mjs", ""],
    ["fail.test.mjs", "bad"],
  ]);
  assert.deepEqual(record.counts, { files: 5, tests: 8, failed: 2, skipped: 2 });
  assert.equal(record.verdict, "red");
  assert.equal(record.parts.runtime, `node ${process.versions.node}`);
  assert.ok(record.files.every(([, , ms]) => ms > 0));
  assert.deepEqual([record.key, record.reusable], [null, false]);
});

test("one process for all files gives the same rows", (t) => {
  const w = world(t, suite);
  assert.equal(w.wrapped([node, "--test", "--experimental-test-isolation=none"]).code, 1);
  assert.deepEqual(rows(w.record()), [
    ["crash.test.mjs", "fail", 0, 0],
    ["fail.test.mjs", "fail", 2, 0],
    ["pass.test.mjs", "pass", 4, 0],
    ["plain.test.mjs", "pass", 0, 0],
    ["skipped.test.mjs", "pass", 2, 2],
  ]);
});

test("failures Node reports only beside the file's own result count for the file", (t) => {
  const w = world(t, {
    "hook.test.mjs": `import test, { after } from "node:test"; test("fine", () => {}); after(() => { throw new Error("late"); });`,
    "helper.mjs": `import test from "node:test"; export const define = () => test("shared", () => { throw new Error("no"); });`,
    "uses.test.mjs": `import { define } from "./helper.mjs"; define();`,
    "todo.test.mjs": `import test from "node:test"; test("fine", () => {}); test("open", { todo: true }, () => { throw new Error("known"); });`,
  });
  assert.equal(w.wrapped([node, "--test"]).code, 1);
  assert.deepEqual(rows(w.record()), [
    ["hook.test.mjs", "fail", 1, 0],
    ["todo.test.mjs", "pass", 2, 1],
    ["uses.test.mjs", "fail", 1, 0],
  ]);
});

for (const { name, args, code, bare = 0, verdict = "empty", says } of [
  { name: "a pattern that matches no file", args: ["none/*.mjs"], code: 126, says: /no file matches none\/\*\.mjs/ },
  {
    name: "a name nobody has",
    args: ["--test-name-pattern=nobody", "pass.test.mjs"],
    code: 126,
    says: /no test matches/,
  },
  {
    name: "a name nobody has, in one process",
    args: ["--experimental-test-isolation=none", "--test-name-pattern", "nobody", "pass.test.mjs"],
    code: 126,
    says: /no test matches/,
  },
  {
    name: "a name somebody has",
    args: ["--test-name-pattern=two", "pass.test.mjs", "fail.test.mjs"],
    code: 0,
    verdict: "green",
  },
  { name: "a file with only skipped tests", args: ["skipped.test.mjs"], code: 0, says: /no test ran/ },
  {
    name: "a name only a skipped test has",
    args: ["--test-name-pattern=later", "skipped.test.mjs"],
    code: 0,
    says: /no test ran/,
  },
  {
    name: "a file whose tests are all left out",
    args: ["--experimental-test-isolation=none", "--test-skip-pattern=.", "pass.test.mjs"],
    code: 0,
    says: /no test ran/,
  },
  { name: "a file of plain assertions", args: ["plain.test.mjs"], code: 0, says: /no test ran/ },
  { name: "a shard without files", args: ["--test-shard=2/2", "pass.test.mjs"], code: 0, says: /no test ran/ },
  { name: "a file that is not there", args: ["none.test.mjs"], code: 1, bare: 1, verdict: "red" },
]) {
  test(`${name} gives ${code}`, (t) => {
    const w = world(t, suite);
    const command = [node, "--test", ...args];
    assert.equal(w.bare(command).code, bare);
    const run = w.wrapped(command);
    assert.equal(run.code, code);
    if (says) assert.match(run.err, says);
    assert.deepEqual([w.record().verdict, w.record().exit], [verdict, code]);
    if (code === 126) assert.equal(w.wrapped(["--allow-empty", ...command]).code, 0);
  });
}

test("a runner that ends 0 without a report is no pass", (t) => {
  const w = world(t, suite);
  // Node believes it is inside a test file, runs nothing and ends 0.
  const run = w.wrapped([node, "--test", "fail.test.mjs"], { env: { NODE_TEST_CONTEXT: "child-v8" } });
  assert.equal(run.code, 0);
  assert.match(run.err, /without a whole report/);
  assert.equal(w.record().verdict, "partial");
});

test("a run stopped after a failure knows the file that failed", { skip: !posix }, async (t) => {
  const w = world(t, {
    "fail.test.mjs": `${suite["fail.test.mjs"]}
      import { writeFileSync } from "node:fs";
      process.on("exit", () => writeFileSync("failed", ""));`,
    "slow.test.mjs": `import test from "node:test"; test("slow", () => new Promise((r) => setTimeout(r, 60000)));`,
  });
  const command = [cli, node, "--test", "--test-concurrency=2"];
  const child = spawn(node, command, { cwd: w.cwd, env: w.env, stdio: "ignore", detached: true });
  const ended = new Promise((resolve) => child.once("exit", resolve));
  const events = () => {
    const [folder] = readdirSync(w.temp).filter((name) => name.startsWith("still-green-"));
    const file = join(w.temp, folder ?? "", "events");
    return folder && existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  while (!events().includes('"failed"') && child.exitCode === null) await new Promise((r) => setTimeout(r, 20));
  child.kill("SIGTERM");
  await ended;
  assert.equal(w.record().verdict, "stopped");
  assert.deepEqual(w.record().files.find(([path]) => path === "fail.test.mjs")?.[1], "fail");
});

test("a watching runner leaves no record", { skip: !posix }, async (t) => {
  const w = world(t, suite);
  const command = [cli, node, "--watch", "--test", "pass.test.mjs"];
  const child = spawn(node, command, { cwd: w.cwd, env: w.env, stdio: ["ignore", "pipe", "ignore"], detached: true });
  const ended = new Promise((resolve) => child.once("exit", resolve));
  const printed = new Promise((resolve) => child.stdout.once("data", () => resolve("printed")));
  assert.equal(await Promise.race([printed, ended]), "printed");
  child.kill("SIGTERM");
  await ended;
  assert.equal(w.records().length, 0);
});

test("a command is the same whatever the order of its files, its workers and its reporter", (t) => {
  const w = world(t, suite);
  const hash = (...args: string[]) => {
    w.wrapped([node, "--test", ...args]);
    const known = seen;
    seen = new Set(w.records().map((record) => record.id));
    return w.records().find((record) => !known.has(record.id))?.what;
  };
  let seen = new Set<string>();
  const first = hash("pass.test.mjs", "plain.test.mjs");
  assert.equal(first?.select, "pass.test.mjs plain.test.mjs");
  const again = hash("--test-concurrency=1", "--test-reporter=dot", "plain.test.mjs", "pass.test.mjs");
  assert.equal(again?.hash, first?.hash);
  const different = [
    hash("pass.test.mjs"),
    hash("--test-name-pattern=one", "pass.test.mjs", "plain.test.mjs"),
    hash("--test-shard=1/2", "pass.test.mjs", "plain.test.mjs"),
    hash("--test-reporter=junit", "pass.test.mjs", "plain.test.mjs"),
  ];
  assert.equal(new Set([first, ...different].map((what) => what?.hash)).size, 5);
  assert.deepEqual([different[1]?.args, different[2]?.shard], [["--test-name-pattern=one"], "1/2"]);
});

test("a record holds no secret, output or error text", (t) => {
  const w = world(t, {
    "leaky.test.mjs": `import test from "node:test";
      console.log("sekret-printed");
      test("named", () => { throw new Error("sekret-error"); });
      test("x".repeat(300), () => { throw new Error("no"); });`,
    "tool.mjs": `console.log("sekret-printed");`,
  });
  const more = { env: { TOKEN: "sekret-env" } };
  w.wrapped([node, "--test", "leaky.test.mjs", "--token=sekret-1", "--token", "sekret-2"], more);
  w.wrapped([node, "--test", "--token", "sekret-3", "leaky.test.mjs"], more);
  w.wrapped([node, "tool.mjs", "--token=sekret-4", "--password", "sekret-5", "sekret-6"], more);
  const texts = readdirSync(w.store, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".json"))
    .map((name) => name + readFileSync(join(w.store, name), "utf8"));
  assert.equal(texts.length, 3);
  for (const text of texts) assert.doesNotMatch(text, /sekret/);
  const [leaky] = w.records().filter((record) => record.files.length > 0);
  assert.deepEqual(
    leaky?.failed.map(([, name]) => name.length).sort((a, b) => a - b),
    [5, 200],
  );
  assert.match(leaky?.what.select ?? "", /--token/);
  const tool = w.records().find((record) => record.verdict === "green");
  assert.deepEqual(tool?.what.args, ["tool.mjs", "--token", "--password", "…", "…"]);
});

test("another command is known by its exit code only", (t) => {
  const w = world(t);
  w.wrapped([node, "-e", "0"]);
  const { verdict, counts, files, what } = w.record();
  assert.deepEqual([verdict, counts, files, what.args], ["green", null, [], ["-e", "…"]]);
});
