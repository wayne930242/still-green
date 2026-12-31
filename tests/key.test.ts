import assert from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { findProject } from "../src/config.ts";
import { inputsOf } from "../src/key.ts";
import { node, repo } from "./repo.ts";
import { posix } from "./world.ts";

type Repo = ReturnType<typeof repo>;

const look = (w: Repo, more: { cwd?: string; env?: NodeJS.ProcessEnv; program?: string } = {}) => {
  const cwd = more.cwd ?? w.cwd;
  const command = { argv: [more.program ?? node, "--test"], cwd, env: { ...w.env, ...more.env } };
  return inputsOf(command, findProject(cwd));
};

/** The inputs of a checkout in which nothing speaks against a reuse. */
const clean = (w: Repo, more = {}) => {
  const inputs = look(w, more);
  assert.deepEqual(inputs.faults, []);
  return inputs;
};

const changes = (w: Repo, what: string, change: () => void) => {
  const before = look(w).hash;
  change();
  assert.notEqual(look(w).hash, before, what);
};

for (const format of ["sha1", "sha256"]) {
  test(`dirty files give the tree git writes for them once they are committed (${format})`, (t) => {
    const files = { "a.txt": "a\n", "b/c.txt": "c\n", "b.txt": "b\n", "gone.txt": "1", "d/e/f.txt": "f", turned: "x" };
    const w = repo(t, files, { format });
    assert.equal(clean(w).parts.tree, w.git("rev-parse", "HEAD^{tree}"));

    w.write("a.txt", "changed\n");
    w.git("add", "a.txt");
    w.write("a.txt", "changed again\n");
    rmSync(join(w.cwd, "gone.txt"));
    rmSync(join(w.cwd, "turned"));
    w.write("turned/into/folder.txt", "new\n");
    w.write("b/ü n.txt", "untracked\n");
    w.write("later.txt", "only announced\n");
    w.git("add", "-N", "later.txt");
    if (posix) {
      chmodSync(join(w.cwd, "b.txt"), 0o755);
      symlinkSync("../a.txt", join(w.cwd, "b", "link"));
    }
    const dirty = clean(w);
    w.git("add", "-A");
    const staged = clean(w);
    w.commit();
    assert.equal(dirty.parts.tree, w.git("rev-parse", "HEAD^{tree}"));
    assert.equal(staged.hash, clean(w).hash);
    // Only what git lists differed.
    assert.deepEqual({ ...dirty.parts, untracked: "" }, { ...staged.parts, untracked: "" });
  });
}

test("the commit counts unless the project says that its tests read files only", (t) => {
  const w = repo(t, { "a.txt": "a" }, { config: { git: "commit" } });
  changes(w, "commit", () => w.commit());
  const other = repo(t, { "a.txt": "a" });
  const before = clean(other).hash;
  other.commit();
  assert.equal(clean(other).hash, before);
});

test("an edit of the same size in the second of the commit is seen", async (t) => {
  const w = repo(t);
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const seen: boolean[] = [];
  for (let i = 0; i < 3; i++) {
    // Some gits compare whole seconds only, so all of this has to happen within one, and the look in another.
    await wait(1010 - (Date.now() % 1000));
    w.write("racy.js", `ok(${i})\n`);
    w.commit();
    w.write("racy.js", `no(${i})\n`);
    await wait(1010 - (Date.now() % 1000));
    seen.push(clean(w).parts.tree !== w.git("rev-parse", "HEAD^{tree}"));
  }
  assert.deepEqual(seen, [true, true, true]);
});

test("an edit that keeps size and time is seen, however little the user lets git look", { skip: !posix }, async (t) => {
  const w = repo(t, { "a.txt": "1" });
  const old = new Date("2020-01-01");
  utimesSync(join(w.cwd, "a.txt"), old, old);
  for (const setting of ["core.trustctime=false", "core.checkStat=minimal", "core.untrackedCache=true"])
    w.git("config", ...setting.split("="));
  w.git("update-index", "--refresh");
  // What gives the edit away is the time of its last change, of which some gits compare whole seconds only.
  await new Promise((resolve) => setTimeout(resolve, 1010));
  changes(w, "content", () => {
    w.write("a.txt", "2");
    utimesSync(join(w.cwd, "a.txt"), old, old);
  });
});

test("inside a git hook the checkout itself is read", (t) => {
  const w = repo(t, { "a.txt": "1" });
  const env = { GIT_DIR: join(w.temp, "other"), GIT_INDEX_FILE: join(w.temp, "index"), GIT_WORK_TREE: w.temp };
  assert.equal(clean(w, { env }).parts.tree, clean(w).parts.tree);
});

test("another version of still-green has another key", async (t) => {
  const w = repo(t);
  const [here, copy] = [join(import.meta.dirname, ".."), join(w.temp, "copy")];
  cpSync(join(here, "src"), join(copy, "src"), { recursive: true });
  const about = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
  const hash = async (version: string) => {
    writeFileSync(join(copy, "package.json"), JSON.stringify({ ...about, version }));
    const other = (await import(pathToFileURL(join(copy, "src", "key.ts")).href)) as { inputsOf: typeof inputsOf };
    return other.inputsOf({ argv: [node], cwd: w.cwd, env: w.env }, findProject(w.cwd)).hash;
  };
  assert.equal(await hash(about.version), clean(w).hash);
  assert.notEqual(await hash("99.0.0"), clean(w).hash);
});

test("the user's index, objects and refs stay as they are", (t) => {
  const w = repo(t, { "a.txt": "a", "b.txt": "b" });
  w.write("a.txt", "staged");
  w.git("add", "a.txt");
  w.write("b.txt", "dirty");
  w.write("c.txt", "untracked");
  const folder = join(w.cwd, ".git");
  const before = [w.bytes(folder), statSync(join(folder, "index")).mtimeMs];
  clean(w);
  assert.deepEqual([w.bytes(folder), statSync(join(folder, "index")).mtimeMs], before);
  assert.deepEqual(Object.keys(w.bytes(w.temp)), [join(w.temp, "gitconfig")]);
});

test("a second worktree has the same inputs", (t) => {
  const w = repo(t, { "a.txt": "a", ".gitignore": "node_modules\n" });
  const second = join(w.temp, "second");
  w.git("worktree", "add", "-q", "--detach", second);
  for (const cwd of [w.cwd, second]) {
    mkdirSync(join(cwd, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(cwd, "node_modules", "dep", "package.json"), `{"name":"dep","version":"1.0.0"}`);
  }
  assert.equal(clean(w).hash, clean(w, { cwd: second }).hash);
  mkdirSync(join(second, "sub"));
  assert.equal(clean(w, { cwd: join(second, "sub") }).hash, clean(w).hash);
});

/** Ignored by git, and what the config says of it. */
const ignoring = {
  files: { ".gitignore": "dist/\n.env*\n*.log\nnode_modules\n.DS_Store\n" },
  how: { config: { inputs: ["dist/gui"], outputs: ["dist/server", "**/*.log"] } },
};

test("ignored files: inputs and .env count, outputs do not", (t) => {
  const w = repo(t, ignoring.files, ignoring.how);
  w.write("dist/gui/deep/index.html", "1");
  w.write(".env.local", "SECRET=sekret");
  const first = clean(w);
  assert.doesNotMatch(JSON.stringify(first.parts), /sekret|\.env/);
  w.write("dist/server/a.js", "1");
  w.write("run.log", "1");
  w.write(".DS_Store", "1");
  assert.equal(clean(w).hash, first.hash);
  changes(w, "an input's content", () => w.write("dist/gui/deep/index.html", "2"));
  changes(w, "a new file in an input", () => w.write("dist/gui/new", ""));
  changes(w, ".env", () => w.write(".env.local", "SECRET=other"));
});

for (const [name, { files = {}, config = {}, breaks, says, env = {}, skip = false }] of Object.entries<{
  files?: Record<string, string>;
  config?: object;
  breaks: (w: Repo) => void;
  says: RegExp;
  env?: NodeJS.ProcessEnv;
  skip?: boolean;
}>({
  "an ignored file nobody declared": {
    ...ignoring,
    config: ignoring.how.config,
    breaks: (w) => {
      w.write("dist/gui/index.html", "1");
      w.write("dist/server/a.js", "1");
      w.write("dist/other/a.js", "1");
    },
    says: /^dist\/other is ignored by git and not declared$/,
  },
  "an input that is not there": {
    ...ignoring,
    config: ignoring.how.config,
    breaks: () => {},
    says: /input dist\/gui matches nothing/,
  },
  "a noReuse that is not there": {
    config: { noReuse: ["tests/gone.test.ts"] },
    breaks: () => {},
    says: /noReuse tests\/gone\.test\.ts matches nothing/,
  },
  "a nested repo": {
    breaks: (w) => {
      w.write("nested/a.js", "1");
      w.gitIn(join(w.cwd, "nested"), "init", "-q");
    },
    says: /nested is a git repository of its own/,
  },
  "a submodule with a change inside": {
    breaks: (w) => {
      submodule(w);
      w.write("sub/a.js", "changed");
    },
    says: /submodule sub is not clean/,
  },
  "a submodule at another commit": {
    breaks: (w) => {
      submodule(w);
      w.gitIn(join(w.cwd, "sub"), "commit", "-qm", "y", "--allow-empty");
    },
    says: /submodule sub is not clean/,
  },
  "a submodule whose folder is no checkout": {
    breaks: (w) => {
      submodule(w);
      rmSync(join(w.cwd, "sub"), { recursive: true, force: true });
      w.write("sub/a.js", "anything");
    },
    says: /submodule sub is not clean/,
  },
  "a link that leaves the checkout": {
    breaks: (w) => {
      symlinkSync(w.temp, join(w.cwd, "out"));
      w.commit();
    },
    says: /link out leaves the checkout/,
    skip: !posix,
  },
  "a link to a missing place outside": {
    breaks: (w) => symlinkSync("../nowhere", join(w.cwd, "out")),
    says: /link out leaves the checkout/,
    skip: !posix,
  },
  "a link in an input that leaves the checkout": {
    ...ignoring,
    config: ignoring.how.config,
    breaks: (w) => {
      w.write("dist/gui/a", "1");
      symlinkSync(w.temp, join(w.cwd, "dist", "gui", "out"));
    },
    says: /link dist\/gui\/out leaves the checkout/,
    skip: !posix,
  },
  "a package linked from elsewhere": {
    ...ignoring,
    config: { outputs: ["dist"] },
    breaks: (w) => {
      mkdirSync(join(w.cwd, "node_modules", "@scope"), { recursive: true });
      symlinkSync(w.temp, join(w.cwd, "node_modules", "@scope", "dep"), "junction");
    },
    says: /link node_modules\/@scope\/dep leaves the checkout/,
  },
  "packages linked as a whole": {
    ...ignoring,
    config: { outputs: ["dist"] },
    breaks: (w) => symlinkSync(w.temp, join(w.cwd, "node_modules"), "junction"),
    says: /link node_modules leaves the checkout/,
  },
  "a file git was told to believe": {
    files: { "a.txt": "a" },
    breaks: (w) => w.git("update-index", "--assume-unchanged", "a.txt"),
    says: /git does not look at a\.txt/,
  },
  "a file git was told to skip": {
    files: { "a.txt": "a" },
    breaks: (w) => {
      w.git("update-index", "--skip-worktree", "a.txt");
      rmSync(join(w.cwd, "a.txt"));
    },
    says: /git does not look at a\.txt/,
  },
  "a filter": {
    files: { "a.bin": "a" },
    breaks: (w) => {
      w.write(".gitattributes", "*.bin filter=lfs\n");
      w.commit();
    },
    says: /git converts a\.bin/,
  },
  "other line ends than git's": {
    files: { ".gitattributes": "* text=auto\n", "a.txt": "a\nb\n" },
    breaks: (w) => {
      w.write("a.txt", "a\r\nb\r\n");
      w.commit();
    },
    says: /git converts a\.txt/,
  },
  "modes git does not look at": {
    breaks: (w) => w.git("config", "core.filemode", "false"),
    says: /core\.filemode is false/,
  },
  "a file its owner may not write": {
    files: { "a.txt": "a" },
    breaks: (w) => chmodSync(join(w.cwd, "a.txt"), 0o400),
    says: /may not read or write a\.txt/,
    skip: !posix,
  },
  "a merge in progress": {
    files: { "a.txt": "a" },
    breaks: (w) => {
      w.git("checkout", "-qb", "other");
      w.write("a.txt", "b");
      w.commit();
      w.git("checkout", "-q", "main");
      w.write("a.txt", "c");
      w.commit();
      assert.throws(() => w.git("merge", "other"));
    },
    says: /a\.txt is not merged/,
  },
  "modules from NODE_PATH": { breaks: () => {}, env: { NODE_PATH: "/elsewhere" }, says: /NODE_PATH/ },
  "a fact that fails": {
    config: { facts: [[node, "-e", "process.exit(3)"]] },
    breaks: () => {},
    says: /fact .* ended 3/,
  },
})) {
  test(`never reused: ${name}`, { skip }, (t) => {
    const w = repo(t, files, { config });
    breaks(w);
    assert.match(look(w, { env }).faults.join("\n"), says);
  });
}

function submodule(w: Repo) {
  const source = join(w.temp, "source");
  mkdirSync(source);
  w.gitIn(source, "init", "-q");
  writeFileSync(join(source, "a.js"), "1");
  w.gitIn(source, "add", "a.js");
  w.gitIn(source, "commit", "-qm", "x");
  w.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub");
  // Git for Windows starts every repository with false, which is a fault of its own.
  w.gitIn(join(w.cwd, "sub"), "config", "core.filemode", "true");
  w.commit();
  assert.deepEqual(look(w).faults, [], "a clean submodule is fine");
}

test("a submodule nobody checked out is no fault, and differs from one that is there", (t) => {
  const w = repo(t, { "a.txt": "1" });
  submodule(w);
  const there = look(w).hash;
  rmSync(join(w.cwd, "sub"), { recursive: true, force: true });
  mkdirSync(join(w.cwd, "sub"));
  const { faults, hash } = look(w);
  assert.deepEqual(faults, []);
  assert.notEqual(hash, there);
});

test("without git, or without a commit, nothing is known of the inputs", (t) => {
  const w = repo(t);
  rmSync(join(w.cwd, ".git"), { recursive: true, force: true });
  assert.throws(() => look(w));
  w.git("init", "-q");
  assert.throws(() => look(w));
});

test("a folder git cannot look into tells nothing", { skip: !posix || process.getuid?.() === 0 }, (t) => {
  const w = repo(t);
  w.write("closed/a.txt", "");
  chmodSync(join(w.cwd, "closed"), 0);
  try {
    assert.throws(() => look(w), /git status: .*closed/);
  } finally {
    chmodSync(join(w.cwd, "closed"), 0o755);
  }
});

test("a config in a part of the checkout still answers for all of it", (t) => {
  const files = { ".gitignore": "dist\n", "part/a.js": "", "lib/b.js": "" };
  const w = repo(t, { ...files, "part/still-green.json": `{ "v": 1, "git": "tree", "inputs": ["../lib/dist"] }` });
  w.write("lib/dist/b.js", "1");
  const cwd = join(w.cwd, "part");
  const first = clean(w, { cwd }).hash;
  w.write("lib/dist/b.js", "2");
  const second = clean(w, { cwd }).hash;
  w.write("lib/b.js", "2");
  assert.equal(new Set([first, second, clean(w, { cwd }).hash]).size, 3);
  w.write("dist/x", "");
  assert.match(look(w, { cwd }).faults.join(), /dist is ignored by git and not declared/);
});

test("installed packages count: nested ones, npm's list, and those of a folder above", (t) => {
  const w = repo(t, { ".gitignore": "node_modules\n", "packages/a/index.js": "" });
  const install = (folder: string, version: string) =>
    w.write(`${folder}/package.json`, JSON.stringify({ name: "dep", version }));
  for (const folder of ["node_modules/dep", "node_modules/@s/dep", "node_modules/dep/node_modules/in"])
    install(folder, "1");
  if (posix) symlinkSync("../packages/a", join(w.cwd, "node_modules", "workspace"));
  const first = clean(w).hash;
  install("packages/a/node_modules/dep", "1");
  assert.notEqual(clean(w).hash, first);
  for (const folder of [
    "node_modules/dep",
    "node_modules/@s/dep",
    "node_modules/dep/node_modules/in",
    "packages/a/node_modules/dep",
    // The project lies in a folder that has packages of its own, as a worktree inside the checkout does.
    "../node_modules/dep",
  ]) {
    changes(w, folder, () => install(folder, "2"));
  }
  changes(w, "npm's list", () => w.write("node_modules/.package-lock.json", "{}"));
});

test("what a generator or a build left in node_modules counts", (t) => {
  const w = repo(t, { ".gitignore": "node_modules\n" });
  const install = (folder: string, more: object = {}) =>
    w.write(`${folder}/package.json`, JSON.stringify({ name: "dep", version: "1", ...more }));
  install("node_modules/addon", { scripts: { install: "node build.js" } });
  install("node_modules/@s/gyp");
  w.write("node_modules/@s/gyp/binding.gyp", "{}");
  const files = [
    ["a generated client", "node_modules/.prisma/client/index.js", "2"],
    ["one of a workspace", "packages/a/node_modules/.prisma/client/index.js", "2"],
    ["one among pnpm's", "node_modules/.pnpm/client@1/node_modules/.prisma/client/index.js", "2"],
    ["a folder that is no package", "node_modules/made/index.js", "2"],
    ["a file beside the packages", "node_modules/made.js", "2"],
    ["the size of a built file", "node_modules/addon/build/deep/addon.js", "22"],
    ["an addon for another Node", "node_modules/addon/build/addon.node", "2"],
    ["the same without a script", "node_modules/@s/gyp/build/addon.node", "2"],
  ] as const;
  for (const [, file] of files) w.write(file, "1");
  for (const [what, file, text] of files) changes(w, what, () => w.write(file, text));
  changes(w, "a built file that is gone", () => rmSync(join(w.cwd, "node_modules/addon/build/deep/addon.js")));

  const first = clean(w).hash;
  for (const name of [".bin/tool", ".cache/x", ".vite/x"]) w.write(`node_modules/${name}`, "1");
  assert.equal(clean(w).hash, first);
  symlinkSync(w.temp, join(w.cwd, "node_modules", ".prisma", "out"), "junction");
  assert.match(look(w).faults.join(), /link node_modules\/\.prisma\/out leaves the checkout/);
});

test("a file written since the run began is named, unless nobody reads it", async (t) => {
  const files = { "a.txt": "1", ".gitignore": "dist\n.env\n" };
  const w = repo(t, files, { config: { inputs: ["dist"], outputs: ["dist/made", "made.txt"] } });
  const written = ["a.txt", "new.txt", "sub/a.js", "dist/in/a.js", ".env"];
  w.write("dist/in/a.js", "1");
  submodule(w);
  for (const name of [...written, "dist/made/a.js", "made.txt"]) w.write(name, "1");
  // The clock that stamps a file may lag some milliseconds behind ours.
  const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
  for (const name of [...written, null]) {
    await wait();
    const began = Date.now();
    await wait();
    for (const made of ["dist/made/a.js", "made.txt"]) w.write(made, "1");
    if (name !== null) w.write(name, "1");
    assert.equal(clean(w).touched(began), name);
  }
});

test("a folder counts as written up to the checkout, except the one in which a nested output is made", async (t) => {
  const config = { outputs: ["lib/made/deep/out", "lib/tmp/of-*"] };
  const w = repo(t, { "lib/in/a.js": "", "top/app/a.js": "" }, { config });
  const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
  const after = async (name: string) => {
    await wait();
    const began = Date.now();
    await wait();
    w.write(name, "1");
    rmSync(join(w.cwd, name));
    return clean(w).touched(began);
  };
  assert.equal(await after("top/gone.js"), "the folder top");
  assert.equal(await after("gone.js"), "the folder .");
  assert.equal(await after("lib/in/gone.js"), "the folder lib/in");
  // `lib` holds no file of its own, and it is where both outputs begin.
  assert.equal(await after("lib/made/deep/out"), null);
  assert.equal(await after("lib/tmp/of-1"), null);
});

test("a name in noReuse that is a link to nothing still leaves the other inputs known", (t) => {
  const w = repo(t, {}, { config: { noReuse: ["gone"] } });
  symlinkSync("nowhere", join(w.cwd, "gone"));
  assert.deepEqual(clean(w).noReuse, [join(w.cwd, "gone"), join(w.cwd, "gone")]);
});

test("a changed file whose name is not UTF-8 is a fault", { skip: process.platform !== "linux" }, (t) => {
  const w = repo(t);
  const name = Buffer.concat([Buffer.from(join(w.cwd, "odd-")), Buffer.from([0xff])]);
  writeFileSync(name, "1");
  assert.match(look(w).faults.join(), /odd-\ufffd cannot be read under the name git gives/);
  w.commit();
  writeFileSync(name, "2");
  assert.match(look(w).faults.join(), /odd-\ufffd cannot be read under the name git gives/);
  rmSync(name);
  clean(w);
});

/** The variables of two pi sessions on one machine, by their real names. */
const session = (n: string) =>
  Object.fromEntries(
    `_ AI_AGENT CLAUDE_AGENT_SDK_VERSION GHOSTTY_SURFACE_ID HERDR_PANE_ID HERDR_TAB_ID HERDR_WORKSPACE_ID INIT_CWD
    LaunchInstanceID MAKEFLAGS OLDPWD PATH PI_DENY_TOOLS PI_HERDR_AGENTS_SESSION PI_INTERCOM_SESSION_ID PI_MODEL
    PI_PROVIDER PI_REASONING_LEVEL PI_SESSION_FILE PI_SESSION_ID PI_SUBAGENT_ACTIVITY_FILE PI_SUBAGENT_AGENT
    PI_SUBAGENT_DEPTH PI_SUBAGENT_ID PI_SUBAGENT_NAME PI_SUBAGENT_PARENT_ITEM PI_SUBAGENT_PARENT_SESSION
    PI_SUBAGENT_SESSION PI_SUBAGENT_SURFACE PWD SB_HEAVY_HELD SB_HEAVY_ID SB_JOB_THREADS SB_SESSION_PID
    SB_SESSION_PROJECT SB_TIER SB_TODO SB_TURN_TODO SECURITYSESSIONID SHLVL SSH_AUTH_SOCK STRAW_BOSS_OWNER
    STRAW_BOSS_ROLE STRAW_BOSS_RUN_NONCE TERM_PROGRAM TERM_SESSION_ID VITEST_MAX_FORKS VITEST_MAX_WORKERS
    npm_config_local_prefix npm_package_json`
      .split(/\s+/)
      .map((name) => [name, `${name}-${n}`]),
  );

test("two sessions in two worktrees have one key", (t) => {
  const w = repo(t);
  const second = join(w.temp, "second");
  w.git("worktree", "add", "-q", "--detach", second);
  const path = { PATH: w.env.PATH };
  assert.equal(
    clean(w, { env: { ...session("1"), ...path } }).hash,
    clean(w, { cwd: second, env: { ...session("2"), ...path } }).hash,
  );
});

test("every other variable counts, by name in the parts and never by value", (t) => {
  const w = repo(t, {}, { config: { ignoreEnv: ["MINE"] } });
  const first = clean(w).hash;
  assert.equal(clean(w, { env: { MINE: "1" } }).hash, first);
  for (const name of ["SB_RELEASE", "SB_ANYTHING", "PI_OFFLINE", "HERDR_ENV", "HOME", "TERM", "CI", "NODE_OPTIONS"]) {
    const { hash, parts } = clean(w, { env: { [name]: "--no-warnings" } });
    assert.notEqual(hash, first, name);
    assert.match(parts.env?.[name] ?? "", /^[0-9a-f]{4}$/);
  }
});

test("the time zone counts, however it is set", (t) => {
  const w = repo(t);
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const [here, there] = ["Asia/Taipei", "America/New_York"].map((name) => {
    process.env.TZ = name;
    return clean(w);
  });
  assert.notEqual(here?.hash, there?.hash);
  assert.equal(here?.parts.zone, "Asia/Taipei");
});

test("facts count by what they print", (t) => {
  const w = repo(
    t,
    {},
    { config: { facts: [[node, "-p", "process.env.COUNT + require('fs').existsSync(process.env.COUNT + '/x')"]] } },
  );
  changes(w, "fact", () => writeFileSync(join(w.temp, "x"), ""));
});

test("the Node that will run is asked for its version", { skip: !posix }, (t) => {
  const w = repo(t);
  const other = join(w.temp, "node");
  const versions = JSON.stringify([{ ...process.versions, node: "99.1.0" }, process.arch]);
  writeFileSync(other, `#!/bin/sh\necho '${versions}'\n`, { mode: 0o755 });
  const { hash, parts } = clean(w, { program: other });
  assert.equal(parts.runtime, "node 99.1.0");
  assert.notEqual(hash, clean(w).hash);
});

test("a name whose case changed counts", (t) => {
  const w = repo(t, { "Name.txt": "a" });
  if (!existsSync(join(w.cwd, "name.txt"))) return t.skip("this disk tells the cases apart, and so does git");
  w.git("config", "core.ignorecase", "true");
  changes(w, "case", () => renameSync(join(w.cwd, "Name.txt"), join(w.cwd, "name.txt")));
});

test("a checkout under a second name is the same checkout", { skip: !posix }, (t) => {
  // Windows gives a folder two names by itself: RUNNER~1 and runneradmin.
  const w = repo(t, { ...ignoring.files, "a.txt": "" }, ignoring.how);
  w.write("dist/gui/index.html", "1");
  const other = join(w.temp, "other");
  symlinkSync(w.cwd, other);
  const inputs = clean(w, { cwd: other });
  assert.equal(inputs.hash, clean(w).hash);
  assert.deepEqual([inputs.has(join(other, "a.txt")), inputs.has(join(other, "dist/gui/index.html"))], [true, true]);
});

test("what the tests can read is known: git's files and the inputs, nothing else", (t) => {
  const w = repo(t, { ...ignoring.files, "a.txt": "" }, ignoring.how);
  w.write("dist/gui/index.html", "1");
  w.write("dist/server/a.js", "1");
  w.write("new.txt", "1");
  const inputs = clean(w);
  const known = ["a.txt", "new.txt", "dist/gui/index.html", "dist/server/a.js", "../elsewhere"];
  assert.deepEqual(
    known.map((file) => inputs.has(join(w.cwd, file))),
    [true, true, true, false, false],
  );
  assert.equal(readFileSync(join(w.cwd, "new.txt"), "utf8"), "1");
});
