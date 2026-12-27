import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Which tests belong to a tier, by the marks each runner already has, and how long a pass of it holds. */
export interface Tier {
  files?: string[];
  project?: string[];
  category?: string[];
  marker?: string[];
  reuse?: string | false;
}

/** `still-green.json`. */
export interface Config {
  v: 1;
  project?: string;
  git?: "commit" | "tree";
  inputs?: string[];
  outputs?: string[];
  noReuse?: string[];
  ignoreEnv?: string[];
  facts?: string[][];
  tiers?: Record<string, Tier>;
  small?: { file?: string; network?: "report" | "refuse"; reuse?: string | false };
  budget?: string;
}

export interface Project {
  /** The folder paths in a record are relative to. */
  root: string;
  name: string;
  config: Config | null;
}

const fileName = "still-green.json";

/** The project of a folder: the nearest config up to the git root, else the git root, else the folder itself. */
export function findProject(cwd: string): Project {
  for (let folder = cwd; ; folder = dirname(folder)) {
    const file = join(folder, fileName);
    if (existsSync(file)) {
      const config = readConfig(file);
      return { root: folder, name: config.project ?? nameOf(folder), config };
    }
    if (existsSync(join(folder, ".git"))) return { root: folder, name: nameOf(folder), config: null };
    if (dirname(folder) === folder) return { root: cwd, name: nameOf(cwd), config: null };
  }
}

/** Two worktrees have two folder names and one package name. */
function nameOf(folder: string): string {
  try {
    const { name } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { name?: unknown };
    if (typeof name === "string" && name !== "") return name;
  } catch {}
  return basename(folder) || "root";
}

/** `30s`, `10m`, `24h` or `7d` in milliseconds, or null. */
export function milliseconds(text: string): number | null {
  const [, count, unit] = /^(\d+)(s|m|h|d)$/.exec(text) ?? [];
  return count === undefined
    ? null
    : Number(count) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[unit as "s" | "m" | "h" | "d"];
}

type Check = (value: unknown) => boolean;
const text: Check = (value) => typeof value === "string" && value !== "";
const duration: Check = (value) => typeof value === "string" && milliseconds(value) !== null;
const reuse: Check = (value) => value === false || duration(value);
const list =
  (of: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(of);
const one =
  (...of: unknown[]): Check =>
  (value) =>
    of.includes(value);

const tier: Record<keyof Tier, Check> = {
  files: list(text),
  project: list(text),
  category: list(text),
  marker: list(text),
  reuse,
};
const small: Record<keyof NonNullable<Config["small"]>, Check> = {
  file: duration,
  network: one("report", "refuse"),
  reuse,
};
const top: Record<Exclude<keyof Config, "tiers" | "small">, Check> = {
  v: one(1),
  project: text,
  git: one("commit", "tree"),
  inputs: list(text),
  outputs: list(text),
  noReuse: list(text),
  ignoreEnv: list(text),
  facts: list(list(text)),
  budget: duration,
};

/** Refuses what it does not know: a misspelt `noReuse` would otherwise allow a reuse the project forbids. */
function readConfig(file: string): Config {
  const config = asObject(JSON.parse(readFileSync(file, "utf8")), fileName);
  const { tiers = {}, small: limits = {}, ...rest } = config;
  if (rest.v === undefined) throw new Error(`${fileName}: "v": 1 is missing`);
  verify(rest, top, "");
  verify(asObject(limits, "small"), small, "small.");
  for (const [name, value] of Object.entries(asObject(tiers, "tiers"))) {
    verify(asObject(value, `tiers.${name}`), tier, `tiers.${name}.`);
  }
  return config as unknown as Config;
}

function asObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new Error(`${where} is no object`);
}

function verify(values: Record<string, unknown>, checks: Record<string, Check>, prefix: string): void {
  for (const [key, value] of Object.entries(values)) {
    const check = Object.hasOwn(checks, key) ? checks[key] : undefined;
    if (check === undefined) throw new Error(`${fileName}: unknown "${prefix}${key}"`);
    if (!check(value)) throw new Error(`${fileName}: "${prefix}${key}" cannot be ${JSON.stringify(value)}`);
  }
}
