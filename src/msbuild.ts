import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { within } from "./tree.ts";

/** Words for MSBuild that change how it works and not what it builds. */
export const harmless =
  /^[-/]{1,2}(m|maxcpucount|nr|nodereuse|nologo|tl|terminallogger|clp|consoleloggerparameters)(:.*)?$/i;

/** What an `.rsp` file may say besides: how much MSBuild prints. */
export const quiet = /^[-/]{1,2}(v|verbosity|ds|detailedsummary)(:.*)?$/i;

/** The lines keep their numbers. */
export const withoutComments = (xml: string) =>
  xml.replace(/<!--.*?-->/gs, (comment) => comment.replace(/[^\n]+/g, ""));

const entities: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

/** The value of an XML attribute or text. */
export const plain = (value: string) =>
  value.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex, decimal, name) =>
    name ? (entities[name] ?? whole) : String.fromCodePoint(hex ? Number.parseInt(hex, 16) : Number(decimal)),
  );

/** MSBuild's own way to write a character, and one kind of slash. */
const slashed = (value: string) =>
  value
    .replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replaceAll("\\", "/");

interface Value {
  tag: string;
  /** The attribute, or the element again for its text. */
  name: string;
  value: string;
  /** Where it stands in the file. */
  at: number;
  /** The folder a command begins in, when its element names one. */
  from?: string | undefined;
}

function valuesOf(xml: string): Value[] {
  const values: Value[] = [];
  const element = /<([\w.:-]+)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>([^<]*)/g;
  for (const { 0: whole, 1: tag = "", 2: words = "", 3: text = "", index } of xml.matchAll(element)) {
    const own: Value[] = [];
    for (const each of words.matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const [, name = "", double, single] = each;
      own.push({ tag, name, value: slashed(plain(double ?? single ?? "")), at: index + 1 + tag.length + each.index });
    }
    const from = own.find(({ name }) => /^WorkingDirectory$/i.test(name))?.value;
    values.push(...own.map((each) => ({ ...each, from })));
    if (text.trim() !== "")
      values.push({ tag, name: tag, value: slashed(plain(text)), at: index + whole.length - text.length });
  }
  return values;
}

interface Place {
  /** The folder of the file. */
  folder: string;
  /** The folders of the projects that may read it: most paths in a `.props` or `.targets` file begin there. */
  homes: string[];
  root: string;
}

/** Why a value rules out reuse. */
class Stray extends Error {}

/** These name a place in what is built or packed, or take files away. */
const placing = /^(PackagePath|TargetPath|Link|LogicalName|Remove|Exclude)$/i;
/** These name no file, whatever a function makes of them. */
const stamping =
  /(Version(Prefix|Suffix)?|Copyright|Description|ReleaseNotes|Title|Authors|Company|Product|SourceRevisionId)$/i;
const commanding = /^(Command|PreBuildEvent|PostBuildEvent)$/i;

/**
 * Why a file of MSBuild's may make a build depend on more than the checkout, or null. It works out only the few
 * functions it knows: what it cannot follow is a reason too, since that costs a run and a guess could cost a false
 * pass.
 */
export function strays(file: string, text: string, place: Place, env: NodeJS.ProcessEnv): string | null {
  const solution = /\.sln$/i.test(file);
  const xml = solution ? text : withoutComments(text);
  if (!solution && /<!(\[CDATA\[|DOCTYPE)/i.test(xml)) return "holds what still-green cannot read";
  // An environment variable is a property too. The key holds its value, but not the file it may name, and a build that
  // is up to date does not see that it changed. Windows gives `OS` to everyone, always the same.
  const given = new Set(Object.keys(env).map((name) => name.toLowerCase()));
  given.delete("os");

  const values: Value[] = solution
    ? [...text.matchAll(/"([^"\n]*)"/g)].map(({ 1: value = "", index }) => ({
        tag: "",
        name: "",
        value: slashed(value),
        at: index,
      }))
    : valuesOf(xml);
  // A command may be put together from properties of the same file.
  const parts = new Set(
    values
      .filter(({ name }) => commanding.test(name))
      .flatMap(({ value }) => [...value.matchAll(/\$\(\s*([\w-]+)/g)].map(([, name = ""]) => name.toLowerCase())),
  );
  for (const each of values) {
    // What the build only prints decides nothing.
    if (/^(Message|Warning|Error)$/i.test(each.tag) && /^Text$/i.test(each.name)) continue;
    try {
      const part = each.name === each.tag && parts.has(each.name.toLowerCase());
      check(each, commanding.test(each.name) || part, given, place);
    } catch (error) {
      if (!(error instanceof Stray)) throw error;
      return `${error.message} (line ${xml.slice(0, each.at).split("\n").length})`;
    }
  }
  return null;
}

/** Throws a `Stray` for a value that may lead out of the checkout. */
function check({ tag, name, value, from = "" }: Value, command: boolean, given: Set<string>, place: Place): void {
  for (const [, property = ""] of value.matchAll(/\$\(\s*(\w+)\s*[).[]/g))
    if (given.has(property.toLowerCase())) throw new Stray(`takes ${property} from the environment`);
  if (/(Get|Expand)EnvironmentVariable|GetRegistryValue|\$\(\s*(Registry:|MSBuildProgramFiles32\b)/i.test(value))
    throw new Stray("asks for a setting of the machine");
  if (/^Build(ProjectReferences|Reference)$/i.test(name) && !/^\s*true\s*$/i.test(value))
    throw new Stray("leaves out the build of a project it refers to");
  if (placing.test(name)) return;
  const text = read(value, place, stamping.test(name));
  if (command) {
    follow(text, read(from, place), place);
    if (commanding.test(name)) return;
  }
  if (/^Import$/i.test(tag) && name === "Project" && !/\.(\w*proj|projitems|props|targets)$/i.test(text.trim()))
    throw new Stray(`takes in ${value.trim()}, which still-green does not read`);
  const paths = /^Condition$/i.test(name)
    ? [...text.matchAll(/'([^']*)'/g)].map(([, part = ""]) => part)
    : text.split(/[;=]/);
  const assembly = /^HintPath$/i.test(name) || /^Reference$/i.test(tag);
  for (const path of paths) {
    // A property that a command takes may be a path with a space in it, or words of the command.
    const one = command ? single(path.trim()) : path.trim();
    // With quotes or an option in it, it is words, and `follow` has looked at each one that does not begin at the top.
    if (command && /["']|(^|\s)-/.test(path.trim()) && !isAbsolute(one) && !/^[a-z]:/i.test(one)) continue;
    inside(one, place, assembly ? "assembly" : "path");
  }
}

/** The folders whose place is known, at the start of a path. */
const known = /^\$\((MSBuildThisFileDirectory|MSBuildProjectDirectory|ProjectDir)\)\/?/i;
/** Properties that hold a place by their name. A part cut out of one may be a place above it. */
const placed = /\$\([\w-]*(Dir|Directory|Folder|Path|Root)\)/i;
const parent = /(?<![\w.])\.\.(?![\w.])/;

/**
 * Throws when a path leads out of the checkout, or may do so. One that is not there counts in a command only when it
 * goes up, since `/p` may be an option.
 */
function inside(path: string, { folder, homes, root }: Place, kind: "path" | "assembly" | "command" = "path"): void {
  if (path === "/dev/null") return;
  const way = path.replace(known, "./");
  // Whoever built it, this command may not build it again.
  if (/(^|\/)(bin|obj)\//i.test(way) && (kind === "assembly" || /(^|\/|\))\.\.\//.test(way)))
    throw new Stray(`names ${path}, which another build made`);
  // A `..` beside a value that MSBuild works out.
  const unknown = way.search(/[$@%]\(/);
  if (unknown >= 0 && (parent.test(way.slice(unknown)) || /(^|\/)\.\.[$@%]\(/.test(way)))
    throw new Stray(`names ${path}, which may lie outside the checkout`);
  const open = way.search(/[*?]|[$@%]\(/);
  const fixed = open < 0 ? way : way.slice(0, way.lastIndexOf("/", open) + 1);
  const up = /(^|\/)\.\.(\/|$)/.test(fixed);
  if (/^\/+$/.test(fixed) || !(up || isAbsolute(fixed))) return;
  const own = /^\$\(MSBuildThisFileDirectory\)/i.test(path);
  // A command runs in the folder of the project.
  const bases = own ? [folder] : kind === "command" && homes.length > 0 ? homes : [folder, ...homes];
  const sure = kind === "command" && up;
  if (bases.map((base) => resolve(base, fixed)).some((to) => !within(root, to) && (sure || existsSync(to))))
    throw new Stray(`names ${path}, outside the checkout`);
}

/** Paths put together as .NET does: one that begins at a known place or at the top begins anew. */
const joined = (parts: string[]) =>
  parts.reduce((way, part) => {
    if (way === "" || known.test(part) || /^(\/|[a-z]:)/i.test(part)) return part;
    return part === "" ? way : `${way.replace(/\/$/, "")}/${part}`;
  }, "");

/** Where the parenthesis ends that was opened before `at`. */
function closing(text: string, at: number): number {
  for (let [i, depth] = [at, 1]; i < text.length; i++) {
    const sign = text[i] ?? "";
    if (/["'`]/.test(sign)) {
      i = text.indexOf(sign, i + 1);
      if (i < 0) break;
    } else if (sign === "(") depth++;
    else if (sign === ")" && --depth === 0) return i;
  }
  throw new Stray(`holds ${text.trim()}, which still-green cannot read`);
}

/** Functions that join paths or tidy them up. */
const joins =
  /^\[(MSBuild\]::(NormalizeDirectory|NormalizePath|EnsureTrailingSlash)|System\.IO\.Path\]::(Combine|GetFullPath))$/i;
/** Functions that give a text, a number, a time or an answer, and never a place that is not in their arguments. */
const placeless = [
  /^\[System\.(String|Char|Boolean|Byte|Decimal|Double|Single|U?Int(16|32|64)|Math|Convert|Version|Guid)\]::/i,
  /^\[System\.(DateTime|DateTimeOffset|TimeSpan|StringComparison|StringComparer|OperatingSystem)\]::/i,
  /^\[System\.(Globalization|Text\.RegularExpressions)\.\w+\]::/i,
  /^\[System\.Runtime\.InteropServices\.(RuntimeInformation|OSPlatform|Architecture)\]::/i,
  /^\[System\.Environment\]::(NewLine|OSVersion|Version|ProcessorCount|Is64Bit\w+|MachineName|UserName)$/i,
  /^\[System\.IO\.Path\]::(GetFileName(WithoutExtension)?|(Get|Has|Change)Extension|IsPathRooted|PathSeparator)$/i,
  /^\[System\.IO\.(File|Directory)\]::Exists$/i,
  /^\[MSBuild\]::(Add|Subtract|Multiply|Divide|Modulo|Bitwise\w+|Escape|Unescape|ValueOrDefault)$/i,
  /^\[MSBuild\]::(Version\w+|IsOS\w+|GetTarget(Framework|Platform)\w+|IsTargetFrameworkCompatible)$/i,
  /^\[MSBuild\]::(StableStringHash|AreFeaturesEnabled)$/i,
];
/** What may be asked of a place without leaving it: no slash at its end, other slashes, or a number or an answer. */
const keeping = [
  /^\.(TrimEnd|Replace)\([\s"'`/,]*\)\s*/i,
  /^\.((ToString|Trim)\(\)|Length)\s*/i,
  // In other letters a place may be another one, but not for a question about it.
  /^\.To(Lower|Upper)(Invariant)?\(\)(?=\.(Contains|StartsWith|EndsWith|Equals|IndexOf)\()/i,
  /^\.(Contains|StartsWith|EndsWith|Equals|IndexOf)\(([^()$]|\$\([^()]*\))*\)\s*/i,
];

/** Whether the members asked of a place leave it where it is. */
function keeps(members: string): boolean {
  const first = keeping.map((each) => each.exec(members)?.[0]).find((each) => each !== undefined);
  return members === "" || (first !== undefined && keeps(members.slice(first.length)));
}

/**
 * Works out the `$(…)` of a value as far as places go: what is left is text and names of properties. A function it
 * does not know throws, unless the value is a stamp, which names no file.
 */
function read(value: string, place: Place, stamp = false): string {
  let text = "";
  let at = 0;
  for (let from = value.indexOf("$("); from >= 0; from = value.indexOf("$(", at)) {
    const to = closing(value, from + 2);
    text += value.slice(at, from) + call(value.slice(from + 2, to), place, stamp);
    at = to + 1;
  }
  return text + value.slice(at);
}

/** What stands for the inside of one `$(…)`. */
function call(inner: string, place: Place, stamp: boolean): string {
  const [, property = "", members = ""] = /^\s*([\w-]+)\s*((?:[.[].*)?)$/s.exec(inner) ?? [];
  if (property !== "") return after(`$(${property})`, members, place);
  const [, type = "", member = "", rest = ""] = /^\s*\[([\w.]+)\]::\s*(\w+)\s*(.*)$/s.exec(inner) ?? [];
  const name = `[${type}]::${member}`;
  const end = rest.startsWith("(") ? closing(rest, 1) : -1;
  const looks = /^\[System\.IO\.(File|Directory)\]::(Exists|ReadAll\w+)$/i.test(name);
  const args = end < 0 ? [] : listed(read(rest.slice(1, end), place, stamp && !looks));
  const tail = rest.slice(end + 1);

  if (/^\[MSBuild\]::Get(PathOfFile|DirectoryNameOfFile)Above$/i.test(name))
    return after(found(/PathOfFile/i.test(name), args, inner, place), tail, place, true);
  if (/^\[System\.IO\.Path\]::(Alt)?DirectorySeparatorChar$/i.test(name)) return after("/", tail, place, true);
  if (joins.test(name)) {
    // The second word of `GetFullPath` is the folder that the first one begins in.
    const way = joined(/GetFullPath$/i.test(name) ? args.reverse() : args);
    const folder = way !== "" && /(NormalizeDirectory|EnsureTrailingSlash)$/i.test(name);
    return after(folder ? `${way}/` : way, tail, place, true);
  }

  const stamps = stamp && type !== "" && (looks || !/^\[System\.(IO|Environment)\b/i.test(name));
  const path = placed.test(args.join(" "));
  const cuts = path && /\.Regex\]::(Replace|Split|Match)/i.test(name);
  if (cuts || !(stamps || placeless.some((each) => each.test(name))))
    throw new Stray(`uses $(${inner.trim()}), which still-green cannot follow`);
  for (const arg of args) {
    if (!looks && parent.test(arg)) throw new Stray(`uses $(${inner.trim()}), which may lie outside the checkout`);
    inside(arg, place);
  }
  // A name without its folder is no place any more.
  return after(path && !looks && !/::Get(FileName|Extension)/i.test(name) ? "$(ResultPath)" : "$(value)", tail, place);
}

/** The arguments of a call, without their quotes. */
const listed = (words: string) =>
  [...words.matchAll(/\s*(?:(["'`])(.*?)\1|([^,]*?))\s*(?:,|$)/gs)]
    .filter(([whole]) => whole !== "")
    .map(([, , quoted, bare = ""]) => quoted ?? bare);

/** What a value is after the members that are asked of it, such as `.Replace('a', 'b')`. */
function after(value: string, members: string, place: Place, path = placed.test(value)): string {
  if (members.trim() === "") return value;
  const words = read(members.trim(), place);
  if (parent.test(words) || (path && !keeps(words)))
    throw new Stray(`uses ${value} with ${members.trim()}, which still-green cannot follow`);
  for (const [, , word = ""] of words.matchAll(/(["'`])(.*?)\1/gs)) inside(word, place);
  return path ? value : "$(value)";
}

/** What stands for `Get…Above` when it finds its file in the checkout. */
function found(file: boolean, args: string[], inner: string, { folder, homes, root }: Place): string {
  const [name = "", start = "$(MSBuildThisFileDirectory)"] = file ? args : [args[1], args[0]];
  const way = start.replace(known, "./");
  const bases = /^\$\(MSBuildThisFileDirectory\)/i.test(start) ? [folder] : [folder, ...homes];
  const lies = bases.every((base) => {
    for (let at = resolve(base, way); within(root, at); at = dirname(at)) {
      if (existsSync(join(at, name))) return true;
      if (dirname(at) === at) break;
    }
    return false;
  });
  if (name === "" || /[$@%]\(/.test(name + way) || !lies)
    throw new Stray(`looks for a file above it that is not in the checkout: $(${inner.trim()})`);
  // The way there stays unknown, and so does a `..` behind it.
  return file ? `$(FoundRoot)/${name}` : "$(FoundRoot)";
}

/** A program of the system at the start of a command. They are left open like those on `PATH`. */
const system = /^\/(usr\/)?bin\/[\w.+-]+(?=\s|$)/;
/** Text of a command as one path: a `..` behind a space begins another word, which is looked at by itself. */
const single = (text: string) => text.replace(system, "").replace(/(\s)(?:\.\.\/)*\.\.(?![\w.])/g, "$1-");

/** A word of a command, cut where a path may begin: behind an option such as `-I`, or behind one of `:,=@`. */
const pathsOf = (word: string) => [
  ...word
    .split(/(?=\.\.(?:\/|$)|\/|~|[a-z]:\/|\$\()(?<=^-+\w*|[:,=@])(?<!(?:^|[:,=@])[a-z]:)/i)
    .map((part) => part.replace(/[:,=@]$/, ""))
    .flatMap((part) => [part, ...part.split(",").slice(0, -1)]),
  // `-IC:/x` may be a drive behind an option.
  ...(/[a-z]:\/.*$/is.exec(word) ?? []),
];

/** What may be one path in a command although it holds spaces or other signs: quoted text, and `a\ b`. */
function wholes(command: string): string[] {
  const words = [...command.matchAll(/(?:"[^"\n]*"|'[^'\n]*'|\/ (?=\S)|[^\s"'<>;&|])+/g)]
    // With quotes only around it and no other sign in it, a word is looked at like any other.
    .filter(([word]) => /["'].*[\s;&|`=<>()]|[^"']["']+[^"']|\/ /.test(word))
    .map(([word]) => word.replace(/["']/g, "").replaceAll("/ ", " "));
  // Quotes may stand within quotes, so what lies between any two counts too.
  const between = command.split("\n").flatMap((line) => line.split(/["']/).slice(1, -1));
  const texts = [...words, ...between.filter((text) => /[\s;&|`=<>()]/.test(text))];
  return texts.flatMap((text) => text.split(";"));
}

/** Throws when a word of a command leads out of the checkout, or may do so. `from` is the folder it begins in. */
function follow(command: string, from: string, place: Place): void {
  // After a `cd` in parentheses the old folder counts again, so each word has to stay inside from every one.
  const folders = ["", from];
  const whole = wholes(command);
  for (const line of command.split(/[\n;&|`]+/)) {
    const [first = "", ...rest] = line
      .split(/[\s"'=<>]+/)
      .map((word) => word.replace(/^\(+/, "").replace(/^([^(]*?)\)+$/, "$1"))
      .filter(Boolean);
    const words = system.test(first) ? rest : [first, ...rest];
    for (const word of words) {
      if (word.includes("://")) throw new Stray(`names ${word} in a command, which may answer otherwise each time`);
      for (const path of pathsOf(word)) {
        // `%A%` and `%A:~0,9%` are variables, `%Y%m%d` and `%h:%s` are formats.
        if (/^~|\$\{?[a-z_]|%[a-z_][\w()]+(%|:(?!%))|%[a-z_](%(?![a-z_%])|:~)/i.test(path))
          throw new Stray(`names ${word} in a command, which only the shell can tell`);
        for (const folder of folders) inside(joined([folder, path]), place, "command");
      }
    }
    if (/^(cd|chdir|pushd)$/i.test(first)) {
      const to = rest.filter((word) => !/^(\/d|-[LP])$/i.test(word));
      folders.push(joined([folders.at(-1) ?? "", to[0] ?? "~"]));
      // Windows takes a folder with spaces here without quotes.
      if (to.length > 1) whole.push(to.join(" "));
    }
  }
  for (const path of whole.flatMap(pathsOf))
    for (const folder of folders) inside(joined([folder, single(path)]), place, "command");
}
