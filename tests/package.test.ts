import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { posix, suite, world } from "./world.ts";

test("the packed package installs a working command", (t) => {
  const w = world(t, { ...suite, "package.json": `{ "name": "app", "private": true }` });
  const npm = (...args: string[]) => {
    const run = w.bare(posix ? ["npm", ...args] : ["cmd.exe", "/d", "/s", "/c", "npm", ...args]);
    assert.equal(run.code, 0, run.err);
    return run;
  };
  npm("pack", join(import.meta.dirname, ".."), "--pack-destination", w.temp);
  const [packed = ""] = readdirSync(w.temp).filter((name) => name.endsWith(".tgz"));
  npm("install", "--no-audit", "--no-fund", "--offline", join(w.temp, packed));

  assert.match(npm("exec", "--", "still-green", "--version").out, /^\d+\.\d+\.\d+/);
  const run = w.bare(
    posix
      ? [join(w.cwd, "node_modules", ".bin", "still-green"), "node", "--test", "pass.test.mjs"]
      : ["cmd.exe", "/d", "/s", "/c", "npx", "still-green", "node", "--test", "pass.test.mjs"],
  );
  assert.deepEqual([run.code, run.err], [0, ""]);
  assert.deepEqual(w.record().counts, { files: 1, tests: 4, failed: 0, skipped: 0 });
});
