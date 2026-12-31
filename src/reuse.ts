import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isatty } from "node:tty";
import { fileURLToPath } from "node:url";
import type { Plan } from "./adapter.ts";
import { split } from "./adapters/node.ts";
import type { Command } from "./child.ts";
import { milliseconds, type Project } from "./config.ts";
import { rebuilt, type Tested } from "./dotnet.ts";
import type { Report } from "./events.ts";
import { digest, type Inputs, inputsOf, type Parts } from "./key.ts";
import { pathIn, type Run, type RunRecord, type Verdict, whatOf } from "./record.ts";
import { markRed, readRecords, recordNames, redSince, renewMark } from "./store.ts";
import { type Choice, tierOf } from "./tiers.ts";
import { say } from "./tool.ts";
import { within } from "./tree.ts";

/** A command in its project, before it runs. */
export interface Subject {
  command: Command;
  /** What `--tier` chose; null without it. */
  tier: Choice | null;
  plan: Plan;
  project: Project;
  /** Where the project's records are. */
  folder: string;
}

/** May an earlier pass answer for this command? */
export interface Question {
  /** null when the inputs could not be read, or nobody needs them. */
  inputs: Inputs | null;
  key: string | null;
  /** Why no run of this command on these inputs may be reused. */
  faults: string[];
  /** For how long a pass holds. */
  hold: number;
}

/** null when the project does not reuse. */
function ask({ command, tier, plan, project }: Subject): Question | null {
  const holds = project.config?.small?.reuse ?? "24h";
  if (project.config === null || holds === false) return null;
  const hold = milliseconds(holds) ?? 0;
  const unknown = (fault: string): Question => ({ inputs: null, key: null, faults: [fault], hold });
  if (!plan.reports) return unknown("still-green sees only its exit code");
  try {
    const inputs = inputsOf(command, project, plan.dotnet !== undefined);
    // The words themselves: a record hides some, and tells two hidden ones apart by 16 bits only.
    const [args = [], select = []] = [plan.args, plan.select].map((list) => list.map((word) => word.raw));
    // The files a tier chose, too: they were listed before the inputs were read.
    const chosen = tier && [tier.tier, tier.narrow(select)];
    // On a terminal Node colours its test processes, and so what they start may write something else.
    const shown = [isatty(1), isatty(2)];
    const place = pathIn(project, command.cwd);
    const key = digest([
      inputs.hash,
      plan.runner,
      place,
      plan.shard,
      args,
      select,
      chosen,
      shown,
      // Vitest may consume the next filter as an option value, e.g. --silent file.
      ...(plan.version ? [plan.version, command.argv] : []),
    ]);
    const faults = [...tierFaults(tier), ...inputs.faults, ...wordFaults(command, plan, inputs)];
    faults.push(...[plan.fault ?? []].flat());
    return { inputs, key, faults, hold };
  } catch (error) {
    return unknown(error instanceof Error ? error.message : String(error));
  }
}

function tierFaults(tier: Choice | null): string[] {
  if (tier?.tier === "large") return ["the large tier always runs"];
  return tier?.tier === null ? ["the files of its tier cannot be told"] : [];
}

/** Options that ask for more than an answer, or make each run another one. */
const more =
  /^--(experimental-test-coverage|test-(coverage-.+|update-snapshots|rerun-failures|randomi[sz]e|reporter.*)|inspect.*|(cpu|heap)-prof.*|heapsnapshot-.+|report-.+|trace-event.*|redirect-warnings|diagnostic-dir|localstorage-file|tls-keylog)$/;

function wordFaults({ cwd, env }: Command, plan: Plan, inputs: Inputs): string[] {
  const faults: string[] = [];
  // Node splits these words otherwise than at each space.
  if (/["']/.test(env.NODE_OPTIONS ?? "")) faults.push("NODE_OPTIONS holds a quote");
  if (env.NODE_V8_COVERAGE) faults.push("NODE_V8_COVERAGE asks for a run");
  const { options, rest } = split((env.NODE_OPTIONS ?? "").split(/\s+/).filter(Boolean));
  const inherited = [...options.map(({ word }) => word), ...rest];
  for (const word of [...plan.args.map(({ raw }) => raw), ...inherited]) {
    const at = word.startsWith("-") ? word.indexOf("=") : -1;
    const [typed, value] = at < 0 ? [word, word] : [word.slice(0, at), word.slice(at + 1)];
    // Node takes `_` for `-` in the name of an option, as `split` does.
    const name = word.startsWith("-") ? typed.replaceAll("_", "-") : typed;
    if (more.test(name)) faults.push(`${name} asks for a run`);
    // The tests then read our stdin and see our terminal.
    if (/-test-isolation$/.test(name) && value === "none") faults.push("without isolation a test sees more than files");
    if (/^--test-(name|skip)-pattern$/.test(name)) continue;
    const file = value.startsWith("file:") ? fileURLToPath(value) : resolve(cwd, value);
    if (existsSync(file) && !within(inputs.root, realpathSync.native(file)))
      faults.push(`${word.startsWith("-") ? name : "NODE_OPTIONS"} leads out of the checkout`);
  }
  return faults;
}

export interface Answer {
  /** The pass that answers. Without one the command has to run. */
  pass: RunRecord | null;
  text: string;
}

const failed = (record: RunRecord) =>
  record.verdict === "red" || record.failed.length > 0 || record.files.some(([, result]) => result === "fail");

/** What a run of the command would do now. Starts no test and writes nothing. */
export function decide(subject: Subject, fresh: string | null): { question: Question | null; answer: Answer } {
  const question = ask(subject);
  const run = (text: string) => ({ question, answer: { pass: null, text } });
  if (question === null)
    return run(subject.project.config ? "small.reuse is false" : "no still-green.json, so nothing is reused");
  if (fresh !== null) return run(`fresh: ${fresh}`);
  const { hash } = whatOf({ ...subject, cwd: subject.command.cwd, tier: subject.tier?.tier ?? null });
  try {
    return { question, answer: answer(question, subject.folder, hash) };
  } catch (error) {
    // The question stays: a red has to be marked however broken the store is.
    return run(`the records cannot be read: ${(error as Error).message}`);
  }
}

/** Decides from the store alone. Any doubt means run. */
function answer({ inputs, key, faults, hold }: Question, folder: string, what: string, now = Date.now()): Answer {
  const run = (text: string): Answer => ({ pass: null, text });
  if (faults.length > 0 || inputs === null || key === null) return run(`not reusable: ${faults.join("\n  ")}`);

  let red: string | null;
  try {
    red = redSince(folder, inputs.hash);
  } catch (error) {
    return run(`cannot tell whether these inputs failed before: ${(error as Error).message}`);
  }
  const names = recordNames(folder, what);
  const same = readRecords(
    folder,
    what,
    names.filter((name) => name.includes(`-${key.slice(0, 12)}-`)),
  ).filter((record) => record.key === key);
  // When the mark could not be written, the record of the red run may still be there.
  red ??= same.find(failed)?.at ?? null;
  if (red !== null) return run(`failed ${ago(now - Date.parse(red))}on the same inputs`);

  // Only the newest run speaks: when it proved too little, an older pass is in doubt too.
  const pass = same.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
  if (pass?.reusable === true && pass.verdict === "green" && pass.exit === 0 && pass.counts) {
    const moved = inputs.build && rebuilt(pass.build, inputs.build.state);
    if (moved) return run(`since the last run on the same inputs ${moved}`);
    const age = now - Date.parse(pass.at);
    if (age < 0) return run("the last pass comes from the future");
    if (!(age <= hold)) return run(`the last pass is ${span(age)} old`);
    const { files, tests } = pass.counts;
    const seen = [`run ${pass.id.split("-").at(-1)}`, many(files, "file"), many(tests, "test"), span(pass.ms)];
    return { pass, text: `passed ${ago(age)}on the same inputs (${seen.join(", ")})` };
  }
  if (pass) return run(`the last run on the same inputs is not reusable: ${pass.why}`);
  const [last] = readRecords(folder, what, names.slice(-1));
  if (last === undefined) return run("no run of this command is known");
  return run(`since the last run: ${differences(last.parts, inputs.parts)}`);
}

/** Names the parts that differ. */
function differences(before: Partial<RunRecord["parts"]>, now: Parts): string {
  if (before.tree === undefined) return "the project began to reuse";
  const names = (Object.keys(now) as (keyof Parts)[]).filter((name) => name !== "env" && before[name] !== now[name]);
  const [then, today] = [before.env ?? {}, now.env];
  const env = Object.keys({ ...then, ...today }).filter((name) => then[name] !== today[name]);
  const all = [...names, ...env.map((name) => `env ${name}`)];
  return `${all.join(", ") || "something a record does not show, such as a .env file, a hidden word or a terminal"} changed`;
}

/**
 * What a run that just ended is worth to a later one. A red is marked first, under the inputs before and after it, so
 * that it counts against every command on them even when no record can be written.
 */
export function settle(
  { command, project, folder, plan }: Subject,
  question: Question,
  run: { id: string; at: Date; verdict: Verdict; report: Report | null },
): Pick<Run, "key" | "reusable" | "why" | "parts" | "build"> {
  const { inputs, key } = question;
  const { report } = run;
  // Vitest rejects a file filter with no matches. A partial report or startup failure proves no such thing.
  const noFiles =
    plan.runner === "vitest" && report?.complete && report.emptySelection && !report.refusal && !report.files.length;
  const red = (run.verdict === "red" && !noFiles) || report?.failed.length || report?.files.some((file) => !file.ok);
  let after: Inputs | null = null;
  try {
    if (inputs !== null || red) after = inputsOf(command, project, plan.dotnet !== undefined);
  } catch {}
  const hashes = [inputs?.hash, after?.hash].filter((hash) => hash !== undefined);
  if (red && hashes.length === 0) say("the red run cannot be marked, since its inputs cannot be told");
  for (const hash of new Set(hashes)) {
    try {
      if (red) markRed(folder, hash, { id: run.id, at: run.at.toISOString() });
      else renewMark(folder, hash);
    } catch (error) {
      if (red) say(`the red run cannot be marked, so only its record speaks of it: ${(error as Error).message}`);
    }
  }
  const why = refusal(question, after, { ...run, project });
  if (why !== null && run.verdict === "green" && question.faults.length === 0) say(`this pass is not reused: ${why}`);
  const build = why === null && after?.build ? { build: after.build.state } : {};
  return { key, reusable: why === null, why, parts: inputs?.parts ?? null, ...build };
}

/** Why a run that just ended proves too little to be reused, or null. `after` are the inputs read again. */
function refusal(
  { faults, inputs }: Question,
  after: Inputs | null,
  { at, verdict, report, project }: { at: Date; verdict: Verdict; report: Report | null; project: Project },
): string | null {
  if (faults[0] !== undefined) return faults[0];
  if (verdict !== "green") return `it ended ${verdict}`;
  if (report === null) return "still-green sees only its exit code";
  if (report.refusal) return report.refusal;
  const show = (file: string) => (file === "" ? "a test" : pathIn(project, file));
  for (const { path, directory } of report.inputs ?? []) {
    const real = existsSync(path) ? realpathSync.native(path) : path;
    if (!inputs || !within(inputs.root, real)) return `Vitest input ${real} leads outside the checkout`;
    if (!directory && !inputs.has(real) && !real.split(/[\\/]/).includes("node_modules"))
      return `${show(path)} is neither in git nor an input`;
  }
  // A file that ends itself midway passes like this.
  const silent = report.files.find((file) => file.tests === 0);
  if (silent) return `${show(silent.file)} ran no test`;
  const tests: Tested[] = [];
  for (const { file, source, binary, began = 0 } of report.files) {
    const real = existsSync(file) ? realpathSync.native(file) : file;
    // A test class does not tell its file, so any path in a .NET project's folder stands for all its classes.
    const home = source === undefined ? null : realpathSync.native(dirname(source));
    const covers = (path: string) =>
      [file, real, source ?? file].some((one) => within(path, one)) || (home !== null && within(home, path));
    if (inputs?.noReuse.some(covers)) return `${show(file)} is in noReuse`;
    if (tierOf(pathIn(project, file), project.config) === "large") return `${show(file)} is in the large tier`;
    if (!inputs?.has(source ?? file)) return `${show(file)} is neither in git nor an input`;
    if (binary === undefined) continue;
    const built = existsSync(binary) ? realpathSync.native(binary) : binary;
    if (!after?.build?.holds(built))
      return `${show(binary)} does not lie in the bin of its project, or git does not ignore it`;
    tests.push({ folder: dirname(built), began });
  }
  // The next run would begin with this file, and this one did not.
  const written = after?.build?.written(tests) ?? null;
  if (written !== null) return `the tests wrote ${show(written)}: name it in outputs if none of them reads it`;
  const [reached] = report.reached;
  if (reached !== undefined) return `${show(reached)} reached another machine`;
  if (inputs === null || after === null) return "the inputs could not be read again after the run";
  if (after.faults[0] !== undefined) return after.faults[0];
  const passedOver = after.build?.passedOver() ?? null;
  if (passedOver !== null)
    return `${passedOver} came with a time older than the build, which may have passed over it: touch it`;
  const elsewhere = after.build?.elsewhere(tests) ?? null;
  if (elsewhere !== null)
    return `${elsewhere} was built in another place, or does not tell: delete the bin and obj of its project`;
  if (after.hash !== inputs.hash) return `${differences(inputs.parts, after.parts)} during the run`;
  // An edit that was put back leaves the hash as it was, and yet a test may have read it.
  const touched = after.touched(at.getTime());
  if (touched !== null) return `${touched} was written during the run`;
  return null;
}

const many = (count: number, thing: string) => `${count} ${thing}${count === 1 ? "" : "s"}`;
const ago = (ms: number) => (Number.isFinite(ms) ? `${span(Math.round(ms / 1000) * 1000)} ago ` : "");

function span(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 10) return `${Math.max(0, Math.round(seconds * 10) / 10)} s`;
  if (seconds < 120) return `${Math.round(seconds)} s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`;
  return seconds < 172_800 ? `${Math.floor(seconds / 3600)} h` : `${Math.floor(seconds / 86_400)} d`;
}
