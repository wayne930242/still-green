import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { type Adapter, hidden, nameOnly, type Plan, shown } from "../adapter.ts";

/** Any other command: its exit code and time, and of its words only option names and paths that exist. */
export const other = ({ argv, cwd }: Parameters<Adapter>[0]): Plan => ({
  runner: basename(argv[0] ?? ""),
  argv,
  reports: false,
  watch: false,
  args: argv.slice(1).map((word) => {
    if (word.startsWith("-")) return nameOnly(word);
    return existsSync(resolve(cwd, word)) ? shown(word) : hidden(word);
  }),
  select: [],
  shard: null,
  workers: null,
  typed: { files: false, names: false },
});
