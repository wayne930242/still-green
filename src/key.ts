import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { arch, platform, release } from "node:os";
import { basename, relative, sep } from "node:path";
import type { Command } from "./child.ts";
import type { Project } from "./config.ts";
import { type Build, readBuild } from "./dotnet.ts";
import { environment } from "./env.ts";
import { matching, readIgnored } from "./ignored.ts";
import { readPackages } from "./packages.ts";
import { version } from "./tool.ts";
import { readCheckout } from "./tree.ts";
import { which } from "./which.ts";
import { forWindows } from "./windows.ts";

/** What a record shows of the inputs: enough to say which part changed, and no value. */
export interface Parts {
  runtime: string;
  os: string;
  tool: string;
  /** The project's folder in the checkout. */
  folder: string;
  tree: string;
  /** null when the config says that no test reads it. */
  commit: string | null;
  /** A test may ask git which files it tracks. */
  untracked: string;
  config: string;
  packages: string;
  inputs: string;
  facts: string;
  /** For .NET: its versions, and settings outside the checkout. */
  dotnet?: string;
  zone: string;
  /** Four hexadecimal digits of each variable that counts. */
  env: Record<string, string>;
}

/** Everything that may decide how tests end, apart from the command. */
export interface Inputs {
  /** The checkout they are in. */
  root: string;
  hash: string;
  parts: Parts;
  /** Why these inputs prove nothing. The hash is as good as it can be, so that a red can be marked under it. */
  faults: string[];
  /** Whether a file is among them. */
  has: (file: string) => boolean;
  /** One of them that was written at that time or later, or null. */
  touched: (since: number) => string | null;
  /** Files, and folders of files, whose tests depend on more than these inputs, by the config. */
  noReuse: string[];
  /** For .NET only. */
  build: Build | null;
}

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const short = (value: unknown) => digest(value).slice(0, 8);

/** Throws when git, Node or a file cannot be asked. */
export function inputsOf(command: Command, project: Project, dotnet = false): Inputs {
  const { config } = project;
  const checkout = readCheckout(project.root, command.env);
  const ignored = readIgnored(checkout, project, dotnet);
  const build = dotnet ? readBuild(command, checkout, ignored.builds, ignored.spare) : null;
  const packages = readPackages(checkout.root, ignored.modules);
  const facts = (config?.facts ?? []).map((fact) => factOf(fact, project.root, command.env));
  const env = environment(command.env, config?.ignoreEnv);
  const [versions, cpu] = runtimeOf(command);
  const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions();
  const machine = [platform(), arch(), release(), process.getuid?.(), process.umask()];
  const commit = config?.git === "tree" ? null : checkout.commit;
  const tool = version();
  // Two packages of one checkout may share all the rest.
  const folder = relative(checkout.root, realpathSync.native(project.root)).split(sep).join("/") || ".";
  const listed = matching(project.root, config?.noReuse);

  const hash = digest([
    ...[tool, folder, checkout.tree, checkout.untracked, commit, config],
    ...[packages.digest, ignored.inputs, ignored.secrets, facts, env],
    ...[versions, cpu, timeZone, locale, machine],
    ...(build ? [build.outside] : []),
  ]);
  const parts = {
    runtime: `node ${versions.node}`,
    os: `${platform()} ${arch()} ${release()}`,
    tool,
    folder,
    tree: checkout.tree,
    commit,
    untracked: short(checkout.untracked),
    config: short(config),
    packages: short(packages.digest),
    inputs: short(ignored.inputs),
    facts: short(facts),
    ...(build ? { dotnet: short(build.outside) } : {}),
    zone: timeZone,
    env: Object.fromEntries(env.map(([name, value]) => [name, digest(value).slice(0, 4)])),
  };
  const faults = [
    ...[...checkout.faults, ...ignored.faults, ...packages.faults, ...(build?.faults ?? [])],
    ...facts.flatMap(({ fault }) => fault ?? []),
    ...listed.filter(({ paths }) => paths.length === 0).map(({ entry }) => `noReuse ${entry} matches nothing`),
    ...(config?.tiers?.large?.files ?? [])
      // A pattern may wait for its first file; a plain path that names none is a slip.
      .filter((entry) => !/[*?[{(!]/.test(entry) && !ignored.holds(entry))
      .map((entry) => `tiers.large.files ${entry} matches nothing`),
    ...(command.env.NODE_PATH ? ["NODE_PATH leads to modules still-green does not know"] : []),
  ];
  // A disk that takes any letter case finds an entry that the names of the files would not match.
  const real = (path: string) => (existsSync(path) ? realpathSync.native(path) : path);
  const noReuse = listed.flatMap(({ paths }) => paths.flatMap((path) => [path, real(path)]));
  const { has, touched } = ignored;
  return { root: checkout.root, hash, parts, faults, has, touched, noReuse, build };
}

/** The Node that will run the tests, which may be another one than ours. */
function runtimeOf({ argv: [program = ""], cwd, env }: Command): [NodeJS.ProcessVersions, string] {
  // Any other program is never started to ask it something: it might run the tests.
  const node = /^node(\.exe)?$/i.test(basename(program)) ? program : "node";
  const file = which(node, { cwd, env });
  if (file !== null && realpathSync(file) === realpathSync(process.execPath)) return [process.versions, process.arch];
  const asked = spawnSync(node, ["-p", "JSON.stringify([process.versions, process.arch])"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (asked.status !== 0) throw new Error(`${node} does not say its version`);
  return JSON.parse(asked.stdout.trimEnd().split("\n").at(-1) ?? "");
}

function factOf(fact: string[], cwd: string, env: NodeJS.ProcessEnv): { said: string; fault?: string } {
  const [program = "", ...args] = fact;
  const how = process.platform === "win32" ? forWindows(program, args, { cwd, env }) : { program, args };
  const verbatim = "verbatim" in how ? { windowsVerbatimArguments: true } : {};
  const asked = spawnSync(how.program, how.args, { cwd, env, encoding: "utf8", timeout: 10_000, ...verbatim });
  const said = `${asked.stdout}${asked.stderr}`;
  if (asked.status === 0) return { said };
  return { said, fault: `the fact ${fact.join(" ")} ended ${asked.status ?? asked.error?.message ?? asked.signal}` };
}
