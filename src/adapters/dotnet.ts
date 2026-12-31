import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Adapter, type Plan, scratchFile, shown, type Word } from "../adapter.ts";
import type { Command } from "../child.ts";
import { readResults, traceSettings } from "../reporters/dotnet.ts";
import { other } from "./other.ts";

/** The short names of `dotnet test`, SDK 8. */
const short: Record<string, string> = {
  "-a": "--arch",
  "-c": "--configuration",
  "-d": "--diag",
  "-e": "--environment",
  "-f": "--framework",
  "-l": "--logger",
  "-o": "--output",
  "-r": "--runtime",
  "-s": "--settings",
  "-v": "--verbosity",
};
/** Options with a value that a pass may hold for. They count in the key. */
const counted = new Set([
  ...["--arch", "--configuration", "--environment", "--filter", "--framework", "--logger", "--os", "--runtime"],
  ...["--settings", "--verbosity"],
]);
/** Those that name a place for more than an answer, or for other binaries than the build's own. */
const placed = new Set(["--artifacts-path", "--output", "--results-directory", "--test-adapter-path"]);
const switches = new Set(["--disable-build-servers", "--interactive", "--nologo"]);
/** They test what lies in bin, or build with the packages that lie in obj, whatever the sources say. */
const stale = new Set(["--no-build", "--no-restore"]);
/** MSBuild's own words that change how it works and not what it builds. */
const harmless = /^-{1,2}(m|maxcpucount|nr|nodereuse|nologo|tl|terminallogger|clp|consoleloggerparameters)(:.*)?$/i;
const property = /^-{1,2}(?:p|property):(.*)$/is;
/** Settings after `--` that say how the tests run. Any other one is not read. */
const setting =
  /^(RunConfiguration\.(MaxCpuCount|DisableParallelization|TestSessionTimeout|TreatNoTestsAsError|TestCaseFilter)|(xUnit|NUnit|MSTest)\.\w+)=/i;
/** What makes `dotnet test` start Microsoft.Testing.Platform in place of VSTest. */
const otherPlatform =
  /TestingPlatformDotnetTestSupport|UseMicrosoftTestingPlatformRunner|Enable(MSTest|NUnit)Runner|Sdk="MSTest\.Sdk/i;
/** Settings that bring loggers or collectors of their own, which ours could push aside. */
const crowded = /<(Logger|DataCollector)\s|<ResultsDirectory>/i;

/** `dotnet test` with VSTest on SDK 8. Whatever cannot be read gives the exit code and the time only. */
export const dotnetTest: Adapter = (command) => {
  const [program = "", verb, ...words] = command.argv;
  if (!/^dotnet(\.exe)?$/i.test(basename(program)) || verb !== "test") return null;
  const bare: Plan = { ...other(command), runner: "dotnet-test" };
  const typed = read(words, command.cwd);
  if (typed === null) return bare;
  const projects = projectsOf(resolve(command.cwd, typed.target ?? "."));
  if (projects === null) return bare;
  const about = projects.flatMap(governing).join("\n");
  if (otherPlatform.test(about)) return bare;
  for (const file of [...typed.settings, ...settingsNamed(projects)]) {
    const text = file === null ? null : textOf(resolve(command.cwd, file));
    if (text === null || crowded.test(text)) return bare;
  }
  const version = sdkOf(command);
  if (!version?.startsWith("8.")) return bare;

  const { args, faults, loggers, split } = typed;
  const theirs = loggers.filter((logger) => !/^console($|;)/i.test(logger));
  const trx = theirs.some((logger) => /^(trx|logger:\/\/Microsoft\/TestPlatform\/TrxLogger\/v1)($|;)/i.test(logger));
  if (theirs.length > 0) faults.push("the logger asks for a run");
  // A collector's files would be copied beside a report of ours. The caller's own report has them already.
  if (typed.collects && !trx) return bare;
  const mark = `still-green-${randomBytes(4).toString("hex")}`;
  // VSTest writes all reports of a run into one folder, and takes one logger of a kind.
  const own = theirs.length === 0 && typed.results === null;
  const places = own
    ? []
    : typed.results === null
      ? projects.map((file) => join(dirname(file), "TestResults"))
      : [resolve(command.cwd, typed.results)];
  const ours = trx
    ? []
    : [...(own ? ["--results-directory", scratchFile] : []), "--logger", `trx;LogFilePrefix=${mark}`];
  return {
    ...bare,
    reports: true,
    argv: [program, verb, ...ours, ...words],
    args,
    select: typed.target === null ? [] : [shown(typed.target)],
    workers: typed.workers,
    typed: { files: false, names: typed.names },
    version,
    ...(faults[0] === undefined ? {} : { fault: faults[0] }),
    dotnet: {
      hides: (line) => line.includes(mark) && /\.trx\s*$/.test(line.toString("latin1")),
      // A caller who traces the tests gets the trace asked for.
      trace: Object.keys(command.env).some((name) => /^(DOTNET|COMPlus)_\w*EventPipe/i.test(name))
        ? []
        : [...(split ? [] : ["--"]), ...traceSettings(scratchFile)],
      read: (printed, since, traced) =>
        readResults({ cwd: command.cwd, places: own ? [printed] : places, mark, trx, since, printed, traced }),
    },
  };
};

interface Typed {
  target: string | null;
  args: Word[];
  faults: string[];
  loggers: string[];
  /** Files of settings. */
  settings: string[];
  results: string | null;
  collects: boolean;
  names: boolean;
  workers: number | null;
  /** Settings follow behind `--`. */
  split: boolean;
}

/** null when a word may mean something else than we would think. */
function read(words: string[], cwd: string): Typed | null {
  const typed: Typed = {
    ...{ target: null, args: [], faults: [], loggers: [], settings: [], results: null },
    ...{ collects: false, names: false, workers: null, split: false },
  };
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    if (word === "--") {
      typed.split = true;
      const settings = words.slice(i + 1);
      if (!settings.every((each) => setting.test(each))) return null;
      if (settings.some((each) => /TestCaseFilter|\.Where=/i.test(each))) typed.names = true;
      typed.args.push(...settings.map(shown));
      return typed;
    }
    // MSBuild takes `/p:` for `-p:`. On POSIX a path may begin like this too.
    const msbuild = /^\/\w+(:|$)/.test(word) && kindOf(resolve(cwd, word)) === null ? `-${word.slice(1)}` : word;
    if (!msbuild.startsWith("-")) {
      // More than one is an error of MSBuild's, a file that is built already goes to VSTest, and `@file` holds words.
      if (typed.target !== null || /\.(dll|exe)$/i.test(word) || word.startsWith("@") || word === "") return null;
      typed.target = word;
      continue;
    }
    if (harmless.test(msbuild)) {
      if (/^-{1,2}m/i.test(msbuild)) typed.workers = Number(msbuild.split(":")[1]) || null;
      typed.args.push(shown(word));
      continue;
    }
    const [, assigned] = property.exec(msbuild) ?? [];
    if (assigned !== undefined) {
      // A build that is up to date by its files does not see another property, and so keeps the old binaries.
      if (/^Configuration=\w+$/i.test(assigned)) typed.args.push(shown(word));
      else {
        typed.args.push({ show: `-p:${assigned.split("=", 1)[0]}`, raw: word });
        typed.faults.push("an MSBuild property asks for a run");
      }
      continue;
    }
    const [, flag = "", given] = /^(--?[a-z-]+)(?:[=:](.*))?$/is.exec(word) ?? [];
    const name = short[flag] ?? flag;
    if (switches.has(name) || stale.has(name) || /^--blame(-crash(-collect-always)?|-hang)?$/.test(name)) {
      if (given !== undefined) return null;
      typed.args.push(shown(name));
      if (stale.has(name)) typed.faults.push(`${name} tests what an earlier build left`);
      if (name.startsWith("--blame")) {
        typed.faults.push(`${name} asks for a run`);
        typed.collects = true;
      }
      continue;
    }
    const reports = /^--(collect|diag|blame-(crash-dump-type|hang-dump-type|hang-timeout))$/.test(name);
    if (!counted.has(name) && !placed.has(name) && !reports) return null;
    const value = given ?? words[++i] ?? "";
    if (value === "" || (given === undefined && value.startsWith("-"))) return null;
    if (reports || placed.has(name)) typed.faults.push(`${name} asks for a run`);
    if (reports && name !== "--diag") typed.collects = true;
    if (name === "--artifacts-path" || name === "--test-adapter-path") return null;
    if (name === "--filter") typed.names = true;
    else if (name === "--logger") typed.loggers.push(value);
    else if (name === "--settings") typed.settings.push(value);
    else if (name === "--results-directory") typed.results = value;
    const secret = name === "--environment" || name === "--logger" || name === "--collect";
    // Of a variable the name may be seen, and of a logger its kind.
    typed.args.push(
      secret ? { show: `${name}=${value.split(/[=;]/, 1)[0]}`, raw: `${name}=${value}` } : shown(`${name}=${value}`),
    );
  }
  return typed;
}

const kindOf = (path: string) => {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat === undefined ? null : stat.isDirectory() ? "folder" : "file";
};

/** The project files a word stands for, or null when that cannot be told. */
function projectsOf(target: string): string[] | null {
  try {
    if (kindOf(target) === "folder") {
      const found = readdirSync(target).filter((name) => /\.(slnx?|\w+proj)$/i.test(name));
      return found.length === 1 ? projectsOf(join(target, found[0] ?? "")) : null;
    }
    if (/\.\w+proj$/i.test(target)) return kindOf(target) === null ? null : [target];
    const text = readFileSync(target, "utf8");
    const pattern = /\.sln$/i.test(target)
      ? /^\s*Project\("[^"]*"\)\s*=\s*"[^"]*",\s*"([^"]+proj)"/gim
      : /\.slnx$/i.test(target)
        ? /<Project\s[^>]*Path="([^"]+proj)"/gi
        : null;
    if (pattern === null) return null;
    return [...text.matchAll(pattern)].map(([, path = ""]) => resolve(dirname(target), path.replaceAll("\\", "/")));
  } catch {
    return null;
  }
}

/** The text of a project and of the files above it that MSBuild reads for it. */
function governing(project: string): string[] {
  const texts = [textOf(project) ?? ""];
  for (let folder = dirname(project); ; folder = dirname(folder)) {
    for (const name of ["Directory.Build.props", "Directory.Build.targets", "Directory.Packages.props"])
      texts.push(textOf(join(folder, name)) ?? "");
    if (dirname(folder) === folder) return texts;
  }
}

/** The files of settings that projects name for themselves; null for one whose path cannot be told. */
function settingsNamed(projects: string[]): (string | null)[] {
  return projects.flatMap((project) =>
    [
      ...governing(project)
        .join("\n")
        .matchAll(/<(?:RunSettingsFilePath|VSTestSetting)\b[^>]*>([^<]*)</gi),
    ].map(([, value = ""]) => {
      const path = value
        .trim()
        .replace(/\$\((MSBuildProjectDirectory|ProjectDir)\)/gi, `${dirname(project)}/`)
        .replaceAll("\\", "/");
      return path.includes("$(") ? null : resolve(dirname(project), path);
    }),
  );
}

function textOf(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** The SDK that will run, which a global.json may choose. Asking for it starts no test. */
function sdkOf({ argv: [program = ""], cwd, env }: Command): string | null {
  const asked = spawnSync(program, ["--version"], { cwd, env, encoding: "utf8", timeout: 20_000 });
  return /^\d+\.\d+\.\d+\S*$/m.exec(asked.stdout ?? "")?.[0] ?? null;
}
