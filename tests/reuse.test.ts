import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { RunRecord } from "../src/record.ts";
import { counted, node, repo } from "./repo.ts";
import { cli, posix, pty, suite, terminal, world } from "./world.ts";

const command = [node, "--test", "a.test.mjs"];
const files = { "a.test.mjs": counted };
type Repo = ReturnType<typeof repo>;

/** Runs the command and says whether the test ran, with the answer. */
function go(w: Repo, words: string[] = command, more: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  const before = w.ran();
  const { code, err, out } = w.wrapped(words, more);
  return { code, err, out, ran: w.ran() - before };
}
const passes = (w: Repo, words = command) => {
  const { code, ran, err } = go(w, words);
  assert.deepEqual([code, ran], [0, 1], err);
};
const reused = (w: Repo, words = command, more = {}) => {
  const { code, ran, err } = go(w, words, more);
  assert.deepEqual([code, ran], [0, 0], err);
  assert.match(err, /^still-green: not run: passed .* on the same inputs/);
};
/** The next run is real, and says why. */
const runs = (w: Repo, says: RegExp, words = command, code = 0) => {
  const run = go(w, words);
  assert.deepEqual([run.code, run.ran], [code, 1], run.err);
  assert.match(run.err, says);
};
const red = (w: Repo, on: boolean) =>
  on ? writeFileSync(join(w.temp, "red"), "") : rmSync(join(w.temp, "red"), { force: true });
const folder = (w: Repo, name: "red" | "runs") => join(w.store, "app", name);
const last = (w: Repo) =>
  w
    .records()
    .sort((a, b) => (a.at < b.at ? -1 : 1))
    .at(-1) as RunRecord;

test("what passed on the same inputs is not run again, and says so", (t) => {
  const w = repo(t, files);
  passes(w);
  assert.deepEqual([w.record().reusable, w.record().why], [true, null]);
  assert.match(w.record().key ?? "", /^[0-9a-f]{64}$/);
  const { err, out } = go(w);
  assert.match(
    err,
    /^still-green: not run: passed \d+ s ago on the same inputs \(run [0-9a-f]{8}, 1 file, 1 test, .*s\)\. Again: --fresh "<why>"\n$/,
  );
  assert.equal(out, "");
  reused(w, [node, "--test", "--test-reporter=dot", "a.test.mjs"]);
  assert.equal(w.records().length, 1);
  // Files that pass one after another may fail side by side.
  runs(w, /no run of this command/, [node, "--test", "--test-concurrency=1", "a.test.mjs"]);
});

for (const git of ["tree", "commit"]) {
  test(`a dirty run, then a commit of the same content, with "git": "${git}"`, (t) => {
    const w = repo(t, files, { config: { git } });
    w.write("a.test.mjs", `${counted}\n// changed`);
    passes(w);
    w.commit();
    if (git === "tree") reused(w);
    else runs(w, /since the last run: commit/);
  });
}

for (const git of ["tree", "commit"]) {
  test(`a file git begins or ceases to track counts, with "git": "${git}"`, (t) => {
    const w = repo(t, { ...files, "old.txt": "old" }, { config: { git } });
    w.write("new.txt", "new");
    rmSync(join(w.cwd, "old.txt"));
    passes(w);
    reused(w);
    // A test that asks `git ls-files` now sees another list, though every file is as it was.
    w.git("add", "new.txt");
    runs(w, /since the last run: untracked changed/);
    w.git("rm", "-q", "--cached", "old.txt");
    runs(w, /since the last run: untracked changed/);
    w.commit();
    if (git === "tree") reused(w);
    else runs(w, /since the last run: commit/);
  });
}

test("a package answers for itself alone, whatever its neighbour has in common with it", (t) => {
  const config = `{ "v": 1, "project": "mono", "git": "tree" }`;
  const names = ["a", "b"].flatMap((name) => [
    [`${name}/still-green.json`, config],
    [`${name}/a.test.mjs`, counted],
  ]);
  const w = repo(t, Object.fromEntries(names), { config: null });
  const [a, b] = [{ cwd: join(w.cwd, "a") }, { cwd: join(w.cwd, "b") }];
  const only = ["--reuse-only", ...command];
  assert.equal(go(w, command, a).ran, 1);
  assert.deepEqual([go(w, only, a).code, go(w, only, b).code], [0, 75]);
  red(w, true);
  const first = go(w, command, b);
  assert.deepEqual([first.code, first.ran], [1, 1]);
  assert.match(first.err, /since the last run: folder changed/);
  red(w, false);
  // The red one is marked, and only for itself.
  reused(w, command, a);
  const second = go(w, command, b);
  assert.deepEqual([second.code, second.ran], [0, 1]);
  assert.match(second.err, /failed .* on the same inputs/);
  assert.deepEqual([go(w, only, a).code, go(w, only, b).code], [0, 75]);
});

test("a second worktree reuses, another shard, folder, name or variable does not", (t) => {
  const w = repo(t, { ...files, "sub/a.test.mjs": counted });
  passes(w);
  const second = join(w.temp, "second");
  w.git("worktree", "add", "-q", "--detach", second);
  const there = w.bare([node, cli, ...command]);
  assert.match(there.err, /not run/);
  const inSecond = w.bare([
    node,
    "-e",
    `process.chdir(${JSON.stringify(second)});
    const { status, stderr } = require("node:child_process").spawnSync(process.execPath, ${JSON.stringify([cli, ...command])}, { encoding: "utf8" });
    console.log(status, stderr)`,
  ]);
  assert.match(inSecond.out, /^0 still-green: not run/);

  runs(w, /no run of this command/, [node, "--test", "sub/a.test.mjs"]);
  runs(w, /no run of this command/, [node, "--test", "--test-shard=1/1", "a.test.mjs"]);
  runs(w, /no run of this command/, [node, "--test", "--test-name-pattern=counted", "a.test.mjs"]);
  const released = go(w, command, { env: { SB_RELEASE: "1" } });
  assert.deepEqual([released.ran, released.code], [1, 0]);
  assert.match(released.err, /since the last run: env SB_RELEASE/);
});

test("two values the record cannot tell apart are two commands", (t) => {
  const w = repo(t, files);
  const digest = (n: number) => createHash("sha256").update(`--token=${n}`).digest("hex").slice(0, 4);
  const seen = new Map<string, number>();
  let n = 0;
  while (!seen.has(digest(n))) seen.set(digest(n), n++);
  const words = (value?: number) => [node, "--test", "a.test.mjs", `--token=${value}`];
  passes(w, words(seen.get(digest(n))));
  passes(w, words(n));
  assert.equal(new Set(w.records().map(({ what }) => what.hash)).size, 1);
  assert.equal(new Set(w.records().map(({ key }) => key)).size, 2);
});

test("without a config, or with reuse off, nothing is reused and nothing is said", (t) => {
  for (const config of [null, { small: { reuse: false } }]) {
    const w = repo(t, files, { config });
    for (const _ of [1, 2]) assert.deepEqual([go(w).ran, go(w).err], [1, ""]);
    assert.deepEqual([w.records()[0]?.key, w.records()[0]?.reusable], [null, false]);
  }
});

test("a pass holds for a day, or as long as the config says", (t) => {
  const age = (w: Repo, hours: number) => {
    for (const [file, text] of Object.entries(w.bytes(folder(w, "runs")))) {
      const record = JSON.parse(Buffer.from(text, "base64").toString()) as RunRecord;
      record.at = new Date(Date.now() - hours * 3_600_000).toISOString();
      writeFileSync(file, JSON.stringify(record));
    }
  };
  for (const [config, hours] of [
    [{}, 24],
    [{ small: { reuse: "2h" } }, 2],
  ] as const) {
    const w = repo(t, files, { config });
    passes(w);
    age(w, hours - 0.1);
    reused(w);
    age(w, hours + 0.1);
    runs(w, /the last pass is \d+ h old/);
    age(w, -1);
    runs(w, /comes from the future/);
  }
});

test("a red on the same inputs means run, whatever came before or after it", (t) => {
  const w = repo(t, files);
  passes(w);
  red(w, true);
  runs(w, /fresh: flaky\?/, ["--fresh", "flaky?", ...command], 1);
  assert.equal(last(w).fresh, "flaky?");
  red(w, false);
  runs(w, /failed .* on the same inputs/);
  runs(w, /failed .* on the same inputs/);
  // The mark speaks for itself, without the red record.
  for (const [file, text] of Object.entries(w.bytes(folder(w, "runs"))))
    if (Buffer.from(text, "base64").toString().includes(`"verdict":"red"`)) rmSync(file);
  runs(w, /failed .* on the same inputs/);
  w.write("fixed.txt", "");
  passes(w);
  reused(w);
});

test("a red of another command counts, however it was seen", { skip: !posix }, async (t) => {
  const failing = { ...files, "fail.test.mjs": suite["fail.test.mjs"] };
  const slow = `${suite["fail.test.mjs"]} test("slow", () => new Promise((resolve) => setTimeout(resolve, 15000)));`;
  for (const [name, words, more = {}] of [
    ["the whole", [node, "--test"]],
    ["a shard", [node, "--test", "--test-shard=2/2", "a.test.mjs", "fail.test.mjs"]],
    ["a machine's report", [node, "--test", "--test-reporter=junit", "fail.test.mjs"]],
    ["undeclared files", [node, "--test", "fail.test.mjs"], { ".gitignore": "extra\n" }],
    ["a runner of which only the exit code is known", [node, "fail.test.mjs"]],
  ] as [string, string[], Record<string, string>?][]) {
    const w = repo(t, { ...failing, ...more });
    passes(w);
    if (more[".gitignore"]) w.write("extra", "");
    assert.equal(w.wrapped(words).code, 1, name);
    rmSync(join(w.cwd, "extra"), { force: true });
    runs(w, /failed .* on the same inputs/);
  }

  for (const signal of ["SIGTERM", "SIGQUIT"] as const) {
    const w = repo(t, { ...files, "fail.test.mjs": slow });
    passes(w);
    const child = spawn(node, [cli, node, "--test", "fail.test.mjs"], {
      cwd: w.cwd,
      env: w.env,
      stdio: "ignore",
      detached: true,
    });
    const ended = new Promise((resolve) => child.once("exit", resolve));
    const events = () =>
      readdirSync(w.temp, { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith("events"))
        .some((name) => readFileSync(join(w.temp, name), "utf8").includes('"failed"'));
    while (!events() && child.exitCode === null) await new Promise((r) => setTimeout(r, 20));
    child.kill(signal);
    await ended;
    runs(w, /failed .* on the same inputs/);
    assert.equal(w.records().filter(({ verdict }) => verdict === "stopped").length, 1, signal);
  }
});

test("a red that cannot be marked is said, and its key is not reused", (t) => {
  const w = repo(t, files);
  passes(w);
  writeFileSync(folder(w, "red"), "");
  red(w, true);
  runs(w, /the red run cannot be marked/, ["--fresh", "again", ...command], 1);
  red(w, false);
  runs(w, /cannot tell whether these inputs failed before/);
  rmSync(folder(w, "red"));
  runs(w, /failed .* on the same inputs/);
});

test("a broken record stops neither a run nor the mark of a red one", (t) => {
  const w = repo(t, files);
  passes(w);
  for (const [file, text] of Object.entries(w.bytes(folder(w, "runs")))) {
    const { failed: _, ...broken } = JSON.parse(Buffer.from(text, "base64").toString()) as RunRecord;
    writeFileSync(file, JSON.stringify(broken));
  }
  red(w, true);
  runs(w, /the records cannot be read/, command, 1);
  assert.equal(Object.keys(w.bytes(folder(w, "red"))).length, 1);
  rmSync(join(w.cwd, ".git"), { recursive: true, force: true });
  runs(w, /the red run cannot be marked, since its inputs cannot be told/, command, 1);
});

test("a mark outlives the records it speaks against", (t) => {
  const w = repo(t, files);
  red(w, true);
  assert.equal(go(w).code, 1);
  red(w, false);
  const [mark = ""] = Object.keys(w.bytes(folder(w, "red")));
  const day = 24 * 3_600_000;
  // The mark was made long ago, and this run on the same inputs renews it.
  writeFileSync(join(w.store, "app", "pruned"), "");
  w.bare([
    node,
    "-e",
    `const { utimesSync } = require("node:fs"); const old = Date.now() / 1000 - 59 * 86400;
    utimesSync(${JSON.stringify(mark)}, old, old)`,
  ]);
  runs(w, /failed/);
  const prune = `import { prune } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    prune(${JSON.stringify(join(w.store, "app"))}, Date.now() + 31 * ${day});`;
  assert.equal(w.bare([node, "--input-type=module", "-e", prune]).code, 0);
  assert.deepEqual([w.records().length, existsSync(mark)], [0, true]);
});

test("a run that proves too little is not reused", (t) => {
  for (const [name, more, words, why, config = {}] of [
    ["a file without tests", { "b.test.mjs": suite["plain.test.mjs"] }, [], /b\.test\.mjs ran no test/],
    [
      "a file that ends itself midway",
      {
        "b.test.mjs": `import test from "node:test"; test("one", () => process.exit(0)); test("two", () => { throw 1; });`,
      },
      [],
      /b\.test\.mjs ran no test/,
    ],
    ["a report for a machine", {}, ["--test-reporter=junit"], /--test-reporter/],
    ["coverage", {}, ["--experimental-test-coverage"], /--experimental-test-coverage/],
    ["one process for all files", {}, ["--experimental-test-isolation=none"], /isolation/],
    ["coverage, spelt as Node also takes it", {}, ["--experimental_test_coverage"], /--experimental-test-coverage/],
    ["one process, spelt as Node also takes it", {}, ["--experimental_test_isolation=none"], /isolation/],
    [
      "files that change",
      {
        "b.test.mjs": `${suite["pass.test.mjs"]} import { writeFileSync } from "node:fs"; writeFileSync("made.txt", "");`,
      },
      [],
      /tree, untracked changed during the run/,
    ],
    ["a file the project names", {}, [], /a\.test\.mjs is in noReuse/, { noReuse: ["./a.*"] }],
    [
      "a folder the project names",
      { "tests/history/b.test.mjs": suite["pass.test.mjs"] },
      ["tests/history/b.test.mjs"],
      /tests\/history\/b\.test\.mjs is in noReuse/,
      { noReuse: ["tests/history"] },
    ],
    [
      "a file that is put back before the end",
      {
        "v.txt": "bad",
        "b.test.mjs": `${suite["pass.test.mjs"]} import { writeFileSync } from "node:fs";
          writeFileSync("v.txt", "good"); writeFileSync("v.txt", "bad");`,
      },
      [],
      /v\.txt was written during the run/,
    ],
    [
      "a file that is there only during the run",
      {
        "b.test.mjs": `${suite["pass.test.mjs"]} import { rmSync, writeFileSync } from "node:fs";
          writeFileSync("local.js", ""); rmSync("local.js");`,
      },
      [],
      /the folder \. was written during the run/,
    ],
    [
      "the same in a folder that holds only folders",
      {
        "lib/deep/v.txt": "",
        "b.test.mjs": `${suite["pass.test.mjs"]} import { rmSync, writeFileSync } from "node:fs";
          writeFileSync("lib/local.js", ""); rmSync("lib/local.js");`,
      },
      [],
      /the folder lib was written during the run/,
    ],
    [
      "the same where only the folder of an output lies, which was there before",
      {
        ".gitignore": "build",
        "build/reports/old.txt": "",
        "b.test.mjs": `${suite["pass.test.mjs"]} import { rmSync, writeFileSync } from "node:fs";
          writeFileSync("local.js", ""); rmSync("local.js");`,
      },
      [],
      /the folder \. was written during the run/,
      { outputs: ["build/reports/junit", "build/reports/old.txt"] },
    ],
    [
      "a large place that is not there",
      {},
      [],
      /tiers\.large\.files tests\/lagre matches nothing/,
      { tiers: { large: { files: ["tests/lagre"] } } },
    ],
    ["a module from outside", {}, ["--import", "../temp/setup.mjs"], /--import leads out of the checkout/],
  ] as [string, Record<string, string>, string[], RegExp, object?][]) {
    const w = repo(t, { ...files, ...more }, { config });
    writeFileSync(join(w.temp, "setup.mjs"), "");
    const all = [node, "--test", ...words, "*.test.mjs"];
    passes(w, all);
    assert.deepEqual([last(w).verdict, last(w).reusable], ["green", false], name);
    assert.match(last(w).why ?? "", why);
  }
});

test("coverage that a tool around still-green collects is a run of its own", (t) => {
  const w = repo(t, files);
  const env = { NODE_V8_COVERAGE: join(w.temp, "coverage") };
  for (const _ of [1, 2]) assert.deepEqual([go(w, command, { env }).ran, last(w).reusable], [1, false]);
  assert.match(last(w).why ?? "", /NODE_V8_COVERAGE/);
});

const isolated = { skip: !process.allowedNodeEnvironmentFlags.has("--test-isolation") && "not taken from there" };
test("an option of NODE_OPTIONS counts whether its value stands behind a space or a sign", isolated, (t) => {
  const w = repo(t, files);
  for (const NODE_OPTIONS of ["--experimental-test-isolation=none", "--experimental-test-isolation none"]) {
    assert.equal(go(w, command, { env: { NODE_OPTIONS } }).ran, 1);
    assert.match(last(w).why ?? "", /isolation/, NODE_OPTIONS);
  }
});

test("noReuse holds in any letter case the disk takes", (t) => {
  const w = repo(t, { "tests/history/a.test.mjs": counted }, { config: { noReuse: ["Tests/history"] } });
  const all = [node, "--test", "tests/history/a.test.mjs"];
  for (const _ of [1, 2]) assert.deepEqual([go(w, all).ran, last(w).reusable], [1, false]);
  assert.match(last(w).why ?? "", /is in noReuse|matches nothing/);
});

test("outputs may come and go beside the files of the project", (t) => {
  const made = `${counted} import { mkdirSync, rmSync } from "node:fs"; rmSync("made", { recursive: true, force: true }); mkdirSync("made");`;
  const w = repo(t, { "a.test.mjs": made, ".gitignore": "made/\n" }, { config: { outputs: ["made"] } });
  passes(w);
  reused(w);
});

test("a pass through a pipe does not answer for a terminal, where Node colours what the tests start", terminal, (t) => {
  const w = repo(t, files);
  passes(w);
  const shown = () => w.bare(["python3", pty, node, cli, ...command]).out;
  assert.doesNotMatch(shown(), /not run/);
  assert.equal(w.ran(), 2);
  assert.match(shown(), /not run: passed/);
  reused(w);
});

test("a path in quotes in NODE_OPTIONS is not followed, so nothing is reused", (t) => {
  const w = repo(t, files);
  mkdirSync(join(w.temp, "out side"));
  writeFileSync(join(w.temp, "out side", "setup.cjs"), "");
  const env = { NODE_OPTIONS: `--require "${w.temp.replaceAll("\\", "/")}/out side/setup.cjs"` };
  for (const _ of [1, 2]) assert.deepEqual([go(w, command, { env }).ran, last(w).reusable], [1, false]);
  assert.match(last(w).why ?? "", /NODE_OPTIONS holds a quote/);
});

test("a test that reads the history is not reused on another history", (t) => {
  const w = repo(t, files, { config: { noReuse: ["a.test.mjs"] } });
  passes(w);
  w.git("commit", "-q", "--amend", "-m", "same tree, other history");
  passes(w);
});

test("a command still-green does not know is not reused", (t) => {
  const w = repo(t, files);
  for (const _ of [1, 2]) passes(w, [node, "a.test.mjs"]);
  assert.match(last(w).why ?? "", /only its exit code/);
});

test("a test that reaches another machine is named and not reused", (t) => {
  const reach = (where: string, how = "net.connect") => `import net from "node:net"; import test from "node:test";
    test("reach", () => new Promise((done) => {
      const socket = ${how}(${where});
      socket.on("error", done).on("connect", () => { socket.end(); done(); });
      setTimeout(() => { socket.destroy(); done(); }, 200);
    }));`;
  const fetching = `import test from "node:test";
    test("fetch", () => fetch("http://192.0.2.1:8080/", { signal: AbortSignal.timeout(200) }).catch(() => {}));`;
  const sending = (how: string) => `import dgram from "node:dgram"; import test from "node:test";
    test("send", () => new Promise((done) => {
      const socket = dgram.createSocket("udp4").on("error", () => {});
      const end = () => { socket.close(); done(); };
      ${how};
    }));`;
  for (const [text, far] of [
    [sending(`socket.send("x", 9, "192.0.2.1", end)`), true],
    [sending(`socket.send("abc", 1, 1, 9, "192.0.2.1", end)`), true],
    [sending(`socket.connect(9, "192.0.2.1", end)`), true],
    [sending(`socket.send("192.0.2.1", 9, "127.0.0.1", end)`), false],
    [sending(`socket.send("x", 9, end)`), false],
    [reach(`{ host: "192.0.2.1", port: 9 }`), true],
    [reach(`9, "192.0.2.1"`), true],
    [reach(`9, "192.0.2.1"`, "new net.Socket().connect"), true],
    [reach(`9, "127.0.0.1"`, "new net.Socket().connect"), false],
    [fetching, true],
    [
      `import http from "node:http"; import test from "node:test";
      test("get", () => new Promise((done) => http.get("http://192.0.2.1:8080/", { timeout: 200 }).on("error", done)
        .on("timeout", function () { this.destroy(); done(); })));`,
      true,
    ],
    [
      `import http from "node:http"; import test from "node:test";
      test("own server", async () => {
        const server = http.createServer((_, answer) => answer.end("hello")).listen(0);
        await new Promise((done) => server.once("listening", done));
        await (await fetch("http://localhost:" + server.address().port + "/some/path")).text();
        server.closeAllConnections(); server.close();
      });`,
      false,
    ],
    [reach("9"), false],
    [reach(`9, "127.0.0.1"`), false],
    [reach(`{ port: 9, host: "::1" }`), false],
    [reach(`{ path: "/no/such/socket" }`), false],
  ] as const) {
    const w = repo(t, { "a.test.mjs": text });
    // fetch keeps trying for ten seconds after it was called off.
    const { code, err } = w.wrapped([node, "--test", "--test-force-exit", "a.test.mjs"]);
    assert.equal(code, 0, err);
    assert.equal(w.record().reusable, !far, text);
    if (far) {
      assert.match(w.record().why ?? "", /a\.test\.mjs reached another machine/);
      assert.match(err, /a\.test\.mjs reached another machine/);
    }
  }
});

test("the newest run on the same inputs decides, also when it proved too little", (t) => {
  const w = repo(t, files);
  passes(w);
  // Whoever edits a file during a run learns nothing of either state.
  const slow = w.bare([
    node,
    "-e",
    `const { spawn } = require("node:child_process"); const { writeFileSync } = require("node:fs");
    const run = spawn(process.execPath, ${JSON.stringify([cli, "--fresh", "again", ...command])}, { stdio: ["ignore", "ignore", "pipe"] });
    run.stderr.once("data", () => writeFileSync("late.txt", ""));
    run.on("exit", (code) => process.exit(code));`,
  ]);
  assert.equal(slow.code, 0);
  rmSync(join(w.cwd, "late.txt"));
  assert.match(last(w).why ?? "", /tree, untracked changed during the run/);
  runs(w, /the last run on the same inputs is not reusable: tree, untracked changed/);
  reused(w);
});

test("two runs of one key at once both run", async (t) => {
  const w = repo(t, files);
  const start = () =>
    new Promise((resolve) => spawn(node, [cli, ...command], { cwd: w.cwd, env: w.env }).once("exit", resolve));
  assert.deepEqual(await Promise.all([start(), start()]), [0, 0]);
  assert.equal(w.ran(), 2);
  reused(w);
});

test("--fresh wants a reason", (t) => {
  const w = repo(t, files);
  for (const words of [["--fresh"], ["--fresh", "", ...command], ["--fresh=", ...command]]) {
    assert.equal(w.wrapped(words).code, 2);
  }
  assert.equal(w.ran(), 0);
});

test("--reuse-only answers 0 or 75, runs nothing and writes nothing", (t) => {
  const w = repo(t, files);
  const ask = (words: string[], env: NodeJS.ProcessEnv = {}) => {
    const before = JSON.stringify(w.bytes(w.store));
    const { code, ran } = go(w, words, { env });
    assert.deepEqual([ran, JSON.stringify(w.bytes(w.store)) === before], [0, true]);
    return code;
  };
  const only = ["--reuse-only", ...command];
  assert.equal(ask(only), 75);
  assert.equal(existsSync(w.store), false);
  passes(w);
  assert.equal(ask(only), 0);
  for (const words of [
    ["--reuse-only"],
    ["--reuse-only", "--bogus", ...command],
    ["--bogus", ...only],
    ["--reuse-only", "--fresh", "why", ...command],
    ["--reuse-only", "--help"],
    ["--reuse-only", "why", ...command],
    ["--reuse-only", "no-such-command-here"],
    ["--reuse-only", node, "a.test.mjs"],
  ])
    assert.equal(ask(words), 75, words.join(" "));
  assert.equal(ask(only, { STILL_GREEN: "off" }), 75);
  assert.equal(ask(only, { STILL_GREEN_RUN: "outer" }), 75);
  assert.equal(ask(only, { PATH: w.temp }), 75);
  w.write("still-green.json", "{");
  assert.equal(ask(only), 75);
  const bare = world(t, files);
  assert.equal(bare.wrapped(only).code, 75);
});

test("STILL_GREEN=reuse-only asks like --reuse-only where the words are out of reach, and is no input itself", (t) => {
  const w = repo(t, files);
  const ask = (words: string[], env: NodeJS.ProcessEnv = {}) => {
    const before = JSON.stringify(w.bytes(w.store));
    const { code, ran, err } = go(w, words, { env: { STILL_GREEN: "reuse-only", ...env } });
    assert.deepEqual([ran, JSON.stringify(w.bytes(w.store)) === before], [0, true], words.join(" "));
    return { code, err };
  };
  assert.equal(ask(command).code, 75);
  assert.equal(existsSync(w.store), false);
  passes(w);
  const { code, err } = ask(command);
  assert.equal(code, 0);
  assert.match(err, /^still-green: not run: passed .*\n$/);
  assert.equal(ask(["--reuse-only", ...command]).code, 0);
  for (const words of [
    ["--fresh", "why", ...command],
    ["--tier", "large", ...command],
    ["--bogus", ...command],
    // They end 0 without a pass, and here 0 says that one holds.
    ["why", ...command],
    ["report"],
    ["--help"],
    ["--version"],
    [],
    [node, "a.test.mjs"],
  ])
    assert.equal(ask(words).code, 75, words.join(" "));
  assert.equal(ask(command, { STILL_GREEN_RUN: "outer" }).code, 75);
  reused(w);
  red(w, true);
  w.write("b.txt", "");
  assert.equal(ask(command).code, 75);
});

test("why says what would happen, runs nothing and changes nothing", (t) => {
  const w = repo(t, { ...files, ".gitignore": "dist/\n" }, { config: { outputs: ["dist/a"] } });
  const why = (says: RegExp, words = command) => {
    const before = JSON.stringify([w.bytes(w.store), w.bytes(w.cwd)]);
    const { code, out, err, ran } = go(w, ["why", ...words]);
    assert.deepEqual([code, err, ran], [0, "", 0]);
    assert.match(out, says);
    assert.equal(JSON.stringify([w.bytes(w.store), w.bytes(w.cwd)]), before);
  };
  why(/^run: no run of this command/);
  passes(w);
  why(/^reuse: passed/);
  why(/^reuse: passed/, ["--", ...command]);
  why(/^run: fresh: because/, ["--fresh", "because", ...command]);
  w.write("b.txt", "");
  why(/^run: .*since the last run: tree/);
  w.write("dist/x/a.js", "");
  w.write("dist/y/a.js", "");
  why(/^run: not reusable: dist\/x is ignored by git and not declared\n.*dist\/y is ignored/);
  assert.equal(w.wrapped(["why"]).code, 2);
  assert.match(world(t, files).wrapped(["why", ...command]).out, /^run: no still-green\.json/);
});

test("a record shows which variables count, and no value of any", (t) => {
  const w = repo(t, { ...files, ".gitignore": ".env\n" });
  w.write(".env", "A=sekret-1");
  mkdirSync(join(w.cwd, "empty"));
  const env = { TOKEN: "sekret-2" };
  assert.equal(go(w, [...command, "--password=sekret-3"], { env }).code, 0);
  assert.equal(w.record().reusable, true);
  assert.match(w.record().parts.env?.TOKEN ?? "", /^[0-9a-f]{4}$/);
  for (const text of Object.values(w.bytes(w.store)))
    assert.doesNotMatch(Buffer.from(text, "base64").toString(), /sekret|\.env/);
});
