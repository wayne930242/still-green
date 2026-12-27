import type { Adapter } from "./adapter.ts";
import type { Command } from "./child.ts";
import { type Answer, decide } from "./reuse.ts";
import { type Options, subjectOf } from "./run.ts";
import { say } from "./tool.ts";

function look(command: Command, { fresh, tier }: Options, adapters: Adapter[]): Answer {
  const run = (text: string): Answer => ({ pass: null, text });
  try {
    const subject = subjectOf(command, tier, adapters);
    return subject === null ? run("a watching runner is not recorded") : decide(subject, fresh).answer;
  } catch (error) {
    return run(error instanceof Error ? error.message : String(error));
  }
}

/** `still-green why`: what would happen, and every reason for it. */
export function why(command: Command, options: Options, adapters: Adapter[]): string {
  const { pass, text } = look(command, options, adapters);
  return `${pass ? "reuse" : "run"}: ${text}\n`;
}

/** `--reuse-only`: whether a pass answers. */
export function mayReuse(command: Command, options: Options, adapters: Adapter[]): boolean {
  const { pass, text } = look(command, options, adapters);
  say(pass ? `not run: ${text}` : `nothing to reuse: ${text}`);
  return pass !== null;
}
