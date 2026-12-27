import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import { forWindows } from "./windows.ts";

/** A command as the caller typed it, with the folder and environment it runs in. */
export interface Command {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** How a command ended. Exactly one of `code` and `signal` is set. */
export interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** The command was asked to stop from outside, whatever it answered. */
  stopped: boolean;
  /** Set when the command never started. */
  notStarted: string | null;
}

const windows = process.platform === "win32";
const passedOn: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
/** What Ctrl-C and Ctrl-\ send. */
const typed: NodeJS.Signals[] = ["SIGINT", "SIGQUIT"];
/** Signals that stop a command. Any other one means that it crashed. */
const stopping: (string | null)[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"];

/**
 * Runs the command on our own stdin, stdout and stderr and waits for it. Never rejects.
 * `process.stdout` and `process.stderr` stay untouched here: opening them can switch a pipe the child shares to non-blocking.
 */
export function runChild(command: Command, onStart: () => void = () => {}): Promise<Ended> {
  return new Promise((resolve) => {
    const [program = "", ...args] = command.argv;
    const how = windows ? forWindows(program, args, command) : { program, args };
    let stopped = false;
    // The shell's own codes: 127 for a command that is not there, 126 for one that cannot run.
    const failed = (error: NodeJS.ErrnoException) => {
      const missing = error.code === "ENOENT";
      const why = missing ? "command not found" : (error.code ?? error.message);
      resolve({ code: missing ? 127 : 126, signal: null, stopped, notStarted: `${program}: ${why}` });
    };
    let child: ChildProcess;
    const onSignal = (signal: NodeJS.Signals) => {
      stopped = true;
      // On Windows a console event reaches the child by itself, and `kill` would end it at once.
      if (windows || (typed.includes(signal) && fromTerminal())) return;
      child.kill(signal);
    };
    // Before the start: a signal that came right after it would end us and leave the command alone.
    for (const signal of passedOn) process.on(signal, onSignal);
    const release = () => {
      for (const signal of passedOn) process.removeListener(signal, onSignal);
    };

    try {
      child = spawn(how.program, how.args, {
        cwd: command.cwd,
        env: command.env,
        stdio: "inherit",
        ...(how.verbatim ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (error) {
      release();
      failed(error as NodeJS.ErrnoException);
      return;
    }

    child.once("spawn", onStart);
    child.once("exit", (code, signal) => {
      release();
      resolve({ code, signal, stopped: stopped || stopping.includes(signal), notStarted: null });
    });
    child.on("error", (error) => {
      if (child.pid !== undefined) return;
      release();
      failed(error);
    });
  });
}

/**
 * Whether a signal came from Ctrl-C or Ctrl-\. A terminal sends it to its whole foreground group, so the child has it
 * already, and many runners take a second one as "drop everything".
 */
function fromTerminal(): boolean {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync("/proc/self/stat", "utf8");
      // After the name in brackets: state, parent, group, session, terminal, foreground group.
      const [, , group, , , foreground] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return group === foreground;
    }
    const out = execFileSync("ps", ["-o", "pgid=", "-o", "tpgid=", "-p", String(process.pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const [group, foreground] = out.trim().split(/\s+/);
    return group === foreground;
  } catch {
    return false;
  }
}

/** Ends this process the way the command ended. */
export function endAs({ code, signal }: Pick<Ended, "code" | "signal">): void {
  if (signal === null) {
    process.exitCode = code ?? 1;
    return;
  }
  // Used when the signal does not end us: Node ignores or handles a few of them.
  process.exitCode = 128 + constants.signals[signal];
  if (signal !== "SIGUSR1") process.kill(process.pid, signal);
}
