#!/usr/bin/env node
import type { Adapter } from "./adapter.ts";
import { dotnetTest } from "./adapters/dotnet.ts";
import { nodeTest } from "./adapters/node.ts";
import { vitest } from "./adapters/vitest.ts";
import { type Ended, endAs, runChild } from "./child.ts";
import { report } from "./report.ts";
import { type Options, run, runVariable } from "./run.ts";
import { chooseTier, type TierName, tierNames } from "./tiers.ts";
import { say, version } from "./tool.ts";
import { mayReuse, why } from "./why.ts";

const help = `still-green [--allow-empty] [--tier small|large|all] [--fresh "<why>"] [--reuse-only] [--] <test command>
still-green why <test command>
still-green report [--json] [--since 7d] [DIR…]

Runs the command unchanged and keeps one record of the run.
With a still-green.json, a command that passed on the same inputs is not run again.
why says whether it would run, and why. It runs nothing.
report reads the records: slowest files, time per tier and the budget.

  --allow-empty   exit 0 although nothing matched the files or names you typed (else 126)
  --tier          run only those files of node --test that are in the tier
  --fresh         run although a pass holds, and record the reason
  --reuse-only    exit 0 when a pass holds, else 75; runs nothing
  --help, --version

STILL_GREEN=off       run the command and nothing else
STILL_GREEN=reuse-only  as --reuse-only, whatever the words are
STILL_GREEN_DIR=dir   keep the records there
`;

/** The first adapter that knows the command wins. */
const adapters: Adapter[] = [nodeTest, vitest, dotnetTest];

/** Words of our own in place of a test command. Each takes the words after it and answers with an exit code. */
const commands: Record<string, (words: string[]) => number | Promise<number>> = {
  why: (words) => {
    const { options, tier, argv, wrong } = read(words);
    if (wrong !== null) return misused(wrong);
    const chosen = choose(here(argv), tier, options);
    if (typeof chosen === "number") return print("nothing runs\n");
    return print(why(here(argv), { ...options, tier: chosen }, adapters));
  },
  report,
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

const choose = (command: ReturnType<typeof here>, tier: TierName | null, { allowEmpty }: Options) =>
  tier && chooseTier(command, tier, allowEmpty, say);

/** Our options stand before the command. The first word that is no option, or `--`, begins it. */
function read(words: string[]) {
  const options: Options = { allowEmpty: false, fresh: null, tier: null };
  let tier: TierName | null = null;
  let reuseOnly = false;
  let at = 0;
  let wrong: string | null = null;
  for (; words[at]?.startsWith("-"); at++) {
    if (words[at] === "--") {
      at++;
      break;
    }
    const [name, given] = words[at]?.split(/=(.*)/s, 2) ?? [];
    // Another option is no value: `--reuse-only` must not pass for a reason and start a run.
    const value = () => given ?? (words[at + 1]?.startsWith("-") ? "" : (words[++at] ?? ""));
    if (words[at] === "--allow-empty") options.allowEmpty = true;
    else if (words[at] === "--reuse-only") reuseOnly = true;
    else if (name === "--fresh") {
      options.fresh = value();
      if (options.fresh.trim() === "") wrong ??= "--fresh wants the reason";
    } else if (name === "--tier") {
      const asked = value();
      tier = tierNames.find((known) => known === asked) ?? null;
      if (tier === null) wrong ??= `--tier is ${tierNames.join(", ")}`;
    } else wrong ??= `unknown option ${words[at]}`;
  }
  const argv = words.slice(at);
  if (argv.length === 0) wrong ??= "no test command";
  return { options, tier, reuseOnly, argv, wrong };
}

async function main(words: string[]): Promise<void> {
  const asked = process.env.STILL_GREEN === "reuse-only";
  // The run this asks about has no such variable, and every variable counts.
  if (asked) delete process.env.STILL_GREEN;
  const own = !asked && Object.hasOwn(commands, words[0] ?? "") ? commands[words[0] ?? ""] : undefined;
  if (own) {
    process.exitCode = await own(words.slice(1));
    return;
  }
  const { options, tier, argv, wrong, ...given } = read(words);
  const reuseOnly = asked || given.reuseOnly;
  const off = process.env.STILL_GREEN === "off";
  const plain = off || process.env[runVariable];
  // Before everything else: whoever asks this must never get a run, nor any code but these two.
  if (reuseOnly) {
    process.exitCode = 75;
    if (wrong !== null) say(wrong);
    if (wrong !== null || plain) return;
    try {
      const chosen = choose(here(argv), tier, options);
      if (typeof chosen === "number") return;
      if (mayReuse(here(argv), { ...options, tier: chosen }, adapters)) process.exitCode = 0;
    } catch (error) {
      say(String(error));
    }
    return;
  }
  if (wrong !== null) {
    process.exitCode = misused(wrong);
    return;
  }
  const command = here(argv);
  // A tier is part of what the command asks for, so a run inside a run takes it too.
  const chosen = off ? null : choose(command, tier, options);
  if (typeof chosen === "number") {
    process.exitCode = chosen;
    return;
  }
  const ended: Ended = plain
    ? await runChild({ ...command, argv: chosen?.narrow(argv) ?? argv })
    : await run(command, { ...options, tier: chosen }, adapters);
  if (ended.notStarted !== null) say(`cannot start ${ended.notStarted}`);
  endAs(ended);
}

await main(process.argv.slice(2));
