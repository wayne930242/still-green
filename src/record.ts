/**
 * - `green`: ended 0, reported to the end, and a test ran.
 * - `red`: ended with another code, or a file failed.
 * - `empty`: ended 0 and no test decided anything.
 * - `partial`: ended 0 without a whole report.
 * - `stopped`: asked to stop from outside.
 */
export type Verdict = "green" | "red" | "empty" | "partial" | "stopped";

/** Path from the project's root, result, milliseconds, tests, tests skipped or todo. */
export type FileRow = [path: string, result: "pass" | "fail", ms: number, tests: number, skipped: number];

/** One run. Readers ignore fields they do not know; `v` rises only when a field changes its meaning. */
export interface RunRecord {
  v: 1;
  id: string;
  project: string;
  tool: string;
  at: string;
  ms: number;
  verdict: Verdict;
  /** What the caller got. */
  exit: number | null;
  signal: string | null;
  what: {
    /**
     * Groups the runs of one command and names their folder. It is no proof that two commands are equal:
     * words the record hides enter it with 16 bits only. A key has to take the command itself.
     */
    hash: string;
    runner: string;
    cwd: string;
    args: string[];
    select: string;
    shard: string | null;
    tier: string | null;
  };
  key: string | null;
  reusable: boolean;
  /** Why the run is not reusable. */
  why: string | null;
  parts: { runtime: string | null; os: string };
  /** `load` is the machine's one-minute average at the start and at the end, not divided by `cores`. */
  machine: { name: string; cores: number; load: [number, number] | null; workers: number | null };
  /** null when only the exit code is known. `failed` counts tests, and files that failed by themselves. */
  counts: { files: number; tests: number; failed: number; skipped: number } | null;
  files: FileRow[];
  /** File and test name, at most 50. An empty name means the file itself. */
  failed: [path: string, name: string][];
}
