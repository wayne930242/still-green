import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

interface Entry {
  mode: string;
  /** The object id git gives the bytes on disk. */
  oid: string;
}

/** What git knows of a checkout, with its working files as they are now. */
export interface Checkout {
  root: string;
  commit: string;
  /** The id of the tree git would write if every changed and untracked file were committed. */
  tree: string;
  /** Tracked and untracked files, by their path from the root. */
  files: Map<string, Entry>;
  /** The files on disk that `git ls-files` does not list, and those it lists that are gone. */
  untracked: string[];
  /** The files of its submodules, by their path from the root. */
  inner: string[];
  /** A file differs from the index. */
  dirty: boolean;
  /** Ignored files, and ignored folders as a whole. */
  ignored: string[];
  /** Why the tree may say less than the disk holds. */
  faults: string[];
}

const submodule = "160000";
const link = "120000";

/** What a user may have set so that git looks less closely. */
const careful = [
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "core.checkStat=default",
  "core.trustctime=true",
  // On a disk that ignores case, git does not mention that `Name` became `name`.
  "core.ignorecase=false",
].flatMap((setting) => ["-c", setting]);

/**
 * Reads the checkout a folder is in. Writes nothing into it: git works on a copy of the index, and object ids are
 * computed here. Throws when there is no checkout, no commit, or git fails.
 */
export function readCheckout(folder: string, env: NodeJS.ProcessEnv): Checkout {
  return inScratch((index) => read(folder, env, index));
}

function inScratch<T>(work: (index: string) => T): T {
  const scratch = mkdtempSync(join(tmpdir(), "still-green-index-"));
  try {
    return work(join(scratch, "index"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function read(folder: string, env: NodeJS.ProcessEnv, index: string, isRoot = false): Checkout {
  const place = gitIn(folder, env);
  const [top = "", itsIndex = "", commit = ""] = place(["rev-parse", "--show-toplevel", "--git-path", "index", "HEAD"])
    .trimEnd()
    .split("\n");
  const root = realpathSync.native(top);
  if (isRoot && root !== realpathSync.native(folder)) throw new Error(`${folder} is no checkout of its own`);
  copyFileSync(resolve(folder, itsIndex), index);
  // Git compares an entry's bytes when the index is not younger than the file. A young copy would skip that.
  const written = Math.floor(statSync(resolve(folder, itsIndex)).mtimeMs / 1000);
  utimesSync(index, written, written);
  const git = gitIn(root, env, { GIT_INDEX_FILE: index });

  const faults: string[] = [];
  const unseen: string[] = [];
  const files = new Map<string, Entry>();
  for (const line of zeros(git(["ls-files", "-s", "-v", "-z"]))) {
    const [, tag = "", mode = "", oid = "", stage, path = ""] = /^(.) (\d+) (\w+) (\d)\t(.*)$/s.exec(line) ?? [];
    if (stage !== "0") faults.push(`${path} is not merged`);
    else if (tag !== "H") unseen.push(path);
    files.set(path, { mode, oid });
  }
  // A lower-case tag means assume-unchanged, `S` skip-worktree.
  if (unseen.length > 0) faults.push(`git does not look at ${some(unseen)}`);
  if (git(["config", "--type=bool", "--default=true", "core.filemode"]).trim() === "false")
    faults.push("core.filemode is false, so git does not look at file modes");

  const changed = new Set<string>();
  const untracked: string[] = [];
  const deleted = new Set<string>();
  const inside: string[] = [];
  const ignored: string[] = [];
  const asked = ["--untracked-files=all", "--ignored=matching", "--ignore-submodules=none", "--no-renames"];
  for (const line of zeros(git(["status", "--porcelain=v2", "-z", ...asked]))) {
    const path = line.slice(2);
    if (line.startsWith("! ")) ignored.push(path);
    else if (line.startsWith("? ") && path.endsWith("/"))
      faults.push(`${path.slice(0, -1)} is a git repository of its own`);
    else if (line.startsWith("? ")) untracked.push(path);
    // `1 XY sub mode mode mode oid oid path`, where Y is the change against the index.
    else if (line.startsWith("1 ") && line[3] !== ".") {
      const name = line.split(" ").slice(8).join(" ");
      changed.add(name);
      if (line[3] === "D") deleted.add(name);
    }
  }

  for (const path of untracked) changed.add(path);
  const blob = (bytes: Buffer) => objectId("blob", bytes, commit.length);
  for (const path of changed) {
    if (files.get(path)?.mode === submodule) continue;
    const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (stat?.isSymbolicLink())
      files.set(path, { mode: link, oid: blob(readlinkSync(join(root, path), { encoding: "buffer" })) });
    else if (stat?.isFile())
      files.set(path, { mode: stat.mode & 0o100 ? "100755" : "100644", oid: blob(readFileSync(join(root, path))) });
    else {
      // Such as a name that is not UTF-8, which we cannot spell.
      if (!deleted.has(path)) faults.push(`${path} cannot be read under the name git gives`);
      if (files.delete(path)) untracked.push(path);
    }
  }

  for (const [path, { mode, oid }] of files) {
    if (mode === link && leaves(root, join(root, path))) faults.push(`link ${path} leaves the checkout`);
    if (mode !== submodule) continue;
    if (!changed.has(path) && readdirSync(join(root, path)).length === 0) {
      // Not checked out, as in a new clone or worktree. Its files count once they are there.
      files.set(path, { mode, oid: blob(Buffer.from(`${oid} is not checked out`)) });
      continue;
    }
    const inner = changed.has(path) ? null : cleanSubmodule(join(root, path), env, oid);
    if (inner === null) faults.push(`submodule ${path} is not clean`);
    else {
      ignored.push(...inner.ignored.map((name) => `${path}/${name}`));
      inside.push(...[...inner.files.keys(), ...inner.inner].map((name) => `${path}/${name}`));
    }
  }
  const { converted, locked } = compare(root, git, files, new Set([...changed, ...unseen]));
  if (converted.length > 0) faults.push(`git converts ${some(converted)}, so its tree is not what lies on disk`);
  if (locked.length > 0) faults.push(`git does not see that its owner may not read or write ${some(locked)}`);

  const tree = treeId(files, commit.length);
  const dirty = changed.size > 0;
  return { root, commit, tree, files, untracked: untracked.sort(), inner: inside, dirty, ignored, faults };
}

/** A submodule whose files are those of the commit the outer checkout names. */
function cleanSubmodule(folder: string, env: NodeJS.ProcessEnv, commit: string): Checkout | null {
  try {
    const inner = inScratch((index) => read(folder, env, index, true));
    return inner.commit === commit && !inner.dirty && inner.faults.length === 0 ? inner : null;
  } catch {
    return null;
  }
}

/**
 * What git's tree hides. `converted`: files git calls unchanged although their bytes are not those of its object, since
 * it converts line ends and encodings, or runs a filter. Every such conversion but a filter's changes the size.
 */
function compare(root: string, git: Git, files: Map<string, Entry>, known: Set<string>) {
  const named = git(
    ["check-attr", "-z", "--stdin", "filter", "ident", "working-tree-encoding"],
    [...files.keys()].join("\0"),
  );
  const found = new Set<string>();
  const fields = zeros(named);
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 2] !== "unspecified" && fields[i + 2] !== "unset") found.add(fields[i] ?? "");
  }
  const plain = [...files].filter(([path, { mode }]) => mode.startsWith("100") && !known.has(path));
  const sizes = git(["cat-file", "--batch-check=%(objectsize)"], plain.map(([, { oid }]) => `${oid}\n`).join(""));
  const size = sizes.split("\n");
  const locked: string[] = [];
  plain.forEach(([path], i) => {
    const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (String(stat?.size) !== size[i]) found.add(path);
    if (stat && (stat.mode & 0o600) !== 0o600) locked.push(path);
  });
  return { converted: [...found], locked };
}

type Git = (args: string[], input?: string) => string;

function gitIn(cwd: string, given: NodeJS.ProcessEnv, ours: NodeJS.ProcessEnv = {}): Git {
  // A git hook sets variables that lead to another index or repository than the folder's.
  const env = Object.fromEntries(
    Object.entries(given).filter(([name]) => !/^GIT_(?!CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)$)/i.test(name)),
  );
  return (args, input = "") => {
    const { status, stdout, stderr, error } = spawnSync("git", [...careful, ...args], {
      cwd,
      env: { ...env, ...ours, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
      input,
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 1024,
      windowsHide: true,
    });
    if (error) throw new Error(`git cannot run: ${error.message}`);
    // Git ends 0 and only warns when it could not look into a folder.
    if (status !== 0 || stderr.trim() !== "") throw new Error(`git ${args[0]}: ${stderr.trim().split("\n")[0]}`);
    return stdout;
  };
}

/** The files in a folder's checkout that match these patterns, tracked or not; none where git knows no checkout. */
export function filesNamed(folder: string, env: NodeJS.ProcessEnv, patterns: string[]): string[] {
  try {
    const top = gitIn(folder, env)(["rev-parse", "--show-toplevel"]).trimEnd();
    const asked = ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...patterns];
    return zeros(gitIn(top, env)(asked)).map((path) => join(top, path));
  } catch {
    return [];
  }
}

const zeros = (text: string) => text.split("\0").filter(Boolean);

const some = ([first, ...more]: string[]) => (more.length === 0 ? first : `${first} and ${more.length} more`);

/** Git's object id: SHA-1, or SHA-256 in a repository made for it. */
function objectId(type: string, bytes: Buffer, length: number): string {
  const hash = createHash(length === 64 ? "sha256" : "sha1");
  return hash.update(`${type} ${bytes.length}\0`).update(bytes).digest("hex");
}

type Folder = Map<string, Entry | Folder>;

function treeId(files: Map<string, Entry>, length: number): string {
  const top: Folder = new Map();
  for (const [path, entry] of files) {
    const names = path.split("/");
    const name = names.pop() ?? "";
    let folder = top;
    for (const step of names) {
      const known = folder.get(step);
      const next: Folder = known instanceof Map ? known : new Map();
      folder.set(step, next);
      folder = next;
    }
    folder.set(name, entry);
  }
  const write = (folder: Folder): string => {
    const rows = [...folder].map(([name, entry]) => {
      const [mode, oid] = entry instanceof Map ? ["40000", write(entry)] : [entry.mode, entry.oid];
      // Git sorts a folder as if its name ended in a slash.
      return { mode, name, oid, order: Buffer.from(entry instanceof Map ? `${name}/` : name) };
    });
    rows.sort((a, b) => Buffer.compare(a.order, b.order));
    const bytes = rows.flatMap(({ mode, name, oid }) => [Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, "hex")]);
    return objectId("tree", Buffer.concat(bytes), length);
  };
  return write(top);
}

export function within(folder: string, path: string): boolean {
  const way = relative(folder, path);
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/** Whether a link, or anything on its way, ends outside the checkout or in git's own folder. */
export function leaves(root: string, path: string): boolean {
  let target: string;
  try {
    target = realpathSync.native(path);
  } catch {
    // It leads to nothing, or was checked out as a plain file.
    if (!lstatSync(path).isSymbolicLink()) return false;
    target = resolve(dirname(path), readlinkSync(path));
  }
  return !within(root, target) || within(join(root, ".git"), target);
}
