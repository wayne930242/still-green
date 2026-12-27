import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunRecord } from "./record.ts";

export const projectFolder = (_env: NodeJS.ProcessEnv, project: string, cwd = process.cwd()) => join(cwd, project);

export function writeRecord(folder: string, record: RunRecord): string {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "record.json"), JSON.stringify(record));
  return join(folder, "record.json");
}

export const readRecords = (folder: string, _what: string): RunRecord[] =>
  readdirSync(folder).map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as RunRecord);

export function prune(_folder: string, _now?: number, _limit?: { days: number; bytes: number }): void {}
