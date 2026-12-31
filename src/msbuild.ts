import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { within } from "./tree.ts";

/** Words for MSBuild that change how it works and not what it builds. */
export const harmless =
  /^[-/]{1,2}(m|maxcpucount|nr|nodereuse|nologo|tl|terminallogger|clp|consoleloggerparameters)(:.*)?$/i;

export const withoutComments = (xml: string) => xml.replace(/<!--.*?-->/gs, "");

const entities: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

/** The value of an XML attribute or text. */
export const plain = (value: string) =>
  value.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex, decimal, name) =>
    name ? (entities[name] ?? whole) : String.fromCodePoint(hex ? Number.parseInt(hex, 16) : Number(decimal)),
  );

interface Value {
  tag: string;
  /** The attribute, or the element again for its text. */
  name: string;
  value: string;
}

function valuesOf(xml: string): Value[] {
  const values: Value[] = [];
  const element = /<([\w.:-]+)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>([^<]*)/g;
  for (const [, tag = "", words = "", text = ""] of xml.matchAll(element)) {
    for (const [, name = "", double, single] of words.matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
      values.push({ tag, name, value: plain(double ?? single ?? "") });
    if (text.trim() !== "") values.push({ tag, name: tag, value: plain(text) });
  }
  return values;
}

/** These name a place in what is built or packed, or take files away. */
const placing = /^(PackagePath|TargetPath|Link|LogicalName|Remove|Exclude)$/i;
/** The folders whose place is known, at the start of a path. */
const known = /^\$\((MSBuildThisFileDirectory|MSBuildProjectDirectory|ProjectDir)\)\/?/i;
/** A `..` behind a value that MSBuild works out. */
const unknownParent = /[$@%]\(.*(?<![\w.])\.\.(?![\w.])/s;
const search = /\$\(\[MSBuild\]::Get(PathOfFile|DirectoryNameOfFile)Above\(((?:\s*'[^']*'\s*,?)*)\s*\)\s*\)/gi;

interface Place {
  /** The folder of the file. */
  folder: string;
  /** The folders of the projects that may read it: most paths in a `.props` or `.targets` file begin there. */
  homes: string[];
  root: string;
}

/**
 * Why a file of MSBuild's may make a build depend on more than the checkout, or null. It works nothing out: what it
 * cannot follow is a reason too, since that costs a run and a guess could cost a false pass.
 */
export function strays(file: string, text: string, place: Place, env: NodeJS.ProcessEnv): string | null {
  const solution = /\.sln$/i.test(file);
  const xml = solution ? text : withoutComments(text);
  if (!solution && /<!(\[CDATA\[|DOCTYPE)/i.test(xml)) return "holds what still-green cannot read";
  // An environment variable is a property too. The key holds its value, but not the file it may name, and a build that
  // is up to date does not see that it changed. Windows gives `OS` to everyone, always the same.
  const given = new Set(Object.keys(env).map((name) => name.toLowerCase()));
  given.delete("os");
  for (const [, name = ""] of xml.matchAll(/\$\(\s*(\w+)\s*[).[]/g))
    if (given.has(name.toLowerCase())) return `takes ${name} from the environment`;
  if (/GetEnvironmentVariable|ExpandEnvironmentVariables|GetRegistryValue|\$\(Registry:/i.test(xml))
    return "asks for a setting of the machine";

  const values = solution
    ? [...text.matchAll(/"([^"\n]*)"/g)].map(([, value = ""]) => ({ tag: "", name: "", value }))
    : valuesOf(xml);
  for (const { tag, name, value } of values) {
    if (/^Build(ProjectReferences|Reference)$/i.test(name) && !/^\s*true\s*$/i.test(value))
      return "leaves out the build of a project it refers to";
    if (placing.test(name)) continue;
    const slashed = value.replaceAll("\\", "/");
    const rest = slashed.replace(search, (call, kind: string, words: string) => found(kind, words, place) ?? call);
    if (/::Get\w+Above\b/i.test(rest)) return `looks for a file above it that is not in the checkout: ${value.trim()}`;
    if (/^Import$/i.test(tag) && name === "Project" && !/\.(\w*proj|props|targets)$/i.test(rest.trim()))
      return `takes in ${value.trim()}, which still-green does not read`;
    const parts = /^Condition$/i.test(name)
      ? [...rest.matchAll(/'([^']*)'/g)].map(([, part = ""]) => part)
      : rest.split(/^Command$/i.test(name) ? /[\s;"'=]+/ : ";");
    for (const part of parts) {
      const why = strayed(part.trim(), place, /^HintPath$/i.test(name) || /^Reference$/i.test(tag));
      if (why !== null) return why;
    }
  }
  return null;
}

/** What stands for `Get…Above` when it finds its file in the checkout, else null. */
function found(kind: string, words: string, { folder, homes, root }: Place): string | null {
  const given = [...words.matchAll(/'([^']*)'/g)].map(([, word = ""]) => word);
  const file = /^Path/i.test(kind);
  const [name = "", start = "$(MSBuildThisFileDirectory)"] = file ? given : given.reverse();
  const way = start.replace(known, "./");
  if (name === "" || /[$@%]\(/.test(name + way)) return null;
  const bases = /^\$\(MSBuildThisFileDirectory\)/i.test(start) ? [folder] : [folder, ...homes];
  const inside = bases.every((base) => {
    for (let at = resolve(base, way); within(root, at); at = dirname(at)) {
      if (existsSync(join(at, name))) return true;
      if (dirname(at) === at) break;
    }
    return false;
  });
  // Of a folder the way there stays unknown, and so does a `..` behind it.
  return inside ? (file ? name : "$(found)") : null;
}

function strayed(path: string, { folder, homes, root }: Place, assembly: boolean): string | null {
  const way = path.replace(known, "./");
  // Whoever built it, this command may not build it again.
  if (/(^|\/)(bin|obj)\//i.test(way) && (assembly || /(^|\/|\))\.\.\//.test(way)))
    return `names ${path}, which another build made`;
  if (unknownParent.test(way)) return `names ${path}, which may lie outside the checkout`;
  const fixed = way.replace(/[^/]*([*?]|[$@%]\().*$/s, "");
  if (fixed === "/" || !(/(^|\/)\.\.(\/|$)/.test(fixed) || isAbsolute(fixed))) return null;
  const bases = /^\$\(MSBuildThisFileDirectory\)/i.test(path) ? [folder] : [folder, ...homes];
  const outside = bases.map((base) => resolve(base, fixed)).some((to) => !within(root, to) && existsSync(to));
  return outside ? `names ${path}, outside the checkout` : null;
}
