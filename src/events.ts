import { openSync, readFileSync, writeSync } from "node:fs";

/** Where a reporter writes, one JSON object per line. The run sets it for the runner it starts. */
export const eventsVariable = "STILL_GREEN_EVENTS";

/** What a reporter tells, in any order; `end` is written once the runner has reported everything. */
export type Event =
  | { t: "run"; runtime: string }
  | { t: "file"; file: string; ok: boolean; ms: number }
  /** `skipped` counts every test that decided nothing: skipped and todo. */
  | { t: "tests"; file: string; tests: number; skipped: number }
  /** A failed test, or with an empty name the file itself. */
  | { t: "failed"; file: string; name: string; project?: string }
  | ({ t: "module" } & FileReport)
  | { t: "input"; path: string; directory: boolean }
  | { t: "refuse"; why: string }
  /** A test process connected to another machine. */
  | { t: "network"; file: string }
  | { t: "end"; emptySelection?: boolean };

/**
 * For reporters: a function that writes events. It never throws, since that would change the run it watches.
 * After a failed write it writes nothing more, so `end` is missing and the run counts as partial.
 */
export function eventWriter(path = process.env[eventsVariable]): (event: Event) => void {
  let file: number | null = null;
  try {
    if (path) file = openSync(path, "a", 0o600);
  } catch {}
  return (event) => {
    if (file === null) return;
    try {
      writeSync(file, `${JSON.stringify(event)}\n`);
    } catch {
      file = null;
    }
  };
}

export interface FileReport {
  /** A test file. For .NET a test class, as if it were a file beside its project's. */
  file: string;
  /** The file that stands for it in git, when it is none itself. */
  source?: string;
  /** The built file it ran from, and when its tests began. */
  binary?: string;
  began?: number;
  project?: string;
  matched?: boolean;
  ok: boolean;
  ms: number;
  tests: number;
  skipped: number;
}

export interface Report {
  runtime: string | null;
  files: FileReport[];
  failed: { file: string; name: string; project?: string }[];
  inputs?: { path: string; directory: boolean }[];
  refusal?: string;
  /** Files seen reaching another machine. */
  reached: string[];
  /** Folders in which still-green itself made a folder and took it out again. */
  tidied?: string[];
  /** The runner reported to its end. */
  complete: boolean;
  emptySelection?: boolean;
}

/** Never throws: a runner that wrote nothing gives an empty, incomplete report. */
export function readReport(path: string): Report {
  const files = new Map<string, FileReport>();
  const counts = new Map<string, { tests: number; skipped: number }>();
  const report: Report = { runtime: null, files: [], failed: [], reached: [], complete: false };
  for (const event of read(path)) {
    if (event.t === "run") report.runtime = event.runtime;
    else if (event.t === "file")
      files.set(event.file, { file: event.file, ok: event.ok, ms: event.ms, tests: 0, skipped: 0 });
    else if (event.t === "module") files.set(JSON.stringify([event.project, event.file]), event);
    else if (event.t === "input") {
      report.inputs ??= [];
      report.inputs.push(event);
    } else if (event.t === "refuse") report.refusal ??= event.why;
    else if (event.t === "tests") counts.set(event.file, { tests: event.tests, skipped: event.skipped });
    else if (event.t === "failed") {
      const { file, name, project } = event;
      report.failed.push(project === undefined ? { file, name } : { file, name, project });
    } else if (event.t === "network") report.reached.push(event.file);
    else if (event.t === "end") {
      report.complete = true;
      if (event.emptySelection) report.emptySelection = true;
    }
  }
  for (const { file, project } of report.failed) {
    const key = project === undefined ? file : JSON.stringify([project, file]);
    const row = files.get(key);
    if (row) row.ok = false;
    // A run that was stopped may know of a failure in a file that never ended.
    else if (!report.complete)
      files.set(key, { file, ok: false, ms: 0, tests: 0, skipped: 0, ...(project === undefined ? {} : { project }) });
  }
  report.files = [...files.values()].map((row) => ({ ...row, ...counts.get(row.file) }));
  return report;
}

function* read(path: string): Generator<Event> {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {}
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      yield JSON.parse(line) as Event;
    } catch {
      // The last line of a runner that was killed while it wrote.
    }
  }
}
