import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import VitestReporter from "../reporters/vitest.ts";

// Resolve from Vitest's own entry, not from still-green's installation.
const entry = process.env.STILL_GREEN_VITEST ?? "";
delete process.env.STILL_GREEN_VITEST;
const words = process.argv.slice(2);
const local = createRequire(entry);
if (process.env.STILL_GREEN_WATCH) local(process.env.STILL_GREEN_WATCH);
const load = (name: string) => import(pathToFileURL(local.resolve(name)).href);
try {
  const { parseCLI, startVitest, version } = await load("vitest/node");
  const { normalize } = await load("pathe");
  const { filter, options } = parseCLI(["vitest", ...words]);
  // These normalizations live in the CLI's start(), not in parseCLI.
  if (options.exclude) {
    options.cliExclude = [options.exclude].flat();
    delete options.exclude;
  }
  if (filter.some((file: string) => file.includes(":"))) options.includeTaskLocation ??= true;
  if (typeof options.typecheck?.only === "boolean") options.typecheck.enabled ??= true;
  const cli = options.reporter;
  if (cli?.length) {
    const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
    cli.push(fileURLToPath(new URL(`../reporters/vitest.${ext}`, import.meta.url)));
  }
  const plugin = {
    name: "still-green",
    async config(config: { test?: { reporters?: unknown[] | string } }) {
      if (cli?.length) return;
      const reporters: unknown[] = [];
      const theirs = config.test?.reporters;
      if (!theirs || (Array.isArray(theirs) && !theirs.length)) {
        reporters.push(version.startsWith("4.") && (await load("std-env")).isAgent ? "agent" : "default");
        if (process.env.GITHUB_ACTIONS === "true") reporters.push("github-actions");
      }
      // Vite merges arrays. configureVitest does not run for an override plugin.
      reporters.push(new VitestReporter());
      return { test: { reporters } };
    },
  };
  const ctx = await startVitest("test", filter.map(normalize), options, { plugins: [plugin] });
  if (!ctx.shouldKeepServer()) await ctx.exit();
} catch (error) {
  console.error("\nStartup Error", error);
  process.exit(process.exitCode ?? 1);
}
