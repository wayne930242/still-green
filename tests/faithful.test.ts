import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { cli, posix, pty, suite, terminal, untimed, world } from "./world.ts";

const node = process.execPath;

test("the command's exit code is the answer", (t) => {
  const w = world(t);
  for (const code of [0, 1, 7]) assert.equal(w.wrapped([node, "-e", `process.exit(${code})`]).code, code);
  assert.deepEqual(
    w
      .records()
      .map((record) => [record.verdict, record.exit])
      .sort(),
    [
      ["green", 0],
      ["red", 1],
      ["red", 7],
    ],
  );
});

test("a command ended by a signal ends still-green by that signal", { skip: !posix }, (t) => {
  const w = world(t);
  for (const signal of ["SIGTERM", "SIGKILL", "SIGINT", "SIGABRT"]) {
    const { code, signal: got } = w.wrapped([
      node,
      "-e",
      `process.kill(process.pid, "${signal}"); setTimeout(() => {}, 1e4)`,
    ]);
    assert.deepEqual([code, got], [null, signal]);
  }
  assert.deepEqual(
    w
      .records()
      .map((record) => `${record.signal} ${record.verdict}`)
      .sort(),
    ["SIGABRT red", "SIGINT stopped", "SIGKILL stopped", "SIGTERM stopped"],
  );
});

test("a command that cannot start gives the shell's code and no record", (t) => {
  const w = world(t);
  const { code, err } = w.wrapped(["no-such-command-here"]);
  assert.equal(code, 127);
  assert.match(err, /no-such-command-here: command not found/);
  assert.equal(w.records().length, 0);
});

/** Counts what reaches it, says `ready`, and ends 9 some time after the first signal. */
const counter = `import { writeFileSync } from "node:fs";
  let count = 0;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) process.on(signal, () => {
    count += 1;
    writeFileSync("count", signal + " " + count);
    if (count === 1) setTimeout(() => process.exit(9), 700);
  });
  setTimeout(() => process.exit(1), 15000);
  writeFileSync(process.argv[2], "ready\\n");`;

for (const signal of ["SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT"] as const) {
  test(`${signal} sent to still-green reaches the command, which ends in its own way`, { skip: !posix }, async (t) => {
    const w = world(t, { "counter.mjs": counter });
    // Detached: without a terminal, as in CI.
    const child = spawn(node, [cli, node, "counter.mjs", "started"], {
      cwd: w.cwd,
      env: w.env,
      stdio: "ignore",
      detached: true,
    });
    const ended = new Promise((resolve) => child.once("exit", (code, by) => resolve([code, by])));
    while (!existsSync(join(w.cwd, "started")) && child.exitCode === null) await new Promise((r) => setTimeout(r, 20));
    child.kill(signal);
    assert.deepEqual(await ended, [9, null]);
    assert.equal(readFileSync(join(w.cwd, "count"), "utf8"), `${signal} 1`);
    assert.deepEqual([w.record().verdict, w.record().exit], ["stopped", 9]);
  });
}

for (const [key, signal, where, redirect] of [
  ["c", "SIGINT", "on the terminal", ""],
  ["c", "SIGINT", "with its output in a file", " </dev/null >out 2>&1"],
  ["\\", "SIGQUIT", "on the terminal", ""],
]) {
  test(`Ctrl-${key} reaches the command once, ${where}`, terminal, (t) => {
    const w = world(t, { "counter.mjs": counter });
    const line = `exec "${node}" "${cli}" "${node}" counter.mjs /dev/tty${redirect}`;
    const { code } = w.bare(["python3", pty, `--ctrl-${key}`, "sh", "-c", line]);
    assert.equal(code, 9);
    assert.equal(readFileSync(join(w.cwd, "count"), "utf8"), `${signal} 1`);
    assert.equal(w.record().verdict, "stopped");
  });
}

test("arguments, stdin, folder and environment arrive as they were given", (t) => {
  const w = world(t, {
    "show.mjs": `import { readFileSync } from "node:fs";
      console.log(JSON.stringify([process.argv.slice(2), readFileSync(0, "utf8"), process.cwd(), process.env.MINE]));`,
  });
  const words = ["--allow-empty", "--", "a b", "", "*", "$HOME", 'q"\\', "é", "--fresh"];
  const more = { input: "typed\n", env: { MINE: "x y" } };
  const expected = [words, "typed\n", w.cwd, "x y"];
  assert.deepEqual(JSON.parse(w.wrapped([node, "show.mjs", ...words], more).out), expected);
  assert.deepEqual(JSON.parse(w.wrapped(["--", node, "show.mjs", ...words], more).out), expected);
});

test("a Windows command file gets its arguments unchanged", { skip: posix && "Windows only" }, (t) => {
  const w = world(t, {
    "show.mjs": "console.log(JSON.stringify(process.argv.slice(2)));",
    "node_modules/.bin/show.cmd": `@echo off\r\n"${node}" "%~dp0\\..\\..\\show.mjs" %*\r\n`,
  });
  const words = ["a b", "", "x&y", 'q"q', "50%", "c:\\d\\"];
  const run = w.wrapped([join(w.cwd, "node_modules", ".bin", "show.cmd"), ...words]);
  assert.deepEqual(JSON.parse(run.out), words);
  assert.notEqual(w.wrapped(["npm", "--version"]).out, "");
});

const reporter = `export default async function* (source) {
  for await (const { type, data } of source) if (type === "test:pass") yield "passed " + data.name + "\\n";
}`;
for (const [name, options] of Object.entries({
  "no reporter named": [],
  "a built-in reporter": ["--test-reporter=dot"],
  "a reporter as a word of its own": ["--test-reporter", "tap"],
  "the user's own reporter": ["--test-reporter=./reporter.mjs"],
  "two reporters with destinations": [
    ...["--test-reporter=spec", "--test-reporter-destination=stdout"],
    ...["--test-reporter=./reporter.mjs", "--test-reporter-destination=stderr"],
  ],
  "with coverage": ["--experimental-test-coverage"],
  "under Node's permissions": ["--no-warnings", "--permission", "--allow-fs-read=./", "--allow-child-process"],
  "reporters Node refuses": ["--test-reporter=spec", "--test-reporter=dot"],
})) {
  test(`the output stays the same: ${name}`, (t) => {
    const w = world(t, { ...suite, "reporter.mjs": reporter });
    for (const files of [["pass.test.mjs", "skipped.test.mjs"], Object.keys(suite)]) {
      // One file at a time: Node prints what a file writes at once, and its results when it is the file's turn.
      const command = [node, "--test", "--test-concurrency=1", ...options, ...files];
      const [bare, wrapped] = [w.bare(command), w.wrapped(command)];
      assert.notEqual(bare.out + bare.err, "");
      assert.equal(untimed(wrapped.out), untimed(bare.out));
      assert.equal(withoutWarning(wrapped.err), untimed(bare.err));
      assert.equal(wrapped.code, bare.code);
    }
  });
}

test("the output stays the same: reporters from NODE_OPTIONS", (t) => {
  const w = world(t, { ...suite, "reporter.mjs": reporter });
  const more = { env: { NODE_OPTIONS: "--test-reporter=./reporter.mjs" } };
  const command = [node, "--test", "pass.test.mjs"];
  assert.equal(w.wrapped(command, more).out, w.bare(command, more).out);
  assert.equal(w.record().counts?.tests, 4);
});

test("the output stays the same: on a terminal", terminal, (t) => {
  const w = world(t, suite);
  const command = [node, "--test", "--test-concurrency=1", ...Object.keys(suite)];
  // A full terminal queue may take the same line end twice.
  const screen = (words: string[]) => w.bare(["python3", pty, ...words]).out.replace(/\r+\n/g, "\n");
  const bare = screen(command);
  assert.ok(bare.includes("\x1b["), "coloured");
  assert.equal(withoutWarning(screen([node, cli, ...command])), untimed(bare));
});

test("the tests' colours stay the same when only stderr is a terminal", terminal, (t) => {
  const says = `import test from "node:test"; import { writeFileSync } from "node:fs";
    test("says", () => writeFileSync("colour", String(process.env.FORCE_COLOR)));`;
  const w = world(t, { "a.test.mjs": says });
  const colour = (...words: string[]) => {
    const { code, out } = w.bare([
      "python3",
      pty,
      "sh",
      "-c",
      '"$@" >shown',
      "sh",
      ...words,
      node,
      "--test",
      "a.test.mjs",
    ]);
    assert.equal(code, 0, out);
    return readFileSync(join(w.cwd, "colour"), "utf8");
  };
  assert.equal(colour(node, cli), colour());
});

/** Our reporter is TypeScript here and JavaScript in the package; Node 22 warns about the first. */
const withoutWarning = (text: string) =>
  untimed(text).replace(
    /\(node:N\) ExperimentalWarning: Type Stripping[^\n]*\n\(Use `node --trace-warnings[^\n]*\n/g,
    "",
  );

test("a store that cannot be written changes no answer", (t) => {
  const w = world(t, suite);
  const results = () =>
    ["pass", "fail"].map((name) => {
      const { code, err } = w.wrapped([node, "--test", `${name}.test.mjs`]);
      assert.match(err, /^still-green: this run is not recorded: /m);
      return code;
    });
  // A file where the store should be stops every user on every system, a read-only folder only some.
  writeFileSync(w.store, "");
  assert.deepEqual(results(), [0, 1]);
  assert.equal(w.wrapped([node, "--test", "none/*.mjs"]).code, 126);
  if (!posix || process.getuid?.() === 0) return;
  w.env.STILL_GREEN_DIR = join(w.temp, "store");
  mkdirSync(w.env.STILL_GREEN_DIR);
  chmodSync(w.env.STILL_GREEN_DIR, 0o500);
  assert.deepEqual(results(), [0, 1]);
});

test("a config that cannot be read is named, and the command runs", (t) => {
  const w = world(t, { ...suite, "still-green.json": `{ "v": 1, "noReus": ["a"] }` });
  const { code, err } = w.wrapped([node, "--test", "fail.test.mjs"]);
  assert.equal(code, 1);
  assert.match(err, /not recorded: still-green\.json: unknown "noReus"/);
});

test("STILL_GREEN=off just runs the command", (t) => {
  const w = world(t, suite);
  for (const name of ["pass", "fail"]) {
    const command = [node, "--test", `${name}.test.mjs`];
    const [bare, off] = [w.bare(command), w.wrapped(command, { env: { STILL_GREEN: "off" } })];
    assert.deepEqual([off.code, untimed(off.out), off.err], [bare.code, untimed(bare.out), bare.err]);
  }
  assert.equal(w.records().length, 0);
});

test("a run inside a run just runs the command", (t) => {
  const w = world(t, {
    ...suite,
    "outer.test.mjs": `import { spawnSync } from "node:child_process";
      import test from "node:test";
      import assert from "node:assert";
      const { NODE_TEST_CONTEXT, ...env } = process.env;
      test("inner", () => {
        const inner = spawnSync(process.execPath, [${JSON.stringify(cli)}, process.execPath, "--test", "fail.test.mjs"], { env });
        assert.equal(inner.status, 1);
      });`,
  });
  assert.equal(w.wrapped([node, "--test", "outer.test.mjs"]).code, 0);
  assert.deepEqual(
    w.record().files.map(([path]) => path),
    ["outer.test.mjs"],
  );
});

test("wrong use of its own options gives 2 and runs nothing", (t) => {
  const w = world(t);
  const command = [node, "-e", `require("node:fs").writeFileSync("ran", "")`];
  for (const words of [["--alow-empty", ...command], ["--allow-empty"], []]) assert.equal(w.wrapped(words).code, 2);
  assert.equal(existsSync(join(w.cwd, "ran")), false);
});

test("nothing stays behind in the temporary folder", (t) => {
  const w = world(t, suite);
  w.wrapped([node, "--test", "pass.test.mjs"]);
  w.wrapped(["no-such-command-here"]);
  assert.deepEqual(
    readdirSync(w.temp).filter((name) => name.startsWith("still-green-")),
    [],
  );
  assert.equal(w.records().length, 1);
});
