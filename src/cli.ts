#!/usr/bin/env node
import type { Adapter } from "./adapter.ts";
import { nodeTest } from "./adapters/node.ts";
import { type Ended, endAs, runChild } from "./child.ts";
import { type Options, run, runVariable } from "./run.ts";
import { say, version } from "./tool.ts";
import { mayReuse, why } from "./why.ts";

const help = `still-green [--allow-empty] [--fresh "<why>"] [--reuse-only] [--] <test command>
still-green why <test command>

Runs the command unchanged and keeps one record of the run.
With a still-green.json, a command that passed on the same inputs is not run again.
why says whether it would run, and why. It runs nothing.

  --allow-empty   exit 0 although nothing matched the files or names you typed (else 126)
  --fresh         run although a pass holds, and record the reason
  --reuse-only    exit 0 when a pass holds, else 75; runs nothing
  --help, --version

STILL_GREEN=off       run the command and nothing else
STILL_GREEN_DIR=dir   keep the records there
`;

/** The first adapter that knows the command wins. */
const adapters: Adapter[] = [nodeTest];

/** Words of our own in place of a test command. Each takes the words after it and answers with an exit code. */
const commands: Record<string, (words: string[]) => number | Promise<number>> = {
  why: (words) => {
    const { options, argv, wrong } = read(words);
    return wrong === null ? print(why(here(argv), options, adapters)) : misused(wrong);
  },
  "--help": () => print(help),
  "--version": () => print(`${version()}\n`),
};

function print(text: string): number {
  process.stdout.write(text);
  return 0;
}

function misused(wrong: string): number {
  say(`${wrong}\n\n${help}`);
  return 2;
}

const here = (argv: string[]) => ({ argv, cwd: process.cwd(), env: process.env });

/** Our options stand before the command. The first word that is no option, or `--`, begins it. */
function read(words: string[]) {
  const options: Options = { allowEmpty: false, fresh: null };
  let reuseOnly = false;
  let at = 0;
  let wrong: string | null = null;
  for (; words[at]?.startsWith("-"); at++) {
    if (words[at] === "--") {
      at++;
      break;
    }
    const [name, value] = words[at]?.split(/=(.*)/s, 2) ?? [];
    if (words[at] === "--allow-empty") options.allowEmpty = true;
    else if (words[at] === "--reuse-only") reuseOnly = true;
    else if (name === "--fresh") {
      const next = words[at + 1] ?? "";
      options.fresh = value ?? (next.startsWith("-") ? "" : next);
      if (value === undefined && options.fresh !== "") at++;
      if (options.fresh.trim() === "") wrong ??= "--fresh wants the reason";
    } else wrong ??= `unknown option ${words[at]}`;
  }
  const argv = words.slice(at);
  if (argv.length === 0) wrong ??= "no test command";
  return { options, reuseOnly, argv, wrong };
}

async function main(words: string[]): Promise<void> {
  const own = Object.hasOwn(commands, words[0] ?? "") ? commands[words[0] ?? ""] : undefined;
  if (own) {
    process.exitCode = await own(words.slice(1));
    return;
  }
  const { options, reuseOnly, argv, wrong } = read(words);
  const command = here(argv);
  const plain = process.env.STILL_GREEN === "off" || process.env[runVariable];
  // Before everything else: whoever asks this must never get a run, nor any code but these two.
  if (reuseOnly) {
    process.exitCode = 75;
    if (wrong !== null) say(wrong);
    else if (!plain && mayReuse(command, options, adapters)) process.exitCode = 0;
    return;
  }
  if (wrong !== null) {
    process.exitCode = misused(wrong);
    return;
  }
  const ended: Ended = plain ? await runChild(command) : await run(command, options, adapters);
  if (ended.notStarted !== null) say(`cannot start ${ended.notStarted}`);
  endAs(ended);
}

await main(process.argv.slice(2));
