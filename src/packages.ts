import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { leaves, within } from "./tree.ts";

/** What a package manager writes of its own work. It tells two commits of one version apart. */
const lists = [".package-lock.json", ".yarn-integrity", ".yarn-state.yml", "lock.yaml"];

/**
 * Name and version of every installed package, nested ones too, in the checkout's `node_modules` folders and in those
 * Node searches above it. A file changed by hand inside a package is not seen.
 */
export function readPackages(root: string, modules: string[]): { digest: string; faults: string[] } {
  const faults: string[] = [];
  const hash = createHash("sha256");
  const add = (...line: string[]) => hash.update(`${JSON.stringify(line)}\n`);

  const visit = (folder: string, label: string, home: string): void => {
    for (const name of readdirSync(folder).sort()) {
      const [path, shown] = [join(folder, name), `${label}/${name}`];
      if (lists.includes(name)) add(shown, readFileSync(path, "utf8"));
      else if (/^(@.*|\.pnpm|\.bun)$/.test(name) && !isLink(path)) visit(path, shown, home);
      else if (!name.startsWith(".")) read(path, shown, home);
    }
  };
  const read = (path: string, label: string, home: string): void => {
    if (isLink(path)) {
      // A workspace lies in the checkout, where git's tree has it.
      if (leaves(root, path) && leaves(home, path)) faults.push(`link ${label} leaves the checkout`);
      add(label, "link", readlinkSync(path));
      return;
    }
    add(label, ...manifest(path));
    if (existsSync(join(path, "node_modules"))) visit(join(path, "node_modules"), `${label}/node_modules`, home);
  };

  const above: string[] = [join(homedir(), ".node_modules"), join(homedir(), ".node_libraries")];
  for (let folder = root; dirname(folder) !== folder; folder = dirname(folder))
    above.push(join(dirname(folder), "node_modules"));
  for (const folder of [...modules, ...above.filter((path) => existsSync(path))]) {
    const label = within(root, folder) ? relative(root, folder).split(sep).join("/") : "(above)";
    if (!isLink(folder)) visit(folder, label, folder);
    else if (leaves(root, folder)) faults.push(`link ${label} leaves the checkout`);
  }
  return { digest: hash.digest("hex"), faults };
}

const isLink = (path: string) => lstatSync(path).isSymbolicLink();

function manifest(folder: string): string[] {
  try {
    const { name, version } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Record<string, unknown>;
    return [String(name), String(version)];
  } catch {
    return ["no package"];
  }
}
