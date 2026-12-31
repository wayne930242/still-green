import { createHash } from "node:crypto";
import { arch, cpus, hostname, loadavg, platform } from "node:os";
import { relative, sep } from "node:path";
import type { Plan, Word } from "./adapter.ts";
import type { Ended } from "./child.ts";
import type { Project } from "./config.ts";
import type { Report } from "./events.ts";
import type { Parts } from "./key.ts";
import { tierOf } from "./tiers.ts";

/**
 * - `green`: ended 0, reported to the end, and a test ran.
 * - `red`: ended with another code, crashed, or a file failed.
 * - `empty`: ended 0 and no test decided anything.
 * - `partial`: ended 0 without a whole report.
 * - `stopped`: asked to stop from outside. A Vitest run also has it until its end.
 */
export type Verdict = "green" | "red" | "empty" | "partial" | "stopped";

/** Path from the project's root, result, milliseconds, tests, tests skipped or todo. A .NET class has its project's folder. */
export type FileRow = [
  path: string,
  result: "pass" | "fail",
  ms: number,
  tests: number,
  skipped: number,
  project?: string,
];

/** One run. Readers ignore fields they do not know; `v` rises only when a field changes its meaning. */
export interface RunRecord {
  v: 1;
  id: string;
  project: string;
  tool: string;
  at: string;
  ms: number;
  verdict: Verdict;
  /** What the caller got; null after a signal and before the end. */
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
  /** The reason given with `--fresh`. */
  fresh?: string | null;
  /** Of the inputs only what a reader may compare. Without a key only `runtime` and `os` are known. */
  parts: { runtime: string | null; os: string } & Partial<Omit<Parts, "runtime" | "os">>;
  /** `load` is the machine's one-minute average at the start and at the end, not divided by `cores`. */
  machine: { name: string; cores: number; load: [number, number] | null; workers: number | null };
  /** What a .NET build looked like after the run, by folder, and the packages in it. */
  build?: Record<string, string>;
  /** null when only the exit code is known. `failed` counts tests, and files that failed by themselves. */
  counts: { files: number; tests: number; failed: number; skipped: number } | null;
  files: FileRow[];
  /** Those of `files` that are in the large tier. */
  large?: string[];
  /** File and test name, at most 50. An empty name means the file itself. */
  failed: [path: string, name: string][];
}

/** What a finished run knows of itself. */
export interface Run {
  id: string;
  tool: string;
  project: Project;
  cwd: string;
  plan: Plan;
  /** What `--tier` narrowed the run to. */
  tier: string | null;
  at: Date;
  ms: number;
  load: [number, number];
  verdict: Verdict;
  exit: number | null;
  signal: string | null;
  report: Report | null;
  key: string | null;
  reusable: boolean;
  why: string | null;
  fresh: string | null;
  parts: Parts | null;
  build?: Record<string, string>;
}

export function verdictOf({ code, stopped }: Ended, report: Report | null): Verdict {
  if (stopped) return "stopped";
  if (code !== 0 || report?.files.some((file) => !file.ok) || report?.failed.length) return "red";
  if (report === null) return "green";
  if (!report.complete) return "partial";
  return report.files.some((file) => file.tests > file.skipped) ? "green" : "empty";
}

export const pathIn = ({ root }: Project, file: string) => relative(root, file).split(sep).join("/") || ".";

/** The command as a record shows it. */
export function whatOf({
  project,
  plan,
  cwd,
  tier,
}: Pick<Run, "project" | "plan" | "cwd" | "tier">): RunRecord["what"] {
  const what = { runner: plan.runner, cwd: pathIn(project, cwd), shard: plan.shard, tier };
  return {
    hash: digest(JSON.stringify([what, plan.args.map(blurred), plan.select.map(blurred)])),
    ...what,
    args: plan.args.map((word) => word.show),
    select: plan.select.length > 5 ? `${plan.select.length} files` : plan.select.map((word) => word.show).join(" "),
  };
}

export function buildRecord(run: Run): RunRecord {
  const { project, plan, report } = run;
  const path = (file: string) => pathIn(project, file);
  const files = (report?.files ?? [])
    .map(({ file, ok, ms, tests, skipped, project }): FileRow => {
      const row: FileRow = [path(file), ok ? "pass" : "fail", ms, tests, skipped];
      if (project !== undefined) row.push(project);
      return row;
    })
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const sum = (column: 3 | 4) => files.reduce((total, row) => total + row[column], 0);
  return {
    v: 1,
    id: run.id,
    project: project.name,
    tool: run.tool,
    at: run.at.toISOString(),
    ms: Math.round(run.ms),
    verdict: run.verdict,
    exit: run.exit,
    signal: run.signal,
    what: whatOf(run),
    key: run.key,
    reusable: run.reusable,
    why: run.why,
    fresh: run.fresh,
    parts: { runtime: report?.runtime ?? null, os: `${platform()} ${arch()}`, ...run.parts },
    ...(run.build ? { build: run.build } : {}),
    machine: {
      name: hostname().split(".", 1)[0] ?? "",
      cores: cpus().length,
      load: platform() === "win32" ? null : run.load,
      workers: plan.workers,
    },
    counts: report && { files: files.length, tests: sum(3), failed: report.failed.length, skipped: sum(4) },
    files,
    large: files.map(([file]) => file).filter((file) => tierOf(file, project.config) === "large"),
    failed: (report?.failed ?? []).slice(0, 50).map(({ file, name }) => [path(file), name]),
  };
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Two hidden values count as different, and nobody can guess a value from the hash. */
const blurred = ({ show, raw }: Word) => (show === raw ? raw : [show, digest(raw).slice(0, 4)]);

export const currentLoad = () => Math.round((loadavg()[0] ?? 0) * 100) / 100;
