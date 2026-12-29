import { createHash } from "node:crypto";
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { leaves, within } from "./tree.ts";

/** What a package manager writes of its own work. It tells two commits of one version apart. */
const lists = [".package-lock.json", ".yarn-integrity", ".yarn-state.yml", "lock.yaml"];

/** Folders that hold packages, and no package themselves. */
const holders = /^(@.*|\.pnpm|\.bun|\.store)$/;

/** Links to the packages' programs, and what tools keep to be faster. */
const passedOver = [".bin", ".cache", ".vite", ".vitest", ".vite-temp"];

/**
 * The installed packages, nested ones too, in the checkout's `node_modules` folders and in those Node searches above it:
 * - of a package its name and version, and with a script that builds it also the size of each file and its addons;
 * - of everything else, such as a client generated into `.prisma`, the content.
 *
 * A file changed or gone inside a package without such a script is not seen: to look at each takes seconds.
 */
export function readPackages(root: string, modules: string[]): { digest: string; faults: string[] } {
  const faults: string[] = [];
  const hash = createHash("sha256");
  const add = (...line: (string | number)[]) => hash.update(`${JSON.stringify(line)}\n`);

  const visit = (folder: string, label: string, home: string): void => {
    for (const entry of entries(folder)) {
      const { name } = entry;
      const [path, shown] = [join(folder, name), `${label}/${name}`];
      if (lists.includes(name)) add(shown, readFileSync(path, "utf8"));
      else if (holders.test(name) && !entry.isSymbolicLink()) visit(path, shown, home);
      else if (!name.startsWith(".")) read(entry, path, shown, home);
      else if (!passedOver.includes(name)) content(entry, path, shown, home, true);
    }
  };
  const read = (entry: Dirent, path: string, label: string, home: string): void => {
    if (!entry.isDirectory()) {
      content(entry, path, label, home, true);
      return;
    }
    const about = manifest(path);
    add(label, ...(about ? [about.name, about.version] : ["no package"]));
    if (about === null || about.built) {
      for (const child of entries(path)) {
        const { name } = child;
        if (name !== "node_modules") content(child, join(path, name), `${label}/${name}`, home, about === null);
      }
    }
    if (existsSync(join(path, "node_modules"))) visit(join(path, "node_modules"), `${label}/node_modules`, home);
  };
  /** Everything below a path. Without `whole` a file counts by its size, unless Node loads it as an addon. */
  const content = (entry: Dirent, path: string, label: string, home: string, whole: boolean): void => {
    if (entry.isSymbolicLink()) {
      // A workspace lies in the checkout, where git's tree has it.
      if (leaves(root, path) && leaves(home, path)) faults.push(`link ${label} leaves the checkout`);
      add(label, "link", readlinkSync(path));
    } else if (entry.isDirectory()) {
      add(label, "folder");
      for (const child of entries(path)) content(child, join(path, child.name), `${label}/${child.name}`, home, whole);
    } else if (whole || entry.name.endsWith(".node")) {
      add(label, createHash("sha256").update(readFileSync(path)).digest("hex"));
    } else add(label, lstatSync(path).size);
  };

  const above: string[] = [join(homedir(), ".node_modules"), join(homedir(), ".node_libraries")];
  for (let folder = root; dirname(folder) !== folder; folder = dirname(folder))
    above.push(join(dirname(folder), "node_modules"));
  for (const folder of [...modules, ...above.filter((path) => existsSync(path))]) {
    const label = within(root, folder) ? relative(root, folder).split(sep).join("/") : "(above)";
    if (!lstatSync(folder).isSymbolicLink()) visit(folder, label, folder);
    else if (leaves(root, folder)) faults.push(`link ${label} leaves the checkout`);
  }
  return { digest: hash.digest("hex"), faults };
}

const entries = (folder: string) =>
  readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));

/** null for a folder that no package manager made as a package. */
function manifest(folder: string): { name: string; version: string; built: boolean } | null {
  try {
    const about = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Record<string, unknown>;
    const scripts = Object.keys(about.scripts ?? {});
    // npm builds a package with a `binding.gyp` though it has no script.
    const built = scripts.some((name) => /^(pre|post)?install$/.test(name)) || existsSync(join(folder, "binding.gyp"));
    return { name: String(about.name), version: String(about.version), built };
  } catch {
    return null;
  }
}
