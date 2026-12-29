import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import type { RunRecord } from "../src/record.ts";

export const cli = join(import.meta.dirname, "..", "src", "cli.ts");
export const posix = process.platform !== "win32";
/** Runs a command on a terminal of its own. */
export const pty = join(import.meta.dirname, "fixtures", "terminal.py");
const python = posix && spawnSync("python3", ["--version"]).status === 0;
export const terminal = { skip: python ? false : "needs python3 and a POSIX terminal" };

export interface Result {
  code: number | null;
  signal: string | null;
  out: string;
  err: string;
}

interface How {
  env?: NodeJS.ProcessEnv;
  input?: string;
  cwd?: string;
}

/** Test files, each with one way to end. */
export const suite = {
  "pass.test.mjs": `import test, { describe, it } from "node:test";
    test("one", () => console.log("printed by one"));
    describe("group", () => { it("two", () => {}); it("three", (t) => t.test("inner", () => {})); });`,
  "fail.test.mjs": `import test from "node:test";
    test("good", () => {});
    test("bad", () => { throw new Error("no good"); });`,
  "crash.test.mjs": `import "node:test"; throw new Error("broken on load");`,
  "plain.test.mjs": `import assert from "node:assert"; assert.equal(1, 1);`,
  "skipped.test.mjs": `import test from "node:test"; test.skip("later", () => {}); test.todo("some day");`,
};

/** A project and a store of their own, and an environment without the test run we are in. */
export function world(t: TestContext, files: Record<string, string> = {}) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "still-green-test-")));
  t.after(() => rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
  const [cwd, store, temp] = [join(top, "app"), join(top, "store"), join(top, "temp")];
  for (const folder of [cwd, temp]) mkdirSync(folder);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(STILL_GREEN.*|NODE_TEST_CONTEXT|NODE_OPTIONS|FORCE_COLOR|NO_COLOR)$/.test(name)) delete env[name];
  }
  Object.assign(env, { STILL_GREEN_DIR: store, TMPDIR: temp, TMP: temp, TEMP: temp });

  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  };
  for (const [name, text] of Object.entries(files)) write(name, text);

  const bare = (argv: string[], more: How = {}): Result => {
    const [program = "", ...args] = argv;
    const { status, signal, stdout, stderr, error } = spawnSync(program, args, {
      cwd: more.cwd ?? cwd,
      env: { ...env, ...more.env },
      input: more.input ?? "",
      encoding: "utf8",
      // Far more than any command here needs: one that hangs ends, and its test fails.
      timeout: 120_000,
    });
    if (error) throw error;
    return { code: status, signal, out: stdout, err: stderr };
  };
  return {
    cwd,
    store,
    temp,
    env,
    write,
    /** Runs a command as it is. */
    bare,
    /** Runs still-green with these words. */
    wrapped: (words: string[], more: How = {}) => bare([process.execPath, cli, ...words], more),
    records: () => recordFiles(store).map((file) => JSON.parse(readFileSync(file, "utf8")) as RunRecord),
    /** The only record there is. */
    record(): RunRecord {
      const all = this.records();
      if (all.length !== 1 || !all[0]) throw new Error(`expected one record, found ${all.length}`);
      return all[0];
    },
  };
}

function recordFiles(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(folder, name));
}

/** Durations and process numbers differ from run to run; nothing else may. */
export const untimed = (text: string) => text.replace(/(duration_ms[: ]+|\(|\(node:)\d+(\.\d+)?/g, "$1N");
