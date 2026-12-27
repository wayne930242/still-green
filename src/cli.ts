#!/usr/bin/env node
import type { Adapter } from "./adapter.ts";
import { nodeTest } from "./adapters/node.ts";
import { type Ended, endAs, runChild } from "./child.ts";
import { type Options, run, runVariable, say, version } from "./run.ts";

const help = `still-green [--allow-empty] [--] <test command>

Runs the command unchanged and keeps one record of the run.

  --allow-empty   exit 0 although nothing matched the files or names you typed (else 126)
  --help, --version

STILL_GREEN=off       run the command and nothing else
STILL_GREEN_DIR=dir   keep the records there
`;

/** The first adapter that knows the command wins. */
const adapters: Adapter[] = [nodeTest];

/** Words of our own in place of a test command. Each takes the words after it and answers with an exit code. */
const commands: Record<string, (words: string[]) => number | Promise<number>> = {
  "--help": () => print(help),
  "--version": () => print(`${version()}\n`),
};

function print(text: string): number {
  process.stdout.write(text);
  return 0;
}

/** Our options stand before the command. The first word that is no option, or `--`, begins it. */
function read(words: string[]): { options: Options; argv: string[]; wrong: string | null } {
  const options: Options = { allowEmpty: false };
  let at = 0;
  let wrong: string | null = null;
  for (; words[at]?.startsWith("-") && wrong === null; at++) {
    if (words[at] === "--") {
      at++;
      break;
    }
    if (words[at] === "--allow-empty") options.allowEmpty = true;
    else wrong = `unknown option ${words[at]}`;
  }
  const argv = words.slice(at);
  if (argv.length === 0) wrong ??= "no test command";
  return { options, argv, wrong };
}

async function main(words: string[]): Promise<void> {
  const own = Object.hasOwn(commands, words[0] ?? "") ? commands[words[0] ?? ""] : undefined;
  if (own) {
    process.exitCode = await own(words.slice(1));
    return;
  }
  const { options, argv, wrong } = read(words);
  if (wrong !== null) {
    say(`${wrong}\n\n${help}`);
    process.exitCode = 2;
    return;
  }
  const command = { argv, cwd: process.cwd(), env: process.env };
  const plain = process.env.STILL_GREEN === "off" || process.env[runVariable];
  const ended: Ended = plain ? await runChild(command) : await run(command, options, adapters);
  if (ended.notStarted !== null) say(`cannot start ${ended.notStarted}`);
  endAs(ended);
}

await main(process.argv.slice(2));
