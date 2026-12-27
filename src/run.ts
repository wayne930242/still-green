import { mkdtempSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Adapter, Plan } from "./adapter.ts";
import { other } from "./adapters/other.ts";
import { type Command, type Ended, runChild } from "./child.ts";
import { findProject, type Project } from "./config.ts";
import { eventsVariable, type Report, readReport } from "./events.ts";
import { buildRecord, currentLoad, verdictOf } from "./record.ts";
import { slowFiles } from "./report.ts";
import { newRunId, projectFolder, prune, writeRecord } from "./store.ts";
import type { Choice } from "./tiers.ts";

/** Set for everything a run starts, so that a test run inside a test run just runs. */
export const runVariable = "STILL_GREEN_RUN";

export interface Options {
  /** Keep the runner's 0 when nothing matched. */
  allowEmpty: boolean;
  /** What `--tier` chose. */
  tier?: Choice | null;
}

/**
 * Runs the command and records it. The exit code is the command's own, with one exception, and only towards red:
 * 126 when it ended 0 although nothing matched the files or names the caller typed.
 * Whatever goes wrong with the bookkeeping is said on stderr and changes nothing else.
 */
export async function run(command: Command, options: Options, adapters: Adapter[]): Promise<Ended> {
  const narrow = options.tier?.narrow ?? ((argv: string[]) => argv);
  const job = attempt("this run is not recorded", () => prepare(command, adapters));
  if (!job) return runChild({ ...command, argv: narrow(command.argv) });

  const { id, plan, folder, scratch } = job;
  const events = join(scratch, "events");
  const env = { ...command.env, [runVariable]: id, [eventsVariable]: events };
  const load = currentLoad();
  const began = performance.now();
  const ended = await runChild({ ...command, argv: narrow(plan.argv), env }, () => {
    try {
      prune(folder);
    } catch {
      // A store in trouble is named when the record cannot be written.
    }
  });
  const ms = performance.now() - began;

  const report = plan.reports ? readReport(events) : null;
  attempt(`${scratch} stays`, () => rmSync(scratch, { recursive: true, force: true }));
  if (ended.notStarted !== null) return ended;

  const nothing = ended.code === 0 && report?.complete ? unmatched(plan, report) : null;
  const exit = nothing !== null && !options.allowEmpty ? 126 : ended.code;
  const verdict = verdictOf(ended, report);
  if (exit === 126 && nothing !== null) say(`no test ran: ${nothing}. Exit 126; --allow-empty keeps 0`);
  else if (verdict === "empty") say("no test ran, so this run counts as empty, not as a pass");
  else if (verdict === "partial")
    say("the runner ended 0 without a whole report, so this run does not count as a pass");
  else if (verdict === "red" && ended.code === 0) say("the runner ended 0 although a file failed");

  attempt("this run is not recorded", () => {
    const seen = { verdict, exit, signal: ended.signal, ms, load: [load, currentLoad()] as [number, number], report };
    const known = { tool: `still-green ${version()}`, cwd: command.cwd, tier: options.tier?.tier ?? null };
    const record = buildRecord({ ...job, ...known, ...seen });
    writeRecord(folder, record);
    const slow = attempt("cannot tell which files are slow", () => slowFiles(folder, record, job.project.config));
    if (slow) say(slow);
  });
  return { ...ended, code: exit };
}

interface Job {
  id: string;
  at: Date;
  project: Project;
  plan: Plan;
  /** Where the project's records are. */
  folder: string;
  /** A private folder for the time of the run. */
  scratch: string;
}

/** null for a run that leaves no record. */
function prepare(command: Command, adapters: Adapter[]): Job | null {
  let plan: Plan | null = null;
  for (const adapter of adapters) plan ??= adapter(command);
  if (plan?.watch) return null;
  const at = new Date();
  const project = findProject(command.cwd);
  const folder = projectFolder(command.env, project.name, command.cwd);
  const scratch = mkdtempSync(join(tmpdir(), "still-green-"));
  return { id: newRunId(at), at, project, plan: plan ?? other(command), folder, scratch };
}

/** What the caller typed that matched nothing, or null. */
function unmatched({ typed, select }: Plan, { files }: Report): string | null {
  const chosen = select.map((word) => word.show).join(" ");
  if (typed.names && files.every((file) => file.tests === 0))
    return `no test matches the name pattern in ${chosen || "."}`;
  if (typed.files && files.length === 0) return `no file matches ${chosen}`;
  return null;
}

function attempt<T>(otherwise: string, work: () => T): T | undefined {
  try {
    return work();
  } catch (error) {
    say(`${otherwise}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export function say(text: string): void {
  try {
    writeSync(2, `still-green: ${text}\n`);
  } catch {}
}

export function version(): string {
  return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
}
