import { spawnSync } from "node:child_process";
import { posix, relative, resolve, sep } from "node:path";
import { testPatterns } from "./adapters/node.ts";
import type { Command } from "./child.ts";
import { type Config, findProject } from "./config.ts";

/** A test file is large when a glob of the config matches it or a folder it is in; every other file is small. */
export function tierOf(path: string, config: Config | null): "small" | "large" {
  const globs = (config?.tiers?.large?.files ?? []).map((glob) => posix.normalize(glob).replace(/\/+$/, ""));
  const steps = path.split("/");
  const places = steps.map((_, at) => steps.slice(0, at + 1).join("/"));
  const holds = (glob: string) => glob === "." || places.some((place) => posix.matchesGlob(place, glob));
  return globs.some(holds) ? "large" : "small";
}

export const tierNames = ["small", "large", "all"] as const;
export type TierName = (typeof tierNames)[number];

/** What `--tier` makes of a command. */
export interface Choice {
  /** The tier the command is narrowed to; null when the whole command has to run. */
  tier: TierName | null;
  /** The command's words, or ones that end in them, with the tier's files in place of its patterns. */
  narrow: (argv: string[]) => string[];
}

const whole = (tier: TierName | null): Choice => ({ tier, narrow: (argv) => argv });

/**
 * The choice, or the exit code when nothing is to run: 2 for a command that is not `node --test`, 126 for a tier
 * without a file (0 with `allowEmpty`). Whenever the tier's files cannot be told for certain, the whole command runs.
 */
export function chooseTier(
  command: Command,
  tier: TierName,
  allowEmpty: boolean,
  say: (text: string) => void,
): Choice | number {
  const typed = testPatterns(command);
  if (typed === null) {
    say("--tier selects for node --test only, so nothing runs");
    return 2;
  }
  const doubt = (why: string) => {
    if (tier !== "all") say(`--tier ${tier}: ${why}, so the whole command runs`);
    return whole(tier === "all" ? tier : null);
  };
  if (typed.doubt !== null) return doubt(typed.doubt);
  try {
    const { root, config } = findProject(command.cwd);
    const all = filesOf(command, typed.flags, typed.patterns);
    // A pattern that is a plain word and no file may be the value of an option.
    const stray = typed.patterns.find(
      (word) => !/[*?[{(]/.test(word) && !all.some((file) => same(file, word, command)),
    );
    // With nothing found at all, what the runner says of the patterns is the answer.
    if (all.length === 0 && typed.patterns.length > 0) return whole(tier);
    if (stray !== undefined) return doubt(`${stray} is no file`);

    const path = (file: string) => relative(root, resolve(command.cwd, file)).split(sep).join("/");
    const chosen = tier === "all" ? all : all.filter((file) => tierOf(path(file), config) === tier);
    if (chosen.length === 0) {
      say(`no file is in tier ${tier}${allowEmpty ? "" : ". Exit 126; --allow-empty keeps 0"}`);
      return allowEmpty ? 0 : 126;
    }
    if (chosen.length === all.length) return whole(tier);

    // Node reads each word as a pattern, so a name has to stand for itself alone.
    const files = chosen.map((file) => (file.startsWith("-") ? `./${file}` : file).replace(/[[*?(]/g, "[$&]"));
    const again = filesOf(command, typed.flags, files);
    const found = new Set(again.map((file) => resolve(command.cwd, file)));
    if (again.length !== chosen.length || !chosen.every((file) => found.has(resolve(command.cwd, file))))
      return doubt("the files cannot be named one by one");
    // Windows starts no command line of more than 32,767 characters.
    if (process.platform === "win32" && files.join(" ").length > 30_000)
      return doubt("the files are too many to name on Windows");
    return { tier, narrow: (argv) => [...argv.slice(0, argv.length - typed.patterns.length), ...files] };
  } catch (error) {
    return doubt(error instanceof Error ? error.message : String(error));
  }
}

const same = (file: string, word: string, { cwd }: Command) => resolve(cwd, file) === resolve(cwd, word);

/** Runs inside the Node of the command, so that patterns mean what they mean to its test runner. */
const resolver = `
const { globSync, readFileSync, statSync } = require("node:fs");
const [major, minor] = process.versions.node.split(".").map(Number);
if (!(major >= 24 || (major === 22 && minor >= 19))) throw new Error("Node " + process.versions.node + " is not 22.19+ or 24+");
let patterns = JSON.parse(readFileSync(0, "utf8"));
if (patterns.length === 0) {
  const endings = process.features.typescript ? "js,mjs,cjs,ts,mts,cts" : "js,mjs,cjs";
  patterns = ["**/{test,test/**/*,test-*,*[._-]test}.{" + endings + "}"];
}
const files = globSync(patterns, { exclude: (name) => name === "node_modules" });
const odd = files.find((file) => !statSync(file, { throwIfNoEntry: false })?.isFile());
process.stdout.write("\\n" + JSON.stringify(odd === undefined ? { files } : { odd }));
`;

/** The files the patterns stand for, as `node --test` finds them. */
function filesOf({ argv: [program = ""], cwd, env }: Command, flags: string[], patterns: string[]): string[] {
  const asked = spawnSync(program, [...flags, "-e", resolver], {
    cwd,
    env,
    input: JSON.stringify(patterns),
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (asked.status !== 0) {
    const why = asked.error?.message ?? /^\w*Error: (.*)$/m.exec(asked.stderr)?.[1] ?? `ended ${asked.status}`;
    throw new Error(`the test files cannot be listed (${why})`);
  }
  const answer = JSON.parse(asked.stdout.slice(asked.stdout.lastIndexOf("\n") + 1)) as {
    files?: string[];
    odd?: string;
  };
  if (answer.files === undefined) throw new Error(`${answer.odd} is no file`);
  return answer.files;
}
