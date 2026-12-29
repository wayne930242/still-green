import assert from "node:assert/strict";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { readReport } from "../src/events.ts";
import { variable, which } from "../src/which.ts";
import { node, repo } from "./repo.ts";
import { posix } from "./world.ts";

const config = `export default { test: { reporters: ['dot'], projects: ['one', 'two'].map(name => ({
  extends: true, test: { name, setupFiles: ['./setup.js'] }
})) } }`;
const good = `import { test, expect } from 'vitest';
  test('first', () => expect(globalThis.answer).toBe(42)); test.skip('later', () => {});`;

/**
 * Ends a worker at once when its Vitest is gone, and after `limit` ms in any case. An orphan otherwise sends to a closed
 * channel for ever and fills the memory. The limit has a thread of its own, since a worker in such a loop runs no timer.
 */
const leash = (limit: number) => `
import { Worker as Leash } from "node:worker_threads";
process.once("disconnect", () => process.kill(process.pid, "SIGKILL"));
new Leash("setTimeout(() => process.kill(process.pid, 'SIGKILL'), ${limit})", { eval: true, execArgv: [] }).unref();
`;

test("the limit of a fixture's worker ends it even in an endless loop", (t) => {
  const { code } = repo(t).bare([node, "--input-type=module", "-e", `${leash(300)} for (;;) {}`]);
  assert.notEqual(code, 0);
});

function fixture(t: TestContext, major: number) {
  const w = repo(t, {
    ".gitignore": "node_modules/\n.vitest/\n",
    "package.json": '{"type":"module"}',
    "vitest.config.js": config,
    "setup.js": "globalThis.answer = 42",
    "good.test.js": good,
    "bad.test.js": `import { test } from 'vitest'; test('bad', () => { throw Error('bad') })`,
    "skip.test.js": `import { test } from 'vitest'; test.skip('later', () => {})`,
    "snap.test.js": `import { test, expect } from 'vitest'; test('snap', () => expect(1).toMatchSnapshot())`,
  });
  const modules = join(w.cwd, "node_modules");
  const source = join(import.meta.dirname, "..", "node_modules");
  cpSync(source, modules, {
    recursive: true,
    filter: (path) =>
      ![".bin", "@biomejs", "@typescript", "typescript", `vitest${7 - major}`].some(
        (name) => path === join(source, name),
      ),
  });
  renameSync(join(modules, `vitest${major}`), join(modules, "vitest"));
  for (const worker of major === 3 ? ["worker.js"] : ["workers/forks.js", "workers/threads.js"])
    appendFileSync(join(modules, "vitest", "dist", worker), leash(20_000));
  const bin = join(modules, ".bin");
  mkdirSync(bin);
  const cli = join(modules, "vitest", "vitest.mjs");
  if (posix) symlinkSync(cli, join(bin, "vitest"));
  else writeFileSync(join(bin, "vitest.cmd"), `@node "${cli}" %*`);
  w.env.PATH = bin + delimiter + variable(w.env, "PATH");
  if (!posix) delete w.env.Path;
  w.env.NO_COLOR = "1";
  // std-env recognizes GitHub Actions even without CI; new snapshots need a local run.
  delete w.env.CI;
  delete w.env.GITHUB_ACTIONS;
  const run = (...args: string[]) => w.wrapped(["--", "vitest", "run", ...args]);
  const last = () => {
    const row = w
      .records()
      .sort((a, b) => a.at.localeCompare(b.at))
      .at(-1);
    assert.ok(row);
    return row;
  };
  return { ...w, run, last, cli };
}

for (const major of [3, 4])
  test(`Vitest ${major}`, async (t) => {
    const w = fixture(t, major);
    const args = ["--project", "one", "good.test.js", "-t", "first", "--shard=1/1"];
    const lookup = (...words: string[]) => w.wrapped(["--reuse-only", "vitest", "run", ...words]).code;
    await t.test("dot, setup and the same file in two projects", () => {
      const result = w.run("good.test.js");
      assert.equal(result.code, 0, result.err);
      assert.match(stripVTControlCharacters(result.out), /[·•]/);
      const row = w.last();
      assert.deepEqual(row.counts, { files: 2, tests: 4, skipped: 2, failed: 0 });
      assert.deepEqual(row.files.map((file) => file.at(5)).sort(), ["one", "two"]);
      for (const [file, state, ms] of row.files) {
        assert.equal(file, "good.test.js");
        assert.equal(state, "pass");
        assert.ok(ms > 0);
      }
      assert.equal(row.reusable, true, row.why ?? "");
    });
    await t.test("reuse respects selection and setup, not cache writes", () => {
      const result = w.run(...args);
      assert.equal(result.code, 0, result.err);
      assert.equal(w.last().what.shard, "1/1");
      assert.equal(w.last().files.length, 1);
      w.write("node_modules/.vite/vitest/results.json", "{}");
      w.write("node_modules/.vitest/results.json", "{}");
      w.write(".vitest/results.json", "{}");
      assert.equal(lookup(...args), 0, w.last().why ?? "");
      for (const [index, replacement] of [
        [1, "two"],
        [2, "bad.test.js"],
        [4, "later"],
        [5, "--shard=1/2"],
      ] as const) {
        const changed = args.with(index, replacement);
        assert.equal(lookup(...changed), 75);
      }
      w.write("setup.js", "globalThis.answer = 0");
      assert.equal(lookup(...args), 75);
      w.write("setup.js", "globalThis.answer = 42");
    });
    await t.test("other modes stay plain", () => {
      for (const words of [
        ["watch"],
        ["list"],
        ["bench"],
        ["run", "--ui"],
        ["run", "--browser"],
        ["run", "--standalone"],
      ]) {
        assert.match(w.wrapped(["why", "vitest", ...words]).out, /only its exit code/);
      }
      for (const flag of ["--changed", "--coverage", "--outputFile=out.json", "--inspect", "--newFlag=secret"]) {
        const result = w.wrapped(["why", "vitest", "run", flag]);
        assert.match(result.out, /not reusable/);
        assert.doesNotMatch(result.out, /secret/);
      }
    });
    await t.test("CLI JSON overrides dot; never reused", () => {
      const result = w.run("good.test.js", "--reporter=json");
      assert.equal(result.code, 0, result.err);
      assert.equal(JSON.parse(result.out).numPassedTests, 2);
      assert.equal(w.last().files.length, 2);
      assert.equal(w.last().reusable, false);
    });
    await t.test("skipped, unmatched name and allowed empty file set", () => {
      assert.equal(w.run("skip.test.js").code, 0);
      assert.equal(w.last().verdict, "empty");
      assert.equal(w.run("good.test.js", "-t", "nothing").code, 126);
      assert.equal(w.run("missing.test.js", "--passWithNoTests").code, 0);
      assert.equal(w.last().verdict, "empty");
      assert.equal(w.last().reusable, false);
    });
    await t.test("a matching name that was skipped is not a typo", () => {
      assert.equal(w.run("skip.test.js", "-t", "later").code, 0);
      assert.equal(w.last().verdict, "empty");
    });
    await t.test("an invalid option fails as in the CLI instead of silently running", () => {
      const invalid = ["good.test.js", "--unknownOption=secret"];
      const bare = w.bare([node, w.cli, "run", ...invalid]);
      assert.notEqual(bare.code, 0);
      assert.equal(w.run(...invalid).code, bare.code);
      assert.doesNotMatch(JSON.stringify(w.last()), /secret/);
    });
    await t.test("new and updated snapshots do not prove a pass", () => {
      const result = w.run("snap.test.js", "--project=one");
      assert.equal(result.code, 0, result.err);
      assert.equal(w.last().reusable, false);
      assert.match(w.last().why ?? "", /snapshot/i);
      assert.equal(w.run("snap.test.js", "--project=one", "-u").code, 0);
      assert.equal(w.last().reusable, false);
    });
    await t.test("an external alias and an ignored unhandled error each rule out reuse", () => {
      w.write(
        "vitest.config.js",
        `export default { resolve: { alias: { outside: ${JSON.stringify(w.temp)} } }, test: { setupFiles: ['./setup.js'] } }`,
      );
      assert.equal(w.run("good.test.js").code, 0);
      assert.equal(w.last().reusable, false);
      assert.match(w.last().why ?? "", /outside|checkout/);
      w.write("vitest.config.js", `export default { test: { dangerouslyIgnoreUnhandledErrors: true } }`);
      w.write(
        "error.test.js",
        `import { test } from 'vitest'; test('error', async () => { Promise.reject(Error('oops')); await new Promise(r=>setTimeout(r,20)) })`,
      );
      assert.equal(w.run("error.test.js").code, 0);
      assert.equal(w.last().reusable, false);
      assert.match(w.last().why ?? "", /unhandled/i);
    });
    await t.test("a failed file vetoes a different selection", () => {
      w.write("vitest.config.js", config);
      assert.equal(w.run(...args).code, 0);
      assert.equal(lookup(...args), 0);
      assert.equal(w.run("bad.test.js", "--project=one").code, 1);
      assert.equal(w.last().files[0]?.[1], "fail");
      assert.equal(lookup(...args), 75);
    });
    await t.test("startup error keeps the CLI exit", () => {
      w.write("vitest.config.js", `throw Error('broken config')`);
      const bare = w.bare([node, w.cli, "run", "good.test.js"]);
      const result = w.run("good.test.js");
      assert.notEqual(bare.code, 0);
      assert.equal(result.code, bare.code);
      assert.match(result.err, /broken config/);
      assert.equal(w.last().what.runner, "vitest");
      assert.equal(w.last().counts?.files, 0);
    });
  });

test("a stopped Vitest report keeps failures with their project, including unfinished files", (t) => {
  const w = repo(t);
  const path = join(w.temp, "events");
  const file = "bad.test.js";
  const events = [
    { t: "module", file, project: "one", ok: false, tests: 1, skipped: 0, ms: 5 },
    ...["one", "two"].map((project) => ({ t: "failed", file, project, name: "bad" })),
  ];
  writeFileSync(path, events.map((event) => JSON.stringify(event)).join("\n"));
  const report = readReport(path);
  assert.deepEqual(
    report.files.map((row) => row.project),
    ["one", "two"],
  );
  assert.deepEqual(
    report.failed.map((row) => row.project),
    ["one", "two"],
  );
});

/** Whether a process ends by itself within some seconds. It never stays. */
async function gone(pid: number) {
  for (let i = 0; i < 60; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await wait(50);
  }
  process.kill(pid, "SIGKILL");
  return false;
}

for (const major of [3, 4])
  test(`Vitest ${major} regressions`, async (t) => {
    const w = fixture(t, major);
    const plain = `import { test } from 'vitest'; test('ok', () => {})`;
    w.write("a.test.js", plain);
    w.write("b.test.js", plain);
    const configure = (test = "", vite = "") =>
      w.write("vitest.config.js", `export default { ${vite} test: { ${test} } }`);
    const lookup = (...args: string[]) => w.wrapped(["--reuse-only", "vitest", "run", ...args]).code;
    const pass = (...args: string[]) => {
      const result = w.run(...args);
      assert.equal(result.code, 0, result.out + result.err);
      return w.last();
    };
    await t.test("shards have separate keys but add up to one gate", () => {
      configure();
      const first = pass("a.test.js", "b.test.js", "--shard=1/2");
      const second = pass("a.test.js", "b.test.js", "--shard", "2/2");
      assert.notEqual(first.key, second.key);
      assert.equal(lookup("a.test.js", "b.test.js"), 75);
      const { gate } = JSON.parse(w.wrapped(["report", "--json"]).out);
      assert.equal(gate.runs, 2);
      assert.equal(gate.totalMs, first.ms + second.ms);
    });
    for (const pool of ["forks", "threads"]) {
      await t.test(`network in ${pool} reaches the record`, () => {
        configure(`projects: [{ test: { name: 'p', pool: '${pool}' } }]`);
        w.write(
          "net.test.js",
          `import { test } from 'vitest'; import { connect } from 'node:net';
          test('connect', () => { connect(9, '192.0.2.1').on('error', () => {}).destroy() })`,
        );
        const row = pass("net.test.js");
        assert.match(row.why ?? "", /net.test.js reached another machine/);
        assert.equal(lookup("net.test.js"), 75);
      });
    }
    await t.test("a worker without its events channel cannot prove a pass", () => {
      configure("env: { STILL_GREEN_EVENTS: '' }");
      assert.equal(pass("a.test.js").reusable, false);
    });
    await t.test("a CLI output file still has per-file results", () => {
      configure();
      const row = pass("a.test.js", "--reporter=json", `--outputFile=${join(w.temp, "results.json")}`);
      assert.equal(row.reusable, false);
      assert.equal(row.counts?.tests, 1);
    });
    const outside = (name: string) => JSON.stringify(join(w.temp, name));
    for (const [name, value, source] of [
      ["envDir", outside(""), ""],
      [
        "runner",
        outside("runner.mjs"),
        `export { VitestTestRunner as default } from '../app/node_modules/vitest/dist/runners.js'`,
      ],
      [
        "environment",
        posix ? outside("environment.mjs") : "'../temp/environment.mjs'",
        `export default { name:'x', transformMode:'ssr', viteEnvironment:'ssr', setup(){ return { teardown(){} } } }`,
      ],
      [
        "snapshotSerializers",
        `[${outside("snapshotSerializers.mjs")}]`,
        `export default { test: () => false, serialize: () => '' }`,
      ],
      ["diff", outside("diff.mjs"), `export default {}`],
    ] as const) {
      await t.test(`outside ${name} requires a run`, () => {
        if (source) writeFileSync(join(w.temp, `${name}.mjs`), source);
        if (name === "envDir") configure("", `envDir: ${value},`);
        else configure(`${name}: ${value}`);
        const row = pass("a.test.js");
        assert.equal(row.reusable, false);
        // Windows may name the temporary folder in its short form (RUNNER~1).
        const real = realpathSync.native(w.temp);
        assert.ok(
          [w.temp, real].some((path) => row.why?.includes(path)),
          row.why ?? "",
        );
      });
    }
    await t.test("a custom pool cannot prove worker coverage", () => {
      configure(
        `pool: ${major === 3 ? outside("pool.mjs") : "{ name: 'custom', createPoolWorker() {} }"}, projects: [{ test: { name: 'p', pool: 'forks' } }]`,
      );
      assert.match(pass("a.test.js").why ?? "", /pool/i);
    });
    if (major === 3)
      await t.test("a workspace file can import untracked configuration", () => {
        configure();
        w.write("vitest.workspace.js", `import '../temp/ws.mjs'; export default [{ test: { name:'p' } }]`);
        writeFileSync(join(w.temp, "ws.mjs"), "export default {}");
        try {
          assert.match(pass("a.test.js").why ?? "", /workspace/);
        } finally {
          rmSync(join(w.cwd, "vitest.workspace.js"));
        }
      });
    for (const [name, sequence] of [
      ["shuffle", "shuffle: { tests: true }"],
      ["sequencer", "sequencer: class Custom extends BaseSequencer {}"],
    ]) {
      await t.test(`project ${name} requires a run`, () => {
        w.write(
          "vitest.config.js",
          `import { BaseSequencer } from 'vitest/node';
          export default { test: { projects: [{ test: { name: 'p', sequence: { ${sequence} } } }] } }`,
        );
        assert.match(pass("a.test.js").why ?? "", /shuffl|sequenc/i);
      });
    }
    for (const [name, suite] of [
      ["describe.shuffle", `describe.shuffle('s', cases)`],
      ["the shuffle option", `describe('s', { shuffle: true }, cases)`],
      ["a nested shuffle", `describe('outer', () => { describe.shuffle('s', cases) })`],
    ]) {
      await t.test(`${name} in a file requires a run`, () => {
        configure();
        w.write(
          "shuffle.test.js",
          `import { test, describe } from 'vitest'; const cases = () => { test('a', () => {}); test('b', () => {}) }; ${suite}`,
        );
        assert.match(pass("shuffle.test.js").why ?? "", /shuffl/i);
        assert.equal(lookup("shuffle.test.js"), 75);
      });
    }
    const closed = ["--permission", "--allow-fs-read=*", "--allow-worker", "--allow-addons"];
    const words = JSON.stringify(closed);
    const workers = major === 3 ? `poolOptions: { forks: { execArgv: ${words} } }` : `execArgv: ${words}`;
    for (const [name, test, first = ""] of [
      ["the worker arguments", workers],
      ["a project's worker arguments", `projects: [{ test: { name: 'p', ${workers} } }]`],
      ["the workers' NODE_OPTIONS", `env: { NODE_OPTIONS: '${closed.join(" ")}' }`],
      ["NODE_OPTIONS set by the config", "", `process.env.NODE_OPTIONS = '${closed.join(" ")}';`],
    ] as const) {
      await t.test(`--permission in ${name} requires a run`, () => {
        w.write("vitest.config.js", `${first} export default { test: { ${test} } }`);
        assert.match(pass("a.test.js").why ?? "", /--permission/);
        assert.equal(lookup("a.test.js"), 75);
      });
    }
    const file = "--experimental-config-file";
    await t.test(
      "a Node config file for the workers requires a run",
      { skip: Number(process.versions.node.split(".")[0]) < 24 },
      () => {
        const list = JSON.stringify([`${file}=node.config.json`]);
        w.write("node.config.json", "{}");
        const option = major === 3 ? `poolOptions: { forks: { execArgv: ${list} } }` : `execArgv: ${list}`;
        w.write("vitest.config.js", `export default { test: { ${option} } }`);
        assert.match(pass("a.test.js").why ?? "", /--permission/);
        assert.equal(lookup("a.test.js"), 75);
      },
    );
    await t.test("a failed hook is named once, by its own suite", () => {
      configure();
      w.write(
        "hook.test.js",
        `import { test, describe, beforeAll } from 'vitest'; describe('outer', () => {
          describe('s', () => { beforeAll(() => { throw Error('bad') }); test('t', () => {}) }) })`,
      );
      assert.equal(w.run("hook.test.js").code, 1);
      assert.deepEqual(w.last().failed, [["hook.test.js", "outer > s"]]);
    });
    const never = "() => new Promise(() => {})";
    for (const [name, body, failed] of [
      ["the first failed case", "test('first', bad); more()", "first"],
      ["a failed beforeAll", `describe('s', () => { beforeAll(bad); test('t', () => {}) }); more()`, "s"],
      ["a failed afterAll", `describe('s', () => { afterAll(bad); test('t', () => {}) }); more()`, "s"],
      [
        "a failed beforeAll, in the afterAll of its suite",
        `describe('s', () => { beforeAll(bad); afterAll(${never}); test('t', () => {}) })`,
        "s",
      ],
      [
        "a failed beforeAll of the file, in its afterAll",
        `beforeAll(bad); afterAll(${never}); test('t', () => {})`,
        "",
      ],
    ] as const) {
      await t.test(`stopped after ${name}, before its module ended`, { skip: !posix }, async () => {
        w.write(
          "vitest.config.js",
          `const stop = (state) => { if (state === 'failed') setImmediate(() => process.kill(process.ppid, 'SIGTERM')) };
          export default { test: { name: 'one', hookTimeout: 3000, reporters: process.argv.includes('stop.test.js') ? [{
            onTestCaseResult: (test) => stop(test.result().state),
            onTestSuiteResult: (suite) => stop(suite.state()),
            onHookStart: ({ name, entity }) => { if (name === 'afterAll') stop(entity.state()) },
          }] : ['dot'] } }`,
        );
        w.write(
          "stop.test.js",
          `import { writeFileSync } from 'node:fs'; import { test, describe, beforeAll, afterAll } from 'vitest';
          writeFileSync(process.env.COUNT + '/worker', String(process.pid));
          const bad = () => { throw Error('bad') };
          // Vitest may hold a result back until the next one, so a test that only waits would hide it.
          const more = () => { for (let i = 0; i < 200; i++) test('later ' + i, () => new Promise((r) => setTimeout(r, 60))) };
          ${body}`,
        );
        pass("a.test.js");
        assert.equal(lookup("a.test.js"), 0);
        const stopped = w.run("stop.test.js");
        assert.ok(await gone(Number(readFileSync(join(w.temp, "worker"), "utf8"))), "the worker outlived its Vitest");
        assert.equal(w.last().verdict, "stopped", stopped.err);
        assert.deepEqual(w.last().failed, [["stop.test.js", failed]]);
        assert.equal(w.last().files[0]?.[5], "one");
        assert.equal(lookup("a.test.js"), 75);
      });
    }
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      await t.test(
        `after ${signal} to still-green an older pass of the command waits for a new one`,
        {
          skip: !posix,
        },
        async () => {
          const [order, worker] = [join(w.temp, "order"), join(w.temp, "worker")];
          // The order lies outside the checkout, so the inputs stay the same. After SIGKILL nobody else ends this Vitest.
          w.write(
            "vitest.config.js",
            `import { existsSync, readFileSync } from 'node:fs'; const order = process.env.COUNT + '/order';
          export default { test: { reporters: existsSync(order) ? [{ onTestModuleStart() {
            const signal = readFileSync(order, 'utf8'); process.kill(process.ppid, signal);
            if (signal === 'SIGKILL') process.kill(process.pid, signal);
          } }] : ['dot'] } }`,
          );
          w.write(
            "ordered.test.js",
            `import { existsSync, writeFileSync } from 'node:fs'; import { test } from 'vitest';
          writeFileSync(process.env.COUNT + '/worker', String(process.pid));
          test('${signal}', () => new Promise((r) => setTimeout(r, existsSync(process.env.COUNT + '/order') ? 3000 : 0)));`,
          );
          pass("ordered.test.js");
          assert.equal(lookup("ordered.test.js"), 0);
          writeFileSync(order, signal);
          const stopped = w.wrapped(["--fresh", "again", "vitest", "run", "ordered.test.js"]);
          rmSync(order);
          assert.ok(await gone(Number(readFileSync(worker, "utf8"))), "the worker outlived its Vitest");
          // Vitest answers SIGTERM with an exit code of its own.
          assert.notEqual(stopped.code, 0, stopped.err);
          assert.equal(lookup("ordered.test.js"), 75);
          assert.match(w.wrapped(["why", "vitest", "run", "ordered.test.js"]).out, /not reusable: it .*stopped/);
          assert.equal(w.last().verdict, "stopped");
          pass("ordered.test.js");
          assert.equal(lookup("ordered.test.js"), 0);
        },
      );
    }
    for (const prefix of [["npx"], ["bunx"], ["pnpm", "exec"]]) {
      const runner = prefix[0] ?? "";
      await t.test(`real ${runner} keeps the package runner environment`, { skip: !which(runner, w) }, () => {
        configure();
        const bin = join(w.cwd, "node_modules", ".bin");
        const env = {
          PATH: w.env.PATH?.split(delimiter)
            .filter((p) => p !== bin)
            .join(delimiter),
          npm_config_offline: "true",
        };
        writeFileSync(join(bin, posix ? "sg-tool" : "sg-tool.cmd"), posix ? "#!/bin/sh\necho hi\n" : "@echo hi\r\n", {
          mode: 0o755,
        });
        w.write(
          "runner.test.js",
          `import { test, expect } from 'vitest'; import { execSync } from 'node:child_process';
          import { readFileSync, writeFileSync } from 'node:fs';
          test('package environment', () => {
            expect(execSync('sg-tool', { encoding:'utf8' }).trim()).toBe('hi');
            const path = process.env.COUNT + '/runner.json';
            const actual = JSON.stringify(['PATH', 'npm_command', 'npm_execpath', 'npm_lifecycle_event', 'npm_package_json', 'INIT_CWD'].map(k => process.env[k]));
            if (process.env.STILL_GREEN_RUN) expect(actual).toBe(readFileSync(path, 'utf8'));
            else writeFileSync(path, actual);
          })`,
        );
        const args = [...prefix, "vitest", "run", "runner.test.js"];
        const bare = w.wrapped(args, { env: { ...env, STILL_GREEN: "off" } });
        assert.equal(bare.code, 0, bare.out + bare.err);
        const result = w.wrapped(args, { env });
        assert.equal(result.code, 0, result.out + result.err);
        assert.equal(w.last().counts?.tests, 1);
      });
    }
    await t.test("npm's node-options in place of ours are named", { skip: !which("npx", w) }, () => {
      configure();
      w.write(".npmrc", "node-options=--no-warnings\noffline=true\n");
      const result = w.wrapped(["npx", "vitest", "run", "a.test.js"]);
      rmSync(join(w.cwd, ".npmrc"));
      assert.equal(result.code, 0, result.out + result.err);
      assert.equal(w.last().verdict, "partial");
      assert.match(result.err, /node-options/);
    });
    for (const flag of ["--no-isolate=true", ...(major === 4 ? ["--minWorkers=1", "--min-workers=1"] : [])]) {
      await t.test(`CLI rejection of ${flag}`, () => {
        configure();
        const bare = w.bare([node, w.cli, "run", "a.test.js", flag]);
        assert.notEqual(bare.code, 0);
        assert.equal(w.run("a.test.js", flag).code, bare.code);
        assert.equal(w.last().reusable, false);
      });
    }
    await t.test("word order distinguishes a filter from a value of silent", () => {
      configure("name: 'order'");
      pass("a.test.js", "--silent");
      assert.equal(lookup("a.test.js", "--silent"), 0);
      assert.equal(lookup("--silent", "a.test.js"), 75);
    });
    await t.test("a module that fails to load has a failed row", () => {
      configure("name: 'broken'");
      w.write("load.test.js", `import './missing.js'`);
      assert.equal(w.run("a.test.js", "load.test.js").code, 1);
      const row = w.last();
      assert.deepEqual(
        row.files.map(([file, status, , , , project]) => [file, status, project]),
        [
          ["a.test.js", "pass", "broken"],
          ["load.test.js", "fail", "broken"],
        ],
      );
      assert.deepEqual(row.failed, [["load.test.js", ""]]);
    });
    await t.test("a flaky retry does not prove a pass", () => {
      configure();
      w.write(
        "retry.test.js",
        `import { test } from 'vitest'; let n = 0; test('retry', { retry: 1 }, () => { if (!n++) throw Error('first') })`,
      );
      const row = pass("retry.test.js");
      assert.match(row.why ?? "", /retr|flaky/i);
      assert.equal(lookup("retry.test.js"), 75);
    });
    await t.test("teardown failure keeps Vitest's exit but cannot be reused", () => {
      configure("globalSetup: ['./teardown.js']");
      w.write("teardown.js", `export function teardown() { throw Error('broken teardown') }`);
      const bare = w.bare([node, w.cli, "run", "a.test.js"]);
      const result = w.run("a.test.js");
      assert.equal(result.code, bare.code);
      assert.match(result.err, /broken teardown/);
      assert.equal(w.last().reusable, false);
    });
    await t.test("an empty selection does not invalidate a different pass", () => {
      configure("name: 'empty'");
      pass("a.test.js");
      assert.equal(lookup("a.test.js"), 0);
      assert.equal(w.run("missing.test.js").code, 1);
      assert.equal(w.last().reusable, false);
      assert.equal(lookup("a.test.js"), 0);
    });
    await t.test("the refusal names the external alias", () => {
      configure("", `resolve: { alias: { outside: ${outside("other")} } },`);
      const row = pass("a.test.js");
      assert.ok(row.why?.includes(join(w.temp, "other")), row.why ?? "");
    });
    await t.test("direct pnpm shim beside an unresolved package link", { skip: !posix }, () => {
      configure();
      const modules = join(w.cwd, "node_modules");
      const entry = join(modules, "vitest");
      const store = join(modules, ".pnpm", "vitest", "node_modules", "vitest");
      mkdirSync(join(store, ".."), { recursive: true });
      renameSync(entry, store);
      symlinkSync(store, entry, "dir");
      const shim = join(modules, ".bin", "vitest");
      rmSync(shim);
      writeFileSync(shim, `#!/bin/sh\nexec node "${w.cli}" "$@"\n`, { mode: 0o755 });
      assert.equal(pass("a.test.js").counts?.tests, 1);
    });
  });
