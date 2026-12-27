import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import type { RunRecord } from "../src/record.ts";
import { projectFolder, prune, readRecords, writeRecord } from "../src/store.ts";
import { cli, posix, world } from "./world.ts";

const what = "ab".repeat(32);
const hour = 60 * 60 * 1000;

const record = (id: string, more: Partial<RunRecord> = {}) =>
  ({ v: 1, id, what: { hash: what }, key: null, files: [], ...more }) as unknown as RunRecord;

test("twenty runs that end at once leave twenty records", async (t) => {
  const w = world(t);
  const runs = Array.from({ length: 20 }, () => {
    const child = spawn(process.execPath, [cli, process.execPath, "-e", ""], {
      cwd: w.cwd,
      env: w.env,
      stdio: "ignore",
    });
    return new Promise((resolve) => child.once("exit", resolve));
  });
  assert.deepEqual(new Set(await Promise.all(runs)), new Set([0]));
  const hash = w.records()[0]?.what.hash ?? "";
  const records = readRecords(projectFolder(w.env, "app"), hash);
  assert.equal(new Set(records.map(({ id }) => id)).size, 20);
  assert.ok(records.every(({ verdict, ms }) => verdict === "green" && ms > 0));
});

test("what cannot be read as a record counts as absent", (t) => {
  const { store } = world(t);
  const file = writeRecord(store, record("20261227T150102-aaaaaaaa"));
  writeRecord(store, record("20261227T140000-bbbbbbbb", { key: "0123456789abcdef" }));
  const whole = readFileSync(file, "utf8");
  const others = { half: whole.slice(0, 40), empty: "", null: "null", later: whole.replace('"v":1', '"v":2') };
  for (const [name, text] of Object.entries(others)) writeFileSync(join(dirname(file), `${name}.json`), text);
  writeFileSync(join(dirname(file), "draft.json.1.tmp"), whole);
  assert.deepEqual(
    readRecords(store, what).map(({ id }) => id),
    ["20261227T140000-bbbbbbbb", "20261227T150102-aaaaaaaa"],
  );
  assert.deepEqual(readRecords(store, "cd".repeat(32)), []);
  assert.ok(readdirSync(dirname(file)).includes("20261227T140000-0123456789ab-bbbbbbbb.json"));
});

test("only the user can read the records", { skip: !posix }, (t) => {
  const w = world(t);
  const file = writeRecord(w.store, record("20261227T150102-aaaaaaaa"));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  for (let folder = dirname(file); folder !== dirname(w.store); folder = dirname(folder)) {
    assert.equal(statSync(folder).mode & 0o777, 0o700);
  }
});

test("records live outside the checkout, each project in one folder", () => {
  const home = { XDG_STATE_HOME: join("/", "state") };
  const at = (project: string) => projectFolder(home, project, "/work");
  assert.equal(at("app"), join("/", "state", "still-green", "app"));
  assert.equal(at("@scope/app"), join("/", "state", "still-green", "scope-app"));
  assert.equal(at("../../etc"), join("/", "state", "still-green", "-..-etc"));
  assert.equal(at(".."), join("/", "state", "still-green", "project"));
  assert.equal(projectFolder({ STILL_GREEN_DIR: "ci" }, "app", "/work"), join("/", "work", "ci", "app"));
  assert.match(projectFolder({}, "app"), /[\\/]\.local[\\/]state[\\/]still-green[\\/]app$/);
});

test("once a day, old records go, and the oldest beyond the size", (t) => {
  const { store } = world(t);
  const now = Date.now();
  const put = (name: string, days: number) => {
    const file = writeRecord(store, record(`20261227T150102-${name}`));
    utimesSync(file, new Date(now), new Date(now - days * 24 * hour));
    return statSync(file).size;
  };
  const names = () => readRecords(store, what).map(({ id }) => id.split("-")[1]);
  for (const [name, days] of Object.entries({ aaaaaaaa: 31, bbbbbbbb: 20, cccccccc: 10 })) put(name, days);
  const size = put("dddddddd", 0);
  prune(store, now);
  assert.deepEqual(names(), ["bbbbbbbb", "cccccccc", "dddddddd"]);
  prune(store, now + 23 * hour, { days: 30, bytes: 2 * size });
  assert.equal(names().length, 3);
  prune(store, now + 25 * hour, { days: 30, bytes: 2 * size });
  assert.deepEqual(names(), ["cccccccc", "dddddddd"]);
});
