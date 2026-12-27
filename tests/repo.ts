import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { world } from "./world.ts";

export const node = process.execPath;

/** A test that leaves a line behind each time it runs, and fails while the file `red` lies beside that line. */
export const counted = `import { appendFileSync, existsSync } from "node:fs";
import test from "node:test";
test("counted", () => {
  appendFileSync(process.env.COUNT + "/ran", import.meta.url + "\\n");
  if (existsSync(process.env.COUNT + "/red")) throw new Error("told to fail");
});`;

/** A committed git checkout with a `still-green.json`, whose tests can tell how often they ran. */
export function repo(
  t: TestContext,
  files: Record<string, string> = {},
  { config = {}, format = "sha1" }: { config?: object | null; format?: string } = {},
) {
  const w = world(t);
  const write = (name: string, text: string) => w.write(name, text);
  // Of the machine's own settings only these reach git: Windows, for one, would turn line ends and hide modes.
  writeFileSync(
    join(w.temp, "gitconfig"),
    "[user]\nname = t\nemail = t@example.invalid\n[init]\ndefaultBranch = main\n",
  );
  Object.assign(w.env, {
    GIT_CONFIG_GLOBAL: join(w.temp, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    COUNT: w.temp,
  });
  const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: w.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = (...args: string[]) => gitIn(w.cwd, ...args);

  git("init", "-q", `--object-format=${format}`);
  git("config", "core.filemode", "true");
  git("config", "core.autocrlf", "false");
  // Git tidies in the background after a commit; its lock file comes and goes while a test reads the folder.
  git("config", "maintenance.auto", "false");
  git("config", "gc.auto", "0");
  if (config !== null) write("still-green.json", JSON.stringify({ v: 1, project: "app", git: "tree", ...config }));
  for (const [name, text] of Object.entries(files)) write(name, text);
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "x", "--allow-empty");
  };
  commit();

  return {
    ...w,
    git,
    gitIn,
    commit,
    /** How many times a counted test has run. */
    ran: () =>
      existsSync(join(w.temp, "ran")) ? readFileSync(join(w.temp, "ran"), "utf8").trim().split("\n").length : 0,
    /** Every file below a folder with its bytes. */
    bytes: (folder: string) =>
      Object.fromEntries(
        (existsSync(folder) ? readdirSync(folder, { recursive: true, withFileTypes: true }) : [])
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
          .sort()
          .map((file) => [file, readFileSync(file, "base64")]),
      ),
  };
}
