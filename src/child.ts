import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { fstatSync, readFileSync, writeSync } from "node:fs";
import { constants } from "node:os";
import { isatty } from "node:tty";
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
 * With `hides`, the lines of stdout it names are left out, unless stdout is a terminal, which nothing can stand in for.
 * For a runner that says where it wrote a report nobody but us asked for.
 */
export function runChild(
  command: Command,
  onStart: () => void = () => {},
  hides?: (line: Buffer) => boolean,
): Promise<Ended> {
  return new Promise((resolve) => {
    const filter = hides && !isatty(1) ? lines(hides) : null;
    // After `2>&1` both streams go into one pipe, or their lines would change places. The shell that does it may lose
    // variables: dash those whose names are no names to it, such as `A:B`, and that of macOS the ones of the loader.
    const guarded = Object.keys(command.env).some((name) => !/^[A-Za-z_]\w*$/.test(name) || name.startsWith("DYLD_"));
    const joined = filter !== null && !windows && !guarded && sameFile(1, 2);
    const [program = "", ...args] = joined ? ["/bin/sh", "-c", 'exec "$0" "$@" 2>&1', ...command.argv] : command.argv;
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
        stdio: ["inherit", filter ? "pipe" : "inherit", "inherit"],
        ...(how.verbatim ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (error) {
      release();
      failed(error as NodeJS.ErrnoException);
      return;
    }

    child.once("spawn", onStart);
    let ended: Ended | null = null;
    let last: NodeJS.Timeout | undefined;
    const finish = () => {
      if (ended === null) return;
      clearTimeout(last);
      child.stdout?.destroy();
      filter?.end();
      resolve(ended);
    };
    // What the command leaves running may keep the pipe open for ever, so its end is not waited for once nothing comes.
    const soon = () => {
      clearTimeout(last);
      last = setTimeout(finish, 500);
    };
    child.stdout?.on("data", (bytes: Buffer) => {
      filter?.add(bytes);
      if (ended !== null) soon();
    });
    child.once("exit", (code, signal) => {
      release();
      ended = { code, signal, stopped: stopped || stopping.includes(signal), notStarted: null };
      if (filter === null || child.stdout?.readableEnded) finish();
      else soon();
    });
    child.stdout?.once("end", finish);
    child.on("error", (error) => {
      if (child.pid !== undefined) return;
      release();
      failed(error);
    });
  });
}

/** Hands bytes on to stdout line by line, but for the lines it hides. */
function lines(hides: (line: Buffer) => boolean) {
  let rest = Buffer.alloc(0);
  let open = true;
  const write = (bytes: Buffer) => {
    for (let at = 0; open && at < bytes.length; ) {
      try {
        at += writeSync(1, bytes, at);
      } catch (error) {
        // Somebody else made the pipe non-blocking, and its reader is slow.
        if ((error as NodeJS.ErrnoException).code === "EAGAIN")
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        // Nobody reads any more. The command runs on, as it would by itself.
        else open = false;
      }
    }
  };
  return {
    add(bytes: Buffer) {
      rest = Buffer.concat([rest, bytes]);
      const whole = rest.lastIndexOf(10) + 1;
      const kept: Buffer[] = [];
      for (let from = 0; from < whole; ) {
        const to = rest.indexOf(10, from) + 1;
        const line = rest.subarray(from, to);
        if (!hides(line)) kept.push(line);
        from = to;
      }
      rest = rest.subarray(whole);
      if (kept.length > 0) write(Buffer.concat(kept));
    },
    end() {
      if (!hides(rest)) write(rest);
    },
  };
}

function sameFile(one: number, other: number): boolean {
  try {
    const [a, b] = [fstatSync(one), fstatSync(other)];
    return a.dev === b.dev && a.ino === b.ino && a.rdev === b.rdev;
  } catch {
    return false;
  }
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
