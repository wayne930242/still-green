import { existsSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { projectFolder } from "../dotnet.ts";
import type { FileReport, Report } from "../events.ts";
import { plain } from "../msbuild.ts";
import { readTrace } from "../nettrace.ts";

/**
 * What the .NET runtime of a test process writes down for us. It has done so by itself since .NET 5, so nothing of
 * ours is loaded into the tests: which sockets connect, which names are looked up, and how many tests the process ran.
 */
const providers = [
  "System.Net.Sockets:FFFFFFFFFFFFFFFF:5",
  "System.Net.NameResolution:FFFFFFFFFFFFFFFF:5",
  "TestPlatform:FFFFFFFFFFFFFFFF:5",
  // The assemblies a process loads.
  "Microsoft-Windows-DotNETRuntime:8:4",
];
/** Clients that connect through native code, where the runtime sees nothing. */
const native =
  /[\\/](System\.Data\.(?:Odbc|OleDb)|System\.DirectoryServices(?:\.\w+)?|System\.Net\.Http\.WinHttpHandler|Oracle\.DataAccess|(?:IBM|Sap)\.Data\.[\w.]+|Confluent\.Kafka|Grpc\.Core|LibGit2Sharp)\.dll/i;
/** SQL Server's client does so on Windows only, where a named pipe is no socket either. */
const onWindows = /[\\/]((?:Microsoft|System)\.Data\.SqlClient|System\.IO\.Pipes)\.dll/i;
const unseen = process.platform === "win32" ? [native, onWindows] : [native];

/** Settings for the end of a `dotnet test` command. They reach the test processes only, not the build. */
export const traceSettings = (folder: string) =>
  [
    "EnableEventPipe=1",
    `EventPipeConfig=${providers.join(",")}`,
    `EventPipeOutputPath=${folder}/{pid}.nettrace`,
    // Streaming would hold up the end of the process by a tenth of a second, and VSTest does not wait that long.
    "EventPipeOutputStreaming=0",
    "EventPipeRundown=0",
    "EventPipeEnableStackwalk=0",
    // In hexadecimal: 64 MB of memory at most. What finds no room is lost, which the trace shows.
    "EventPipeCircularMB=40",
  ].map((setting) => `RunConfiguration.EnvironmentVariables.DOTNET_${setting}`);

interface Where {
  /** The folder the command ran in. */
  cwd: string;
  /** The folders VSTest writes its reports into. */
  places: string[];
  /** Those among them that were not there before, and what lay beside each. */
  made: { place: string; beside: string }[];
  /** How the names of our reports begin. */
  mark: string;
  /** The caller asked for this kind of report, so there is none of ours. */
  trx: boolean;
  since: number;
  /** The folder of the traces. */
  printed: string;
  traced: boolean;
}

/** Reads one report per test project and target framework, and the traces of their processes. */
export function readResults({ cwd, places, made, mark, trx, since, printed, traced }: Where): Report {
  const report: Report = { runtime: null, files: [], failed: [], reached: [], complete: true };
  // Windows may give a folder in its short form (RUNNER~1), and .NET names the long one.
  const top = realpathSync.native(cwd);
  const known = new Map<string, Binary>();
  const here = (path: string) => {
    const seen = known.get(path);
    if (seen) return seen;
    const codeBase = join(cwd, relative(top, existsSync(path) ? realpathSync.native(path) : path));
    const found = { codeBase, home: projectFolder(codeBase) };
    known.set(path, found);
    return found;
  };
  const partial = () => {
    report.complete = false;
  };
  const rows = new Map<string, FileReport>();
  let reports = 0;
  let tests = 0;
  for (const file of new Set(places.flatMap((place) => named(place, ".trx")))) {
    const own = basename(file).startsWith(mark);
    if (!own && !(trx && (statSync(file, { throwIfNoEntry: false })?.ctimeMs ?? 0) >= since)) continue;
    let text = "";
    try {
      reports++;
      text = readFileSync(file, "utf8");
      tests += readTrx(text, report, rows, here);
    } catch {
      partial();
    }
    if (!own) continue;
    rmSync(file, { force: true });
    // VSTest puts copies of what the tests attached into a folder beside the report, which the report names.
    const copies = plain(/<Deployment\s[^>]*\brunDeploymentRoot="([^"]+)"/.exec(text)?.[1] ?? "");
    if (/^[^\\/]*[^\\/.]$/.test(copies)) rmSync(join(dirname(file), copies), { recursive: true, force: true });
  }
  for (const { place, beside } of made) {
    try {
      // Only an empty one goes: it came with our report.
      rmdirSync(place);
      // Then the folder around it says nothing, unless something else came or went there.
      const around = dirname(place);
      if (namesIn(around) === beside) report.tidied = [...(report.tidied ?? []), realpathSync.native(around)];
    } catch {}
  }
  if (reports === 0) partial();
  report.files = [...rows.values()];
  if (traced) {
    const seen = watched(printed);
    if (typeof seen === "string") report.refusal = seen;
    // A report that is missing, or one that lost its end.
    else if (seen.hosts !== reports || seen.tests !== tests) partial();
  }
  return report;
}

/** A test assembly, and the project it was built from. */
interface Binary {
  codeBase: string;
  home: ReturnType<typeof projectFolder>;
}

/** The names in a folder, as one text to compare. */
export function namesIn(folder: string): string {
  try {
    return JSON.stringify(readdirSync(folder).sort());
  } catch {
    return "";
  }
}

const named = (folder: string, ending: string): string[] => {
  try {
    return readdirSync(folder)
      .filter((name) => name.endsWith(ending))
      .map((name) => join(folder, name));
  } catch {
    return [];
  }
};

/** How many test processes ran and how many tests, or why the traces rule out reuse. */
function watched(folder: string): { hosts: number; tests: number } | string {
  const traces = named(folder, ".nettrace");
  if (traces.length === 0) return "the connections of the tests were not watched";
  let hosts = 0;
  let tests = 0;
  for (const file of traces) {
    let connected = 0;
    let host = false;
    try {
      for (const { provider, name, payload } of readTrace(readFileSync(file))) {
        if (provider === "TestPlatform") {
          if (name === "TestHostStart") host = true;
          if (name === "ExecutionStop") tests += Number(payload.readBigInt64LE(0));
        } else if (provider === "System.Net.NameResolution" && name === "ResolutionStart")
          return "a test looked up the address of a name";
        else if (provider === "System.Net.Sockets" && name === "ConnectStart") connected++;
        else if (provider === "Microsoft-Windows-DotNETRuntime") {
          const loaded = payload.toString("utf16le");
          const client = unseen.map((clients) => clients.exec(loaded)?.[1]).find(Boolean);
          if (client) return `a test loaded ${client}, whose connections cannot be seen`;
        }
      }
    } catch (error) {
      return `the connections of a test process cannot be told: ${(error as Error).message}`;
    }
    // A test process itself connects once to `dotnet test`. When not even that is seen, nothing else would be.
    if (host && connected === 0) return "the connections of a test process cannot be seen";
    if (connected > (host ? 1 : 0)) return "a test opened a connection";
    if (host) hosts++;
  }
  return { hosts, tests };
}

/** `00:00:01.2345678` in milliseconds. */
const span = (time = "") => {
  const [hours = 0, minutes = 0, seconds = 0] = time.split(":").map(Number);
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 || 0;
};

/** Adds a report's tests to the rows, one per class, and gives their number. Throws for one that says too little. */
function readTrx(xml: string, report: Report, rows: Map<string, FileReport>, here: (path: string) => Binary): number {
  if (!/<\/TestRun>\s*$/.test(xml)) throw new Error("the report is cut short");
  const results: Record<string, string>[] = [];
  const definitions = new Map<string, Record<string, string>>();
  let unit = "";
  let total = 0;
  let outcome = "";
  let began = Number.NaN;
  // Text and values have their `<` written as `&lt;`, so every `<` begins a tag.
  for (const [, tag = "", words = ""] of xml.matchAll(/<(\w+)((?:\s+[\w:]+="[^"]*")*)\s*\/?>/g)) {
    if (!/^(Times|UnitTestResult|UnitTest|TestMethod|ResultSummary|Counters)$/.test(tag)) continue;
    const values: Record<string, string> = {};
    for (const [, name = "", value = ""] of words.matchAll(/([\w:]+)="([^"]*)"/g)) values[name] = plain(value);
    if (tag === "Times") began = Date.parse(values.start ?? "");
    else if (tag === "UnitTestResult") results.push(values);
    else if (tag === "UnitTest") unit = values.id ?? "";
    else if (tag === "TestMethod") definitions.set(unit, values);
    else if (tag === "ResultSummary") outcome = values.outcome ?? "";
    else total = Number(values.total);
  }
  if (Number.isNaN(began)) throw new Error("the report has no time");
  for (const { testId = "", testName = "", outcome: result = "", duration, resultType } of results) {
    const { className = "", codeBase: built = "" } = definitions.get(testId) ?? {};
    if (className === "" || built === "") throw new Error("a test has no class");
    const { codeBase, home } = here(built);
    // Beside its rows, a test with data has a result of its own.
    const sum = resultType === "DataDrivenTest";
    const type = className.split(",", 1)[0] ?? "";
    const place = dirname(codeBase);
    const file = join(home?.folder ?? place, type);
    const project = `${basename(codeBase).replace(/\.(dll|exe)$/i, "")} (${basename(place)})`;
    const key = JSON.stringify([project, file]);
    const row = rows.get(key) ?? { file, project, ok: true, ms: 0, tests: 0, skipped: 0, binary: codeBase, began };
    if (home) row.source = home.project;
    rows.set(key, row);
    const skipped = /^(NotExecuted|Inconclusive|Pending)$/.test(result);
    if (!sum) {
      row.tests++;
      row.ms += span(duration);
      if (skipped) row.skipped++;
    }
    if (skipped || result === "Passed") continue;
    row.ok = false;
    const name = testName.startsWith(`${type}.`) ? testName.slice(type.length + 1) : testName;
    report.failed.push({ file, project, name: name.slice(0, 200) });
  }
  for (const row of rows.values()) row.ms = Math.round(row.ms);
  if (results.length !== total) throw new Error("the report lacks a test");
  if (outcome !== "Completed" && !results.some(({ outcome }) => outcome === "Failed"))
    throw new Error(`the report ended ${outcome}`);
  return total;
}
