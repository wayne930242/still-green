import assert from "node:assert/strict";
import { cpSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { node, repo } from "./repo.ts";
import { posix } from "./world.ts";

const config = `export default { test: { reporters: ['dot'], projects: ['one', 'two'].map(name => ({
  extends: true, test: { name, setupFiles: ['./setup.js'] }
})) } }`;
const good = `import { test, expect } from 'vitest';
  test('first', () => expect(globalThis.answer).toBe(42)); test.skip('later', () => {});`;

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
  const bin = join(modules, ".bin");
  mkdirSync(bin);
  const cli = join(modules, "vitest", "vitest.mjs");
  if (posix) symlinkSync(cli, join(bin, "vitest"));
  else writeFileSync(join(bin, "vitest.cmd"), `@node "${cli}" %*`);
  w.env.PATH = bin + delimiter + w.env.PATH;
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
    await t.test("package runners resolve the project version; other modes stay plain", () => {
      for (const prefix of [["npx"], ["bunx"], ["pnpm", "exec"]]) {
        const result = w.wrapped(["why", ...prefix, "vitest", "run", "good.test.js"]);
        assert.doesNotMatch(result.out, /only its exit code/);
      }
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
