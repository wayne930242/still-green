import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { isatty } from "node:tty";
import { type Adapter, hidden, nameOnly, type Plan, scratchFile, shown, type Word } from "../adapter.ts";
import type { Command } from "../child.ts";
import { which } from "../which.ts";

/** Node's options that take their value as the next word when there is no `=`. */
const valued = new Set(
  `--allow-fs-read --allow-fs-write --conditions -C --cpu-prof-dir --cpu-prof-interval --cpu-prof-name --diagnostic-dir
  --disable-proto --disable-warning --dns-result-order --env-file --env-file-if-exists --experimental-config-file
  --experimental-loader --experimental-test-isolation --experimental-test-tag-filter --heap-prof-dir
  --heap-prof-interval --heap-prof-name --icu-data-dir --import --input-type --loader --localstorage-file
  --max-http-header-size --openssl-config --redirect-warnings --report-dir --report-directory --report-filename
  --report-signal --require -r --secure-heap --secure-heap-min --test-concurrency --test-coverage-branches
  --test-coverage-exclude --test-coverage-functions --test-coverage-include --test-coverage-lines --test-global-setup
  --test-isolation --test-name-pattern --test-random-seed --test-reporter --test-reporter-destination
  --test-rerun-failures --test-shard --test-skip-pattern --test-timeout --title --tls-cipher-list --tls-keylog
  --trace-event-categories --trace-event-file-pattern --unhandled-rejections --v8-pool-size --watch-kill-signal
  --watch-path`.split(/\s+/),
);

/** Reporters for people. They change nothing about the run, so they are no part of what was tested. */
const human = ["spec", "dot", "tap"];

interface Option {
  name: string;
  value: string | null;
  word: string;
}

/** `node --test`, and Node options before it. */
export const nodeTest: Adapter = (command) => {
  const [program = "", ...words] = command.argv;
  if (!/^node(\.exe)?$/i.test(basename(program))) return null;
  const typed = split(words);
  const { options, rest } = typed;
  if (!options.some((option) => option.name === "--test")) return null;

  const inherited = split((command.env.NODE_OPTIONS ?? "").split(/\s+/).filter(Boolean));
  const last = (name: string) => options.findLast((option) => option.name === name)?.value ?? null;
  const shard = last("--test-shard");
  const names = options.some((option) => option.name === "--test-name-pattern");
  // In one process for all files, a file whose tests are all filtered out looks like one that is not there.
  const filtered = options.some(({ name }) =>
    /^--(test-skip-pattern|test-only|experimental-test-tag-filter)$/.test(name),
  );
  const unseen = filtered && options.some(({ name, value }) => name.endsWith("-test-isolation") && value === "none");
  const plan: Plan = {
    runner: "node-test",
    argv: command.argv,
    reports: false,
    watch: [...inherited.options, ...options].some(
      (option) => option.name === "--watch" || option.name === "--watch-path",
    ),
    args: recorded(options),
    select: selection(typed, command.cwd),
    shard,
    workers: Number(last("--test-concurrency")) || null,
    // One shard may well hold none of the chosen tests.
    typed: { files: shard === null && rest.length > 0 && !unseen, names: shard === null && names },
  };
  const ours = plan.watch ? null : reporters(command, program, inherited, typed);
  return ours === null ? plan : { ...plan, reports: true, argv: [program, ...ours, ...words] };
};

/**
 * The file patterns of a `node --test` command, which end it, for a caller that names files in their place.
 * `doubt` says why that cannot be done safely. null for another command.
 */
export function testPatterns({ argv: [program = "", ...words], env }: Command) {
  if (!/^node(\.exe)?$/i.test(basename(program))) return null;
  const typed = split(words);
  if (!typed.options.some((option) => option.name === "--test")) return null;
  const inherited = split((env.NODE_OPTIONS ?? "").split(/\s+/).filter(Boolean));
  const names = [...inherited.options, ...typed.options].map((option) => option.name);
  const config = names.some((name) => /^--experimental-(default-)?config-file$/.test(name));
  let doubt: string | null = null;
  if (misread(typed)) doubt = "an option still-green does not know stands before the files";
  else if (typed.rest.some((word) => word.startsWith("-"))) doubt = "an option stands among the files";
  else if (config && typed.rest.length === 0) doubt = "a Node config file may say which files are tests";
  /** What changes which endings Node takes for tests. */
  const flags = typed.options.map((option) => option.word).filter((word) => /-(strip|transform)-types$/.test(word));
  return { patterns: typed.rest, flags, doubt };
}

interface Split {
  options: Option[];
  rest: string[];
}

/** Splits at the first word that is no option, as Node does. */
export function split(words: string[]): Split {
  const options: Option[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    if (word === "--") return { options, rest: words.slice(i + 1) };
    if (!word.startsWith("-") || word === "-") return { options, rest: words.slice(i) };
    const at = word.startsWith("--") ? word.indexOf("=") : -1;
    const name = (at < 0 ? word : word.slice(0, at)).replaceAll("_", "-");
    if (at < 0 && valued.has(name)) {
      const value = words[++i] ?? "";
      options.push({ name, value, word: `${name}=${value}` });
    } else {
      options.push({ name, value: at < 0 ? null : word.slice(at + 1), word });
    }
  }
  return { options, rest: [] };
}

/** Whether the first word of the rest may be the value of an option we do not know. */
function misread({ options }: Split): boolean {
  const last = options.at(-1);
  if (last === undefined || last.value !== null) return false;
  const { name } = last;
  return !(name === "--test" || name.startsWith("--test-") || process.allowedNodeEnvironmentFlags.has(name));
}

/**
 * The words that add our reporter and keep what the caller sees. Node pairs reporters with destinations by position
 * and drops its default as soon as one reporter is named. `null` when that cannot be done without a difference.
 */
function reporters(command: Command, program: string, inherited: Split, typed: Split): string[] | null {
  // A config file may name reporters too, and under Node's permissions ours could neither be read nor write.
  const closed = /^--(experimental-(default-)?config-file|(experimental-)?permission)$/;
  if ([...inherited.options, ...typed.options].some(({ name }) => closed.test(name))) return null;
  // So may a word that stands behind an option we do not know.
  const unread = [...inherited.rest, ...(misread(typed) ? typed.rest : [])];
  if (unread.some((word) => word.startsWith("--test-reporter"))) return null;
  const version = versionOf(program, command);
  if (version === null || version < 22) return null;

  const count = ({ options }: Split, name: string) => options.filter((option) => option.name === name).length;
  // Node puts what stands in NODE_OPTIONS before our words, and what the caller typed comes behind them.
  const [namedBefore, namedAfter] = [count(inherited, "--test-reporter"), count(typed, "--test-reporter")];
  const placedBefore = count(inherited, "--test-reporter-destination");
  const placedAfter = count(typed, "--test-reporter-destination");

  // Ours prints nothing. Sent to stderr it would make Node colour the test processes whenever that is a terminal, and
  // Node cannot flush a null device on every system.
  const [ours, silent] = [`--test-reporter=${reporterUrl()}`, `--test-reporter-destination=${scratchFile}`];
  const theirs = "--test-reporter-destination=stdout";
  if (placedBefore + placedAfter === 0) {
    const usual = isatty(1) || version >= 23 ? "spec" : "tap";
    if (namedBefore + namedAfter === 0) return [`--test-reporter=${usual}`, theirs, ours, silent];
    if (namedBefore + namedAfter === 1) return namedBefore === 1 ? [ours, theirs, silent] : [ours, silent, theirs];
  }
  return namedBefore === placedBefore && namedAfter === placedAfter ? [ours, silent] : null;
}

function reporterUrl(): string {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return new URL(`../reporters/node.${extension}`, import.meta.url).href;
}

/** The major version of the Node that will run, which may be another one than ours. */
function versionOf(program: string, command: Command): number | null {
  const major = (version: string) => Number(/^v(\d+)\./.exec(version)?.[1] ?? 0) || null;
  const { cwd, env } = command;
  const file = which(program, { cwd, env });
  if (file !== null && realpathSync(file) === realpathSync(process.execPath)) return major(process.version);
  const asked = spawnSync(program, ["--version"], { cwd, env, encoding: "utf8", timeout: 5000 });
  return major(asked.stdout ?? "");
}

function recorded(options: Option[]): Word[] {
  const skip = new Set(["--test", "--test-shard"]);
  const destinations = options.filter((option) => option.name === "--test-reporter-destination");
  if (destinations.every((option) => option.value === "stdout" || option.value === "stderr")) {
    skip.add("--test-reporter-destination");
    if (options.every((option) => option.name !== "--test-reporter" || human.includes(option.value ?? ""))) {
      skip.add("--test-reporter");
    }
  }
  return options
    .filter((option) => !skip.has(option.name))
    .map((option) => (valued.has(option.name) ? shown(option.word) : nameOnly(option.word)));
}

/** The files, sorted. Words that may belong to an option we do not know are hidden. */
function selection(typed: Split, cwd: string): Word[] {
  let doubt = misread(typed);
  const words = typed.rest.map((word) => {
    if (word.startsWith("-")) {
      doubt = true;
      return nameOnly(word);
    }
    const show = !doubt || existsSync(resolve(cwd, word));
    doubt = false;
    return show ? shown(word) : hidden(word);
  });
  return words.sort((a, b) => (a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0));
}
