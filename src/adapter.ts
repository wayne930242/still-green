import type { Command } from "./child.ts";
import type { Report } from "./events.ts";

/** A word of the command: what a record may show of it, and what it was. */
export interface Word {
  show: string;
  raw: string;
}

/** What an adapter made of a command of its runner. */
export interface Plan {
  runner: string;
  /** Independently versioned runner, and an option that rules out reuse. */
  version?: string;
  /** Launch only this local Vitest entry, after its package runner has set up the environment. */
  vitestEntry?: string;
  /** For `dotnet test`, which loads no reporter of ours. Its `bin` and `obj` count, too. */
  dotnet?: {
    /** Words for the end of the command, so that the test processes trace their connections. */
    trace: string[];
    /** The lines of its output that name a report of ours. */
    hides: (line: Buffer) => boolean;
    /** Reads what the runner left. `printed` is the folder of the run's own, `since` when the run began. */
    read: (printed: string, since: number, traced: boolean) => Report;
  };
  fault?: string | string[];
  /** The command to start: the caller's words, with our reporter beside them when `reports` is set. */
  argv: string[];
  /** Our reporter runs along and writes events. Without it only the exit code is known. */
  reports: boolean;
  /** Runs until somebody stops it, so it leaves no record. */
  watch: boolean;
  /** The options that decide what is tested and how, in order. Reporters for people are left out. */
  args: Word[];
  /** The test files or patterns the caller typed. */
  select: Word[];
  shard: string | null;
  workers: number | null;
  /** What the caller typed to choose tests. When it matched nothing, the run is a mistake and not a pass. */
  typed: { files: boolean; names: boolean };
}

/** Stands in a plan's words for a file of the run's own, or for `dotnet test` a folder, which goes with it. */
export const scratchFile = "\0scratch";

/** Knows one runner. `null` means the command is not this runner's. */
export type Adapter = (command: Command) => Plan | null;

export const shown = (raw: string): Word => ({ show: raw, raw });

/** An option we do not know keeps its name only: its value may be a secret. */
export const nameOnly = (raw: string): Word => ({ show: raw.split("=", 1)[0] ?? "", raw });

export const hidden = (raw: string): Word => ({ show: "…", raw });
