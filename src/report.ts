import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Config, findProject, milliseconds, type Project } from "./config.ts";
import type { FileRow, RunRecord } from "./record.ts";
import { projectFolder, readRecord } from "./store.ts";

const usage = "still-green report [--json] [--since 7d] [DIR…]";
/** A file is over `small.file` when the median of this many quiet runs is. */
const quietRuns = 5;
/** Load per core as a run begins, under which its times say something. What the run adds itself is no noise. */
const quietLoad = 0.8;
const week = 7 * 24 * 60 * 60 * 1000;

export interface FileTime {
  path: string;
  tier: "small" | "large";
  /** Median of its last 5 runs. */
  ms: number;
  runs: number;
}

export interface Summary {
  project: string;
  runs: number;
  /**
   * How long the gate takes: the run of the most files, or the folders given as one run. `ms` is its slowest shard,
   * since shards run side by side, and `totalMs` the sum of all its records.
   */
  gate: { ms: number; totalMs: number; runs: number; budgetMs: number | null; over: boolean } | null;
  tiers: Record<FileTime["tier"], { files: number; ms: number }>;
  /** Slowest first. */
  files: FileTime[];
  limitMs: number | null;
  /** Small files whose median of the last 5 quiet runs is over `small.file`. */
  over: { path: string; ms: number }[];
}

/** `still-green report`. 0 whenever it could read, over budget or not; 1 when it could not; 2 for wrong words. */
export function report(words: string[]): number {
  let json = false;
  let since: number | null = null;
  const folders: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    if (word === "--json") json = true;
    else if (word === "--since" || word.startsWith("--since=")) {
      since = milliseconds(word === "--since" ? (words[++i] ?? "") : word.slice("--since=".length));
      if (since === null) return fail(2, `--since takes a time such as 7d\n${usage}`);
    } else if (word.startsWith("-")) return fail(2, `unknown option ${word}\n${usage}`);
    else folders.push(word);
  }
  try {
    const project = findProject(process.cwd());
    const records = folders.length > 0 ? fromFolders(folders, since) : fromStore(project, since ?? week);
    const summary = summarize(project, records, folders.length > 0);
    process.stdout.write(json ? `${JSON.stringify(summary)}\n` : text(summary, folders.length > 0, since ?? week));
    return 0;
  } catch (error) {
    return fail(1, `cannot report: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function fail(code: number, why: string): number {
  process.stderr.write(`still-green: ${why}\n`);
  return code;
}

/** The line for after a run, or null. */
export function slowFiles(folder: string, record: RunRecord, config: Config | null): string | null {
  const limit = milliseconds(config?.small?.file ?? "");
  if (limit === null) return null;
  const large = new Set(record.large);
  const times = new Map<string, number[]>(
    record.files.filter(([path, , ms]) => ms > limit && !large.has(path)).map(([path]) => [path, []]),
  );
  if (times.size === 0) return null;
  let missing = times.size;
  for (const { file } of stored(folder, week)) {
    const one = valid(file);
    if (one === null || !quiet(one)) continue;
    for (const [path, result, ms] of one.files) {
      const of = result === "pass" ? times.get(path) : undefined;
      if (of && of.length < quietRuns && of.push(ms) === quietRuns) missing--;
    }
    if (missing === 0) break;
  }
  const over = [...times]
    .filter(([, of]) => of.length === quietRuns && median(of) > limit)
    .map(([path, of]) => `${path} ${duration(median(of))}`);
  if (over.length === 0) return null;
  const more = over.length > 3 ? ` (+${over.length - 3} more, see still-green report)` : "";
  return `over ${duration(limit)} by the median of ${quietRuns} quiet runs: ${over.slice(0, 3).join(", ")}${more}`;
}

/** The record files of the project no older than `age`, newest first. Their names begin with their time. */
function stored(folder: string, age: number): { file: string }[] {
  const oldest = new Date(Date.now() - age).toISOString().replace(/[-:]|\.\d+Z$/g, "");
  const runs = join(folder, "runs");
  return list(runs)
    .flatMap((what) => list(join(runs, what)).map((name) => ({ name, file: join(runs, what, name) })))
    .filter(({ name }) => name.endsWith(".json") && name >= oldest)
    .sort((a, b) => (a.name < b.name ? 1 : -1));
}

function list(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/** A record with everything a report reads, or null. */
function valid(file: string): RunRecord | null {
  const record = readRecord(file);
  return record && typeof record.ms === "number" && record.what && record.machine && record.at ? record : null;
}

const within = (age: number) => (record: RunRecord) => Date.now() - Date.parse(record.at) <= age;

function fromStore(project: Project, age: number): RunRecord[] {
  return stored(projectFolder(process.env, project.name), age)
    .map(({ file }) => valid(file))
    .filter((record) => record !== null);
}

/** A record and the folder it came from. */
function fromFolders(folders: string[], since: number | null): (RunRecord & { folder?: string })[] {
  const records = new Map<string, RunRecord & { folder?: string }>();
  for (const folder of folders) {
    if (!statSync(folder).isDirectory()) throw new Error(`${folder} is no folder`);
    for (const name of readdirSync(folder, { recursive: true, encoding: "utf8" })) {
      if (!name.endsWith(".json")) continue;
      const record = valid(join(folder, name));
      if (record) records.set(record.id, { ...record, folder: resolve(folder) });
    }
  }
  return [...records.values()].filter(since === null ? () => true : within(since));
}

function summarize(project: Project, records: (RunRecord & { folder?: string })[], merged: boolean): Summary {
  records.sort((a, b) => (a.at < b.at ? 1 : -1));
  const limit = milliseconds(project.config?.small?.file ?? "");
  const budget = milliseconds(project.config?.budget ?? "");

  const seen = new Map<string, { large: boolean; all: number[]; quiet: number[] }>();
  for (const record of records) {
    const large = new Set(record.large);
    for (const [path, result, ms] of record.files as FileRow[]) {
      // The newest record says where the file stands.
      const file = seen.get(path) ?? { large: large.has(path), all: [], quiet: [] };
      seen.set(path, file);
      file.all.push(ms);
      if (result === "pass" && quiet(record)) file.quiet.push(ms);
    }
  }

  const files = [...seen]
    .map(([path, { large, all }]): FileTime => {
      const tier = large ? "large" : "small";
      return { path, tier, ms: median(all.slice(0, quietRuns)), runs: all.length };
    })
    .sort((a, b) => b.ms - a.ms || (a.path < b.path ? -1 : 1));
  const tiers = { small: { files: 0, ms: 0 }, large: { files: 0, ms: 0 } };
  for (const { tier, ms } of files) {
    tiers[tier].files++;
    tiers[tier].ms += ms;
  }
  const over = files.flatMap(({ path, tier }) => {
    const last = seen.get(path)?.quiet.slice(0, quietRuns) ?? [];
    const ms = last.length === quietRuns ? median(last) : 0;
    return tier === "small" && limit !== null && ms > limit ? [{ path, ms }] : [];
  });

  const run = merged ? records : gateRun(records);
  let gate: Summary["gate"] = null;
  if (run.length > 0) {
    const shards = new Map<string, number>();
    for (const record of run) {
      // What one folder holds of one shard ran one after another.
      const shard = JSON.stringify([(record as { folder?: string }).folder, record.what.shard]);
      shards.set(shard, (shards.get(shard) ?? 0) + record.ms);
    }
    const ms = Math.max(...shards.values());
    const totalMs = run.reduce((sum, record) => sum + record.ms, 0);
    gate = { ms, totalMs, runs: run.length, budgetMs: budget, over: budget !== null && ms > budget };
  }
  return { project: project.name, runs: records.length, gate, tiers, files, limitMs: limit, over };
}

/**
 * Of the commands in the store, newest first, the one of the most files, and among those of the most tests: the latest
 * record of each of its shards.
 */
function gateRun(records: RunRecord[]): RunRecord[] {
  const commands = new Map<string, Map<string, RunRecord>>();
  for (const record of records) {
    if (record.verdict === "stopped") continue;
    const { runner, cwd, args, select, tier, shard } = record.what;
    const [index = "", total = ""] = shard?.split("/") ?? [];
    const command = JSON.stringify([runner, cwd, args, select, tier, total]);
    const shards = commands.get(command) ?? new Map<string, RunRecord>();
    commands.set(command, shards);
    if (!shards.has(index)) shards.set(index, record);
  }
  let most: RunRecord[] = [];
  let [mostFiles, mostTests] = [-1, -1];
  for (const shards of commands.values()) {
    const run = [...shards.values()];
    const rows = run.flatMap((record) => record.files);
    const tests = rows.reduce((sum, row) => sum + row[3], 0);
    if (rows.length > mostFiles || (rows.length === mostFiles && tests > mostTests))
      [most, mostFiles, mostTests] = [run, rows.length, tests];
  }
  return most;
}

/** Windows knows no load, so no run of it counts as quiet. */
function quiet({ machine: { load, cores } }: RunRecord): boolean {
  const before = load?.[0];
  return before !== undefined && before / cores < quietLoad;
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? upper : Math.round(((sorted[middle - 1] ?? 0) + upper) / 2);
}

function duration(ms: number): string {
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

function text({ project, runs, gate, tiers, files, limitMs, over }: Summary, merged: boolean, age: number): string {
  const from = merged ? "in the folders given" : `of the last ${days(age)}`;
  if (gate === null) return `still-green report: ${project}, no record ${from}\n`;
  const lines = [`still-green report: ${project}, ${runs} ${runs === 1 ? "run" : "runs"} ${from}`];
  const { budgetMs } = gate;
  const against = budgetMs === null ? "" : `, ${gate.over ? "over" : "within"} the budget of ${duration(budgetMs)}`;
  lines.push(`gate ${duration(gate.ms)}${against}`);
  if (gate.runs > 1) lines.push(`total ${duration(gate.totalMs)} in ${gate.runs} runs`);
  for (const [name, tier] of Object.entries(tiers)) {
    if (tier.files > 0) lines.push(`${name}: ${tier.files} files, ${duration(tier.ms)}`);
  }
  const row = ({ path, ms }: { path: string; ms: number }) => `  ${duration(ms).padStart(7)}  ${path}`;
  if (files.length > 0) lines.push("slowest files", ...files.slice(0, 10).map(row));
  if (limitMs !== null && over.length > 0) {
    lines.push(`over ${duration(limitMs)} by the median of ${quietRuns} quiet runs`, ...over.map(row));
  }
  return `${lines.join("\n")}\n`;
}

function days(age: number): string {
  const day = 24 * 60 * 60 * 1000;
  return age % day === 0 ? `${age / day}d` : duration(age);
}
