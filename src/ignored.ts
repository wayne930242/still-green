import { createHash, type Hash } from "node:crypto";
import { globSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Project } from "./config.ts";
import { projectFolder } from "./dotnet.ts";
import { type Checkout, leaves, within } from "./tree.ts";

/** What tests may read although git ignores it. */
export interface Ignored {
  /** Of the declared inputs. */
  inputs: string;
  /** Of the `.env` files. It belongs into the key only, since a record must not help to guess them. */
  secrets: string;
  /** The `node_modules` folders. */
  modules: string[];
  /** What is or lies in the `bin` and `obj` of a .NET project, when a build of them is wanted. */
  builds: string[];
  /** Declared outputs that lie in those. */
  spare: string[];
  /** The files among the declared inputs, and the `.env` files. */
  read: string[];
  has: (file: string) => boolean;
  /**
   * A file of git's, an input or a `.env` file that was written at that time or later, or null. In the folders `tidied`
   * still-green itself made something and took it out again.
   */
  touched: (since: number, tidied?: string[]) => string | null;
  /** Whether a file of git's or an input is that path of the project or lies in it. */
  holds: (path: string) => boolean;
  faults: string[];
}

/** Left behind by the system and by tools, and read by no test. */
const harmless = /^(\.DS_Store|Thumbs\.db|__pycache__|\.(pytest|mypy|ruff)_cache|\.eslintcache|\.vitest)$/;

/** The existing paths each entry of the config stands for. */
export const matching = (root: string, entries: string[] = []) =>
  entries.map((entry) => {
    // Nobody means the files of installed packages with `**`.
    const exclude = (name: string) => basename(name) === "node_modules" && !entry.includes("node_modules");
    return { entry, paths: globSync(entry, { cwd: root, exclude }).map((path) => resolve(root, path)) };
  });

export function readIgnored(checkout: Checkout, { root: named, config }: Project, dotnet = false): Ignored {
  // A folder may have two names, as RUNNER~1 on Windows. Here all paths begin with git's.
  const root = realpathSync.native(named);
  const faults: string[] = [];
  const modules: string[] = [];
  const builds: string[] = [];
  const secrets = createHash("sha256");
  const declared = matching(root, config?.inputs);
  for (const { entry, paths } of declared) if (paths.length === 0) faults.push(`input ${entry} matches nothing`);
  const inputs = declared.flatMap(({ paths }) => paths).sort();
  const outputs = matching(root, config?.outputs).flatMap(({ paths }) => paths);
  const show = (path: string) => relative(checkout.root, path).split(sep).join("/");
  // Where a declared path would lie, so that its neighbours are named and not the folder that holds them all.
  const places = [...(config?.inputs ?? []), ...(config?.outputs ?? [])].map((entry) =>
    resolve(root, entry.replace(/[^/]*[*?[{(!].*$/s, "")),
  );
  const covers = (list: string[], path: string) => list.some((entry) => within(entry, path));

  const read: string[] = [];
  const add = (hash: Hash, path: string): void => {
    const stat = lstatSync(path);
    const name = relative(root, path).split(sep).join("/");
    if (!stat.isDirectory()) read.push(path);
    if (stat.isSymbolicLink()) {
      if (leaves(checkout.root, path)) faults.push(`link ${show(path)} leaves the checkout`);
      hash.update(JSON.stringify([name, "link", readlinkSync(path)]));
    } else if (stat.isDirectory()) {
      hash.update(JSON.stringify([name, "folder"]));
      for (const child of readdirSync(path).sort()) add(hash, join(path, child));
    } else {
      hash.update(JSON.stringify([name, stat.mode & 0o100, stat.size])).update(readFileSync(path));
    }
  };

  const visit = (path: string): void => {
    const name = basename(path);
    if (name === "node_modules") modules.push(path);
    // Even when they are declared: a pass has to hold for the binaries that are there.
    else if (dotnet && projectFolder(path) !== null) builds.push(path);
    else if (name.startsWith(".env")) add(secrets, path);
    else if (harmless.test(name) || covers(outputs, path) || covers(inputs, path)) return;
    else if (lstatSync(path).isDirectory() && [...inputs, ...outputs, ...places].some((entry) => within(path, entry)))
      for (const child of readdirSync(path).sort()) visit(join(path, child));
    else faults.push(`${show(path)} is ignored by git and not declared`);
  };
  for (const path of checkout.ignored) visit(resolve(checkout.root, path));

  const content = createHash("sha256");
  for (const path of inputs) {
    // An input may lie outside when the config says so, but not behind a link.
    if (within(checkout.root, path) && leaves(checkout.root, path))
      faults.push(`link ${show(path)} leaves the checkout`);
    else add(content, path);
  }
  const has = (file: string) => {
    const path = join(root, relative(named, file));
    return checkout.files.has(show(path)) || covers(inputs, path);
  };
  const touched = (since: number, tidied: string[] = []) => {
    const known = [...checkout.files.keys(), ...checkout.inner].map((path) => join(checkout.root, path));
    // No program can set the time of a file's last change, unlike that of its last writing.
    const late = [...known, ...read].find((path) => {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      return stat && !stat.isDirectory() && stat.ctimeMs >= since && !covers(outputs, path);
    });
    if (late !== undefined) return show(late);
    // A file that came and went leaves its mark on the folder. Where outputs come and go, that says nothing.
    const folders = new Set<string>();
    const climb = (folder: string): void => {
      if (folders.has(folder)) return;
      folders.add(folder);
      // An input may lie outside the checkout.
      if (folder !== checkout.root && within(checkout.root, folder)) climb(dirname(folder));
    };
    for (const folder of [root, ...[...known, ...read].map((path) => dirname(path))]) climb(folder);
    const made = (config?.outputs ?? []).map((entry) => {
      const literal = entry.replace(/[^/]*[*?[{(!].*$/s, "");
      const place = resolve(root, literal);
      // With the output, the folders on the way to it may be made too. The last one that was there before is written
      // then; when none was made, it has no such reason.
      let folder = literal === entry ? dirname(place) : place;
      let step = "";
      while (!folders.has(folder) && folder !== dirname(folder)) [step, folder] = [folder, dirname(folder)];
      const born = step === "" ? undefined : lstatSync(step, { throwIfNoEntry: false })?.birthtimeMs;
      if (born !== undefined && born < since) folder = step;
      return (path: string) => path === folder || (literal !== entry && within(place, path));
    });
    made.push((folder) => tidied.includes(folder));
    for (const path of builds) {
      // The project's folder is written when the run makes the first `bin` or `obj` in it.
      const born = lstatSync(path, { throwIfNoEntry: false })?.birthtimeMs;
      if (born !== undefined && born >= since) made.push((folder) => folder === dirname(path));
    }
    const changed = [...folders].find((path) => {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      return stat && stat.ctimeMs >= since && !covers(outputs, path) && !made.some((output) => output(path));
    });
    return changed === undefined ? null : `the folder ${show(changed) || "."}`;
  };
  const holds = (path: string) => {
    const place = resolve(root, path);
    return [...checkout.files.keys()].some((file) => within(place, join(checkout.root, file))) || covers(inputs, place);
  };
  const spare = outputs.filter((output) => builds.some((build) => build !== output && within(build, output)));
  const digests = { inputs: content.digest("hex"), secrets: secrets.digest("hex") };
  return { ...digests, modules, builds, spare, read, has, touched, holds, faults };
}
