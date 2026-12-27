import { variable, which } from "./which.ts";

/**
 * Windows starts only real programs by itself. `npm`, `npx` and every package's command are `.cmd` files,
 * which need `cmd.exe` and its quoting. The quoting follows cross-spawn.
 */
export function forWindows(
  program: string,
  args: string[],
  where: { cwd: string; env: NodeJS.ProcessEnv },
): { program: string; args: string[]; verbatim?: true } {
  const file = which(program, where);
  if (file === null || !/\.(cmd|bat)$/i.test(file)) return { program, args };
  // A package's command file hands its arguments to a second command line.
  const twice = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(file);
  const line = [caret(file), ...args.map((arg) => quote(arg, twice))].join(" ");
  return {
    program: variable(where.env, "COMSPEC") ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    verbatim: true,
  };
}

const caret = (text: string) => text.replace(/([()\][%!^"`<>&|;, *?])/g, "^$1");

function quote(arg: string, twice: boolean): string {
  // Backslashes before a quote, or before the closing quote, are doubled.
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return twice ? caret(caret(quoted)) : caret(quoted);
}
