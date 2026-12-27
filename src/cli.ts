#!/usr/bin/env node
import type { Adapter } from "./adapter.ts";
import { nodeTest } from "./adapters/node.ts";
import { type Ended, endAs, runChild } from "./child.ts";
import { report } from "./report.ts";
import { type Options, run, runVariable, say, version } from "./run.ts";
import { chooseTier, type TierName, tierNames } from "./tiers.ts";

const help = `still-green [--allow-empty] [--tier small|large|all] [--] <test command>
still-green report [--json] [--since 7d] [DIR…]

Runs the command unchanged and keeps one record of the run.
report reads the records: slowest files, time per tier and the budget.

  --allow-empty   exit 0 although nothing matched the files or names you typed (else 126)
  --tier          run only those files of node --test that are in the tier
  --help, --version

STILL_GREEN=off       run the command and nothing else
STILL_GREEN_DIR=dir   keep the records there
`;

/** The first adapter that knows the command wins. */
const adapters: Adapter[] = [nodeTest];

/** Words of our own in place of a test command. Each takes the words after it and answers with an exit code. */
const commands: Record<string, (words: string[]) => number | Promise<number>> = {
  report,
  "--help": () => print(help),
  "--version": () => print(`${version()}\n`),
};

function print(text: string): number {
  process.stdout.write(text);
  return 0;
}

/** Our options stand before the command. The first word that is no option, or `--`, begins it. */
function read(words: string[]) {
  const options: Options = { allowEmpty: false };
  let tier: TierName | null = null;
  let at = 0;
  let wrong: string | null = null;
  for (; words[at]?.startsWith("-") && wrong === null; at++) {
    if (words[at] === "--") {
      at++;
      break;
    }
    const [name, value] = words[at]?.split("=", 2) ?? [];
    if (words[at] === "--allow-empty") options.allowEmpty = true;
    else if (name === "--tier") {
      const asked = value ?? words[++at];
      tier = tierNames.find((known) => known === asked) ?? null;
      if (tier === null) wrong = `--tier is ${tierNames.join(", ")}`;
    } else wrong = `unknown option ${words[at]}`;
  }
  const argv = words.slice(at);
  if (argv.length === 0) wrong ??= "no test command";
  return { options, tier, argv, wrong };
}

async function main(words: string[]): Promise<void> {
  const own = Object.hasOwn(commands, words[0] ?? "") ? commands[words[0] ?? ""] : undefined;
  if (own) {
    process.exitCode = await own(words.slice(1));
    return;
  }
  const { options, tier, argv, wrong } = read(words);
  if (wrong !== null) {
    say(`${wrong}\n\n${help}`);
    process.exitCode = 2;
    return;
  }
  const command = { argv, cwd: process.cwd(), env: process.env };
  const off = process.env.STILL_GREEN === "off";
  // A tier is part of what the command asks for, so a run inside a run takes it too.
  const chosen = tier && !off ? chooseTier(command, tier, options.allowEmpty, say) : null;
  if (typeof chosen === "number") {
    process.exitCode = chosen;
    return;
  }
  const ended: Ended =
    off || process.env[runVariable]
      ? await runChild({ ...command, argv: chosen?.narrow(argv) ?? argv })
      : await run(command, { ...options, tier: chosen }, adapters);
  if (ended.notStarted !== null) say(`cannot start ${ended.notStarted}`);
  endAs(ended);
}

await main(process.argv.slice(2));
