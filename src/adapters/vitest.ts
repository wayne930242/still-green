import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { type Adapter, hidden, nameOnly, shown, type Word } from "../adapter.ts";
import { which } from "../which.ts";
import { other } from "./other.ts";

const program = (word = "") => basename(word).replace(/\.(cmd|exe)$/i, "");
const plain =
  /^(?:-w|-h|-v|--(?:watch|ui|browser|standalone|help|version|merge-?reports|clear-?cache|list-?tags))(?:[.=]|$)/i;
const valued = new Set([
  "--project",
  "--shard",
  "-t",
  "--testNamePattern",
  "--reporter",
  "--outputFile",
  "--config",
  "-c",
  "--root",
  "-r",
  "--dir",
  "--exclude",
  "--maxWorkers",
  "--minWorkers",
  "--pool",
  "--environment",
  "--mode",
  "--testTimeout",
  "--hookTimeout",
  "--retry",
  "--bail",
]);
const switches = new Set([
  "--passWithNoTests",
  "--no-file-parallelism",
  "--no-isolate",
  "--silent",
  "--no-color",
  "--globals",
  "--no-cache",
]);

/** Only a local install can be identified without asking a package runner to start it. */
export const vitest: Adapter = (command) => {
  const { argv, cwd } = command;
  const first = program(argv[0]);
  const index = first === "pnpm" && argv[1] === "exec" ? 2 : first === "npx" || first === "bunx" ? 1 : 0;
  const binary = argv[index] ?? "";
  if (program(binary) !== "vitest") return null;
  const bare = { ...other(command), runner: "vitest" };
  const words = argv.slice(index + 1);
  if (words[0] !== "run" || words.some((word) => plain.test(word))) return bare;
  let entry: string;
  let version: string;
  try {
    const local = createRequire(join(cwd, "package.json"));
    const manifest = local.resolve("vitest/package.json");
    version = JSON.parse(readFileSync(manifest, "utf8")).version;
    if (!/^(?:3\.(?:[2-9]|\d{2,})|4\.\d+)\.\d+$/.test(version)) return bare;
    entry = realpathSync(join(dirname(manifest), "vitest.mjs"));
    if (index && !which(argv[0] ?? "", command)) return bare;
    if (!index) {
      const file = which(binary, command);
      if (!file) return bare;
      // pnpm's .bin shim is beside the package link, not beside its target in the store.
      if (realpathSync(file) !== entry && realpathSync(join(dirname(file), "..", "vitest", "vitest.mjs")) !== entry)
        return bare;
    }
  } catch {
    return bare;
  }
  const args: Word[] = argv.slice(0, index).map(shown);
  const select: Word[] = [];
  let shard = null;
  let workers = null;
  let names = false;
  let fault: string | undefined;
  for (let i = 1; i < words.length; i++) {
    const word = words[i] ?? "";
    if (!word.startsWith("-")) {
      select.push(fault ? hidden(word) : shown(word));
      continue;
    }
    const [flag = "", given] = word.split(/=(.*)/s, 2);
    const name = flag.replace(/(?<=[a-z])-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    // parseCLI skips CAC's validation. Leave ambiguous spellings to the actual CLI.
    if (name === "--minWorkers" && !version.startsWith("3.")) return bare;
    if (switches.has(flag)) {
      if (given !== undefined && flag !== "--silent") return bare;
      args.push(shown(word));
      continue;
    }
    if (!valued.has(flag) && !valued.has(name)) {
      if (given !== undefined || !/^(?:-u|--update|--changed|--coverage|--inspect|--inspect-brk)$/.test(flag))
        return bare;
      fault = `${flag} requires a run`;
      args.push(nameOnly(word));
      continue;
    }
    const value = given ?? words[++i] ?? "";
    if (!value || value.startsWith("-") || /^(true|false)$/.test(value)) return bare;
    if (name === "--outputFile") {
      fault = `${flag} requires a run`;
      args.push(nameOnly(`${flag}=${value}`));
      continue;
    }
    if (flag === "--shard") {
      shard = value;
      continue;
    }
    if (name === "--maxWorkers") workers = Number(value) || null;
    else if (flag === "--reporter" && !["default", "dot", "verbose"].includes(value))
      fault = "the reporter requires a run";
    if (flag === "-t" || name === "--testNamePattern") names = true;
    args.push(shown(`${flag}=${value}`));
  }
  return {
    ...bare,
    reports: true,
    vitestEntry: entry,
    args,
    select,
    shard,
    workers,
    typed: { files: false, names: !fault && !shard && names },
    version,
    ...(fault ? { fault } : {}),
  };
};
