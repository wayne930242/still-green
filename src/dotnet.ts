import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Command } from "./child.ts";
import type { Ignored } from "./ignored.ts";
import { harmless, strays, withoutComments } from "./msbuild.ts";
import { type Checkout, within } from "./tree.ts";

/** What decides how .NET tests end beside the files of the checkout. */
export interface Build {
  /** The SDK, the runtimes, and files of the user and the machine that a build or a test reads. For the key only. */
  outside: string;
  /**
   * What lies in `bin` and `obj`, by folder, and the packages the projects were built with. The run makes these itself,
   * so they are no input: a pass holds as long as they are as it left them.
   */
  state: Record<string, string>;
  /** Whether a file is among them. */
  holds: (file: string) => boolean;
  /** A file in a `bin` that the tests wrote and not the build, or null. */
  written: (tests: Tested[]) => string | null;
  /** An assembly of the checkout's own beside the tests that was not built where its project lies, or null. */
  elsewhere: (tests: Tested[]) => string | null;
  /** A file of the checkout that MSBuild takes for older than what it built, though it is younger, or null. */
  passedOver: () => string | null;
  faults: string[];
}

/** The folder of a test assembly, and when its tests began. */
export interface Tested {
  folder: string;
  began: number;
}

/** Variables that make a build or a run give more than an answer, or load what still-green does not know. */
const asking =
  /^(VSTest(?!_)\w+|CollectCoverage|(DOTNET|COMPlus)_(\w*EventPipe\w*|STARTUP_HOOKS)|COR(ECLR)?_(ENABLE_PROFILING|PROFILER\w*))$/i;

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** The folder and the project file whose `bin` or `obj` a path is or lies in, or null. */
export function projectFolder(path: string): { folder: string; project: string } | null {
  for (let at = path; dirname(at) !== at; at = dirname(at)) {
    if (!/^(bin|obj)$/.test(basename(at))) continue;
    const folder = dirname(at);
    const project = names(folder).find((name) => /\.\w+proj$/i.test(name));
    if (project !== undefined) return { folder, project: join(folder, project) };
  }
  return null;
}

export function readBuild(command: Command, checkout: Checkout, { builds, spare, read }: Ignored): Build {
  const { root } = checkout;
  const show = (path: string) => relative(root, path).split(sep).join("/") || ".";
  const faults: string[] = [];
  const state: Record<string, string> = {};
  const built: { path: string; stat: Stats }[] = [];

  const holds = (file: string) => builds.some((path) => within(path, file));
  const inputs = read.filter((file) => !holds(file));

  /** Every file below a path, by size and times: a changed one has another time of change, whoever changed it. */
  const list = (path: string): string[] => {
    const stat = lstatSync(path);
    if (stat.isDirectory()) return names(path).flatMap((name) => list(join(path, name)));
    // Whatever the config calls it, an assembly is what the tests run.
    if (!/\.(dll|exe)$/i.test(path) && spare.some((output) => within(output, path))) return [];
    built.push({ path, stat });
    const target = stat.isSymbolicLink() ? readlinkSync(path) : null;
    return [JSON.stringify([show(path), stat.size, stat.mtimeMs, stat.ctimeMs, target])];
  };
  // A folder counts from where files lie in it, so the build of another configuration beside it is another folder.
  const visit = (path: string): void => {
    if (!lstatSync(path).isDirectory()) {
      state[show(path)] = digest(list(path).join("\n")).slice(0, 12);
      return;
    }
    const folders: string[] = [];
    const files: string[] = [];
    for (const name of names(path)) (isFolder(join(path, name)) ? folders : files).push(join(path, name));
    const whole = files.length > 0 && basename(path) !== "obj";
    if (files.length > 0)
      state[show(path)] = digest((whole ? list(path) : files.flatMap(list)).join("\n")).slice(0, 12);
    if (!whole) folders.forEach(visit);
  };
  builds.forEach(visit);

  const packages = new Set<string>();
  for (const { path } of built) {
    if (basename(path) !== "project.assets.json") continue;
    const about = readAssets(path);
    if (about === null) faults.push(`${show(path)} cannot be read`);
    else {
      // NuGet writes the hash of a package beside it, so one of the same version with other content is another one.
      for (const each of about.packages) packages.add(join(each, ".nupkg.metadata"));
      for (const each of about.settings) packages.add(each);
      for (const name of about.floating) faults.push(`the version of the package ${name} floats`);
      for (const project of about.projects)
        if (!within(root, project)) faults.push(`the project ${project} lies outside the checkout`);
    }
  }
  // The first run has no such list before it, so these count with the build and not in the key.
  const contents = [...packages].sort().map((path) => [path, contentOf(path)]);
  if (contents.length > 0) state.packages = digest(JSON.stringify(contents)).slice(0, 12);

  const named = new Set([...checkout.files.keys(), ...checkout.inner, ...inputs.map(show)]);
  const files = [...named].filter((file) => /\.(\w*proj|props|targets|slnx?|rsp)$/i.test(file));
  const settings = new Set<string>();
  const secrets: string[] = [];
  const homes = files.filter((file) => /proj$/i.test(file)).map((file) => dirname(join(root, file)));
  for (const file of files) {
    const text = withoutComments(contentOf(join(root, file)) ?? "");
    if (/\.rsp$/i.test(file)) {
      // Of these MSBuild takes words that nobody typed. A build that is up to date does not see a property among them.
      if (!/^(Directory\.Build|MSBuild)\.rsp$/i.test(basename(file))) continue;
      const words = text.replace(/^\s*#.*$/gm, "").split(/\s+/);
      const word = words.find((each) => each !== "" && !harmless.test(each));
      if (word !== undefined) faults.push(`${file} sets ${word.split("=", 1)[0]}`);
      continue;
    }
    const folder = dirname(join(root, file));
    const why = strays(file, text, { folder, homes: /proj$|\.slnx?$/i.test(file) ? [] : homes, root }, command.env);
    if (why !== null) faults.push(`${file} ${why}`);
    if (/<(VSTest(Collect|Blame\w*|Diag|NoBuild)|CollectCoverage)\b[^>]*>\s*(?!false)[^<\s]/i.test(text))
      faults.push(`${file} asks for more than an answer`);
    for (const [, id = ""] of text.matchAll(/<UserSecretsId>([^<]+)</gi)) secrets.push(id.trim());
  }
  for (const name of Object.keys(command.env))
    if (asking.test(name)) faults.push(`the variable ${name} asks for a run`);
  for (let folder = dirname(root); ; folder = dirname(folder)) {
    for (const name of names(folder)) {
      if (/^Directory\.(Build\.(props|targets|rsp)|Packages\.props|Solution\.(props|targets))$/i.test(name))
        faults.push(`${join(folder, name)} lies outside the checkout`);
      else if (/^(global\.json|nuget\.config|\.editorconfig|\.globalconfig)$/i.test(name))
        settings.add(join(folder, name));
    }
    if (dirname(folder) === folder) break;
  }
  for (const file of [...ofUser(command.env), ...secrets.flatMap((id) => secretsOf(id, command.env))])
    settings.add(file);

  const [program = "dotnet"] = command.argv;
  const { cwd, env } = command;
  const versions = ["--version", "--list-runtimes"].map((word) => {
    const asked = spawnSync(program, [word], { cwd, env, encoding: "utf8", timeout: 20_000 });
    if (asked.status !== 0) throw new Error(`${program} ${word} ended ${asked.status ?? asked.error?.message}`);
    return asked.stdout;
  });
  const outside = digest(JSON.stringify([versions, [...settings].sort().map((file) => [file, contentOf(file)])]));

  const written = (tests: Tested[]) => {
    const times = tests.map(({ began }) => began);
    const [first, last] = [Math.min(...times), Math.max(...times)];
    // In a solution a later project is built after the tests of an earlier one. MSBuild lists what it put there.
    const listed = built.filter(({ path }) => path.endsWith(".FileListAbsolute.txt"));
    const made = new Set(listed.flatMap(({ path }) => (contentOf(path) ?? "").split(/\r?\n/)));
    const late = built.find(({ path, stat }) => {
      if (!/(^|\/)bin\//.test(show(path)) || stat.ctimeMs < first) return false;
      const own = tests.some(({ folder, began }) => within(folder, path) && stat.ctimeMs >= began);
      return own || stat.ctimeMs >= last || !made.has(path);
    });
    return late?.path ?? null;
  };
  const elsewhere = (tests: Tested[]) => {
    // By name, the projects that build it.
    const own = new Map<string, string[]>();
    for (const { path } of built) {
      if (!/(^|\/)obj\/(?!(.*\/)?ref(int)?\/).*(?<!\.resources)\.dll$/i.test(show(path))) continue;
      const home = projectFolder(path);
      if (home !== null) own.set(basename(path), [...(own.get(basename(path)) ?? []), home.folder]);
    }
    for (const folder of new Set(tests.map((test) => test.folder))) {
      for (const name of names(folder)) {
        const homes = own.get(name);
        if (homes === undefined) continue;
        const symbols = symbolsOf(join(folder, name));
        const from = symbols !== null && isAbsolute(symbols) ? dirname(symbols) : null;
        const place = from !== null && existsSync(from) ? realpathSync.native(from) : from;
        if (place === null || !homes.some((home) => within(home, place))) return show(join(folder, name));
      }
    }
    return null;
  };
  const passedOver = () => {
    // MSBuild builds again what has an older time than its source. A file moved into place, or one whose time was put
    // back, keeps an old time, and so the build may be of the file before it.
    const places = new Set<string>();
    for (const file of [...[...checkout.files.keys(), ...checkout.inner].map((name) => join(root, name)), ...inputs]) {
      // An input may lie outside the checkout.
      if (!within(root, file)) places.add(file);
      else for (let at = file; at !== root && !places.has(at); at = dirname(at)) places.add(at);
    }
    const sources = [...places].flatMap((place) => {
      const stat = lstatSync(place, { throwIfNoEntry: false });
      return stat ? [{ place, stat }] : [];
    });
    const byChange = (a: { stat: Stats }, b: { stat: Stats }) => a.stat.ctimeMs - b.stat.ctimeMs;
    const made = [...built].sort(byChange);
    let [at, newest] = [0, Number.NEGATIVE_INFINITY];
    for (const { place, stat } of sources.sort(byChange)) {
      // Of what was built before this source came, the newest time.
      for (; (made[at]?.stat.ctimeMs ?? Number.POSITIVE_INFINITY) < stat.ctimeMs; at++)
        newest = Math.max(newest, made[at]?.stat.mtimeMs ?? newest);
      if (stat.mtimeMs <= newest) return show(place);
    }
    return null;
  };
  return { outside, state, holds, written, elsewhere, passedOver, faults };
}

/** What differs between the build a pass left and the one there is now, or null. What came to it elsewhere says nothing. */
export function rebuilt(before: Record<string, string> | undefined, now: Record<string, string>): string | null {
  if (before === undefined) return "its build is not known";
  const changed = Object.keys(before).find((folder) => before[folder] !== now[folder]);
  if (changed === undefined) return null;
  return changed === "packages" ? "the NuGet packages or settings changed" : `${changed} changed`;
}

/** Where the build of an assembly put its symbols. The compiler writes the full path into the assembly itself. */
function symbolsOf(assembly: string): string | null {
  const bytes = readFileSync(assembly);
  for (let at = bytes.indexOf("RSDS"); at >= 0; at = bytes.indexOf("RSDS", at + 4)) {
    // The id of the build and its age stand between the two.
    const path = bytes.toString("utf8", at + 24, bytes.indexOf(0, at + 24));
    if (/\.pdb$/i.test(path)) return path;
  }
  return null;
}

const isFolder = (path: string) => lstatSync(path).isDirectory();

function names(folder: string): string[] {
  try {
    return readdirSync(folder).sort();
  } catch {
    return [];
  }
}

function contentOf(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

interface Assets {
  libraries?: Record<string, { type?: string; path?: string }>;
  packageFolders?: Record<string, unknown>;
  project?: {
    restore?: {
      configFilePaths?: string[];
      frameworks?: Record<string, { projectReferences?: Record<string, unknown> }>;
    };
    frameworks?: Record<string, { dependencies?: Record<string, { version?: string }> }>;
  };
}

/** What a restore found: NuGet's own account of it. */
function readAssets(file: string) {
  try {
    const { libraries = {}, packageFolders = {}, project = {} } = JSON.parse(readFileSync(file, "utf8")) as Assets;
    const folders = Object.keys(packageFolders);
    const paths = Object.values(libraries).flatMap(({ type, path }) => (type === "package" && path ? [path] : []));
    const wanted = Object.values(project.frameworks ?? {}).flatMap(({ dependencies }) =>
      Object.entries(dependencies ?? {}),
    );
    return {
      packages: paths.map((path) => join(folders.find((folder) => existsSync(join(folder, path))) ?? "", path)),
      settings: project.restore?.configFilePaths ?? [],
      floating: wanted.filter(([, { version }]) => version?.includes("*")).map(([name]) => name),
      projects: Object.values(project.restore?.frameworks ?? {}).flatMap(({ projectReferences }) =>
        Object.keys(projectReferences ?? {}),
      ),
    };
  } catch {
    return null;
  }
}

/** NuGet's settings of the user and the machine, and the files MSBuild adds to every project of the user. */
function ofUser(env: NodeJS.ProcessEnv): string[] {
  const windows = process.platform === "win32";
  const data = windows
    ? [env.LOCALAPPDATA ?? ""]
    : [env.XDG_DATA_HOME ?? "", join(homedir(), ".local", "share"), join(homedir(), "Library", "Application Support")];
  const extensions = data
    .filter(Boolean)
    .map((folder) => join(folder, "Microsoft", "MSBuild"))
    .flatMap((folder) => (existsSync(folder) ? readdirSync(folder, { recursive: true, withFileTypes: true }) : []))
    .flatMap((entry) => (entry.isFile() ? [join(entry.parentPath, entry.name)] : []));
  const folders = windows
    ? [join(env.APPDATA ?? "", "NuGet"), join(env["ProgramFiles(x86)"] ?? "", "NuGet", "Config")]
    : [
        ...[join(homedir(), ".nuget", "NuGet"), join(homedir(), ".config", "NuGet")],
        ...["/etc/opt/NuGet/Config", "/Library/Application Support/NuGet/Config"],
      ];
  const nuget = folders
    .flatMap((folder) => [folder, join(folder, "config")])
    .flatMap((folder) => names(folder).map((name) => join(folder, name)))
    .filter((file) => /\.config$/i.test(file) && !isFolder(file));
  return [...nuget, ...extensions];
}

/** What `dotnet user-secrets` keeps for a project. */
const secretsOf = (id: string, env: NodeJS.ProcessEnv) => [
  process.platform === "win32"
    ? join(env.APPDATA ?? "", "Microsoft", "UserSecrets", id, "secrets.json")
    : join(homedir(), ".microsoft", "usersecrets", id, "secrets.json"),
];
