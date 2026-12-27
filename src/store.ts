import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { RunRecord } from "./record.ts";

/*
 * <store>/<project>/runs/<what, 12 digits>/<time>-<key, 12 digits>-<random>.json   one run, one file
 *
 * What belongs to the inputs and not to one command, such as a mark that something failed on them,
 * gets its own folder beside `runs`. Such a mark has to outlive the records it speaks against.
 */

const day = 24 * 60 * 60 * 1000;
const kept = { days: 30, bytes: 200 * 1024 * 1024 };

/** Outside the checkout: a project may watch its own folder for new files. */
export function projectFolder(env: NodeJS.ProcessEnv, project: string, cwd = process.cwd()): string {
  const store = env.STILL_GREEN_DIR || join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "still-green");
  // `@scope/name` is one folder, and no name leads out of the store.
  const name = project.replace(/^@/, "").replace(/[^A-Za-z0-9._-]+/g, "-");
  return resolve(cwd, store, name.replace(/^\.+/, "") || "project");
}

export function newRunId(at: Date): string {
  return `${at.toISOString().replace(/[-:]|\.\d+Z$/g, "")}-${randomBytes(4).toString("hex")}`;
}

const runsFolder = (folder: string, what: string) => join(folder, "runs", what.slice(0, 12));

export function writeRecord(folder: string, record: RunRecord): string {
  const [time, random] = record.id.split("-");
  const name = `${time}-${record.key?.slice(0, 12) ?? "none"}-${random}.json`;
  const file = join(runsFolder(folder, record.what.hash), name);
  writeWhole(file, `${JSON.stringify(record)}\n`);
  return file;
}

/** The records of one command, oldest first. A file that cannot be read as a record counts as absent. */
export function readRecords(folder: string, what: string): RunRecord[] {
  return list(runsFolder(folder, what))
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => readRecord(join(runsFolder(folder, what), name)))
    .filter((record) => record !== null);
}

export function readRecord(file: string): RunRecord | null {
  try {
    const record = JSON.parse(readFileSync(file, "utf8")) as RunRecord | null;
    return record?.v === 1 && typeof record.id === "string" && Array.isArray(record.files) ? record : null;
  } catch {
    return null;
  }
}

/** A reader sees the whole file or none, whatever happens to the writer. */
function writeWhole(file: string, text: string): void {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}.tmp`;
  try {
    const handle = openSync(draft, "wx", 0o600);
    try {
      writeFileSync(handle, text);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    renameSync(draft, file);
  } catch (error) {
    rmSync(draft, { force: true });
    throw error;
  }
}

/** Once a day: drops runs older than 30 days, then the oldest beyond 200 MB. */
export function prune(folder: string, now = Date.now(), limit = kept): void {
  const stamp = join(folder, "pruned");
  if (now - (age(stamp) ?? 0) < day) return;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(stamp, "", { mode: 0o600 });
  utimesSync(stamp, now / 1000, now / 1000);

  let bytes = 0;
  const runs = join(folder, "runs");
  const files = list(runs)
    .flatMap((what) => list(join(runs, what)).map((name) => join(runs, what, name)))
    .flatMap((file) => {
      const stat = statSync(file, { throwIfNoEntry: false });
      return stat ? [{ file, time: stat.mtimeMs, size: stat.size }] : [];
    })
    .sort((a, b) => b.time - a.time);
  for (const { file, time, size } of files) {
    bytes += size;
    if (now - time > limit.days * day || bytes > limit.bytes) rmSync(file, { force: true });
  }
}

const age = (file: string) => statSync(file, { throwIfNoEntry: false })?.mtimeMs;

function list(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}
