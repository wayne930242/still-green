import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Adapter, type Plan, scratchFile } from "./adapter.ts";
import { other } from "./adapters/other.ts";
import { type Command, type Ended, runChild } from "./child.ts";
import { findProject } from "./config.ts";
import { eventsVariable, type Report, readReport } from "./events.ts";
import { buildRecord, currentLoad, type Run, verdictOf } from "./record.ts";
import { slowFiles } from "./report.ts";
import { decide, type Question, type Subject, settle } from "./reuse.ts";
import { newRunId, projectFolder, prune, writeRecord } from "./store.ts";
import type { Choice } from "./tiers.ts";
import { say, version } from "./tool.ts";

/** Set for everything a run starts, so that a test run inside a test run just runs. */
export const runVariable = "STILL_GREEN_RUN";

export interface Options {
  /** Keep the runner's 0 when nothing matched. */
  allowEmpty: boolean;
  /** Why to run although a pass may hold. */
  fresh: string | null;
  /** What `--tier` chose; null without it. */
  tier: Choice | null;
}

/**
 * Runs the command and records it, or answers 0 when it passed before on the same inputs.
 * The exit code is the command's own, with one exception, and only towards red: 126 when it ended 0 although nothing
 * matched the files or names the caller typed.
 * Whatever goes wrong with the bookkeeping is said on stderr and changes nothing else.
 */
export async function run(command: Command, options: Options, adapters: Adapter[]): Promise<Ended> {
  const narrow = options.tier?.narrow ?? ((argv: string[]) => argv);
  const job = attempt("this run is not recorded", () => prepare(command, options.tier, adapters));
  if (!job) return runChild({ ...command, argv: narrow(command.argv) });

  const { id, plan, folder, scratch } = job;
  const clear = () => attempt(`${scratch} stays`, () => rmSync(scratch, { recursive: true, force: true }));
  const decided = attempt("nothing is reused", () => decide(job, options.fresh));
  const question = decided?.question ?? null;
  if (decided?.answer.pass) {
    say(`not run: ${decided.answer.text}. Again: --fresh "<why>"`);
    clear();
    return { code: 0, signal: null, stopped: false, notStarted: null };
  }
  if (question !== null) say(`runs: ${short(decided?.answer.text ?? "")}`);

  const events = join(scratch, "events");
  const env: NodeJS.ProcessEnv = { ...command.env, [runVariable]: id, [eventsVariable]: events };
  const load = currentLoad();
  const { fresh, tier } = options;
  const known = () => {
    const tool = `still-green ${version()}`;
    return { ...job, tool, cwd: command.cwd, tier: tier?.tier ?? null, fresh };
  };
  const unfinished =
    (plan.vitestEntry || plan.dotnet) && question?.key ? markUnfinished(folder, known, question, load) : null;
  const began = performance.now();
  const printed = join(scratch, "printed");
  const place = (word: string) => word.replace(scratchFile, () => printed);
  const words = plan.argv.map(place);
  const watch = question?.key ? fileURLToPath(new URL("../preload/connect.cjs", import.meta.url)) : null;
  if (plan.vitestEntry) {
    const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
    const hook = new URL(`./launch/redirect.${ext}`, import.meta.url).href;
    env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${hook}`].filter(Boolean).join(" ");
    env.STILL_GREEN_VITEST = plan.vitestEntry;
    env.STILL_GREEN_WATCH = watch ?? "";
  } else if (plan.dotnet) {
    attempt("the tests leave no report", () => mkdirSync(printed));
    if (watch) {
      words.push(...plan.dotnet.trace.map(place));
      // The trace is written when a test process ends, and VSTest kills one that takes longer than 100 ms for that.
      env.VSTEST_TESTHOST_SHUTDOWN_TIMEOUT ??= "5000";
    }
  } else if (watch) words.splice(1, 0, `--require=${watch}`);
  const argv = narrow(words);
  const tidy = () => {
    try {
      prune(folder);
    } catch {
      // A store in trouble is named when the record cannot be written.
    }
  };
  const ended = await runChild({ ...command, argv, env }, tidy, plan.dotnet?.hides);
  const ms = performance.now() - began;

  const read = plan.dotnet?.read;
  const found = read && attempt("no report", () => read(printed, job.at.getTime(), watch !== null));
  const report = found ?? (plan.reports ? readReport(events) : null);
  clear();
  if (ended.notStarted !== null) {
    if (unfinished !== null) attempt(`${unfinished} stays`, () => rmSync(unfinished, { force: true }));
    return ended;
  }

  const nothing = ended.code === 0 && report?.complete ? unmatched(plan, report) : null;
  const exit = nothing !== null && !options.allowEmpty ? 126 : ended.code;
  const verdict = verdictOf(ended, report);
  if (exit === 126 && nothing !== null) say(`no test ran: ${nothing}. Exit 126; --allow-empty keeps 0`);
  else if (verdict === "empty") say("no test ran, so this run counts as empty, not as a pass");
  else if (verdict === "partial") {
    // npm and pnpm put their own setting in the place of NODE_OPTIONS, and with it goes the hook that loads our reporter.
    const replaced = plan.vitestEntry && !report?.runtime && /^(npx|pnpm)(\.|$)/i.test(basename(command.argv[0] ?? ""));
    const cause = replaced ? "; a `node-options` setting of npm or pnpm has likely replaced NODE_OPTIONS" : "";
    say(`the runner ended 0 without a whole report, so this run does not count as a pass${cause}`);
  } else if (verdict === "red" && ended.code === 0) say("the runner ended 0 although a file failed");

  attempt("this run is not recorded", () => {
    const seen = { verdict, exit, signal: ended.signal, ms, load: [load, currentLoad()] as [number, number], report };
    const worth = question
      ? settle(job, question, { ...job, verdict, report })
      : { key: null, reusable: false, why: null, parts: null };
    const record = buildRecord({ ...known(), ...seen, ...worth });
    writeRecord(folder, record);
    const slow = attempt("cannot tell which files are slow", () => slowFiles(folder, record, job.project.config));
    if (slow) say(slow);
  });
  return { ...ended, code: exit };
}

/**
 * Writes the record of a run as stopped before it starts, and gives its file. The record at the end takes its place. When
 * still-green is killed this one stays, as the newest of its key, so an older pass does not answer.
 */
function markUnfinished(
  folder: string,
  known: () => Pick<Run, "id" | "tool" | "project" | "cwd" | "plan" | "tier" | "at" | "fresh">,
  { key, inputs }: Question,
  load: number,
): string | null {
  const nothing = { ms: 0, load: [load, load] as [number, number], exit: null, signal: null, report: null };
  const worth = { key, reusable: false, why: "it was stopped or still runs", parts: inputs?.parts ?? null };
  try {
    return writeRecord(folder, buildRecord({ ...known(), ...nothing, ...worth, verdict: "stopped" }));
  } catch {
    // A store in trouble is named when the record cannot be written.
    return null;
  }
}

/** The first reason. `still-green why` names them all. */
const short = (text: string) => {
  const [first, ...more] = text.split("\n");
  return more.length === 0 ? first : `${first}, and ${more.length} more: still-green why <the command>`;
};

interface Job extends Subject {
  id: string;
  at: Date;
  /** A private folder for the time of the run. */
  scratch: string;
}

/** null for a run that leaves no record. */
function prepare(command: Command, tier: Choice | null, adapters: Adapter[]): Job | null {
  const subject = subjectOf(command, tier, adapters);
  if (subject === null) return null;
  const at = new Date();
  return { ...subject, id: newRunId(at), at, scratch: mkdtempSync(join(tmpdir(), "still-green-")) };
}

export function subjectOf(command: Command, tier: Choice | null, adapters: Adapter[]): Subject | null {
  let plan: Plan | null = null;
  for (const adapter of adapters) plan ??= adapter(command);
  if (plan?.watch) return null;
  const project = findProject(command.cwd);
  const folder = projectFolder(command.env, project.name, command.cwd);
  return { command, tier, project, plan: plan ?? other(command), folder };
}

/** What the caller typed that matched nothing, or null. */
function unmatched({ typed, select, runner }: Plan, { files }: Report): string | null {
  const chosen = select.map((word) => word.show).join(" ");
  if (
    typed.names &&
    (runner !== "vitest" || files.length > 0) &&
    files.every((file) => !(file.matched ?? file.tests > 0))
  )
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
