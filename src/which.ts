import { existsSync } from "node:fs";
import { basename, delimiter, extname, join, resolve } from "node:path";

interface Where {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** The file a program name stands for, or null. */
export function which(program: string, { cwd, env }: Where): string | null {
  const folders = basename(program) === program ? (variable(env, "PATH") ?? "").split(delimiter) : [""];
  for (const folder of folders) {
    for (const ending of endings(program, env)) {
      const file = resolve(cwd, join(folder, program + ending));
      if (existsSync(file)) return file;
    }
  }
  return null;
}

function endings(program: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== "win32") return [""];
  const usual = (variable(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";");
  return extname(program) === "" ? usual : ["", ...usual];
}

/** Windows ignores the case of a name and writes `Path`; a copy of `process.env` does not ignore it. */
export function variable(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== "win32") return env[name];
  return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}
