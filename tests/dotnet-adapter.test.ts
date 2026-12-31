import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { arch } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { strays } from "../src/msbuild.ts";
import { variable } from "../src/which.ts";
import { node, repo } from "./repo.ts";
import { posix, world } from "./world.ts";

const fixtures = join(import.meta.dirname, "fixtures", "dotnet");
const ignore = "bin/\nobj/\n";
const project = (more = "") => `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net8.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings></PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.8.0" />
    <PackageReference Include="xunit" Version="2.5.3" />
    <PackageReference Include="xunit.runner.visualstudio" Version="2.5.3" />
  </ItemGroup>
  ${more}
</Project>
`;

/**
 * Stands in for the SDK. It builds as MSBuild does, by the times of the files, and leaves what real runs left: reports
 * and traces recorded from SDK 8.0.131 with xunit. `scenario` names them, joined by `+` for several test projects;
 * `lost:` leaves out a report and `cut:` its end. A build of a source with BROKEN in it fails its test.
 */
const standIn = `#!${node}
const { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, writeSync } = require("node:fs");
const { gunzipSync } = require("node:zlib");
const { dirname, join, resolve } = require("node:path");
const say = (stream, text) => writeSync(stream, text + "\\n");
const [verb, ...words] = process.argv.slice(2);
const told = (name, usual) => { try { return readFileSync(join(process.env.COUNT, name), "utf8").trim(); } catch { return usual; } };
if (verb === "--version") { say(1, told("sdk", "8.0.131")); process.exit(); }
if (verb === "--list-runtimes") { say(1, told("runtimes", "Microsoft.NETCore.App 8.0.31 [/x]")); process.exit(); }
appendFileSync(process.env.COUNT + "/ran", JSON.stringify([verb, ...words]) + "\\n");
if (verb !== "test") process.exit();
if ("A:B" in process.env) say(1, "A:B is " + process.env["A:B"]);
const value = (name) => words[words.indexOf(name) + 1];
const has = (name) => words.includes(name);
const target = words.find((word, i) => !word.startsWith("-") && !/^--(results-directory|logger|filter|collect|environment|arch)$/.test(words[i - 1] ?? ""));
// Of a solution it runs the tests of T.
const home = resolve(target?.endsWith("proj") ? dirname(target) : target?.endsWith(".sln") ? "T" : (target ?? "."));
const [bin, obj] = [join(home, "bin"), join(home, "obj")];
const [source, built] = [join(home, "Tests.cs"), join(bin, "Debug", "net8.0", "T.dll")];
if (!has("--no-build")) {
  mkdirSync(dirname(built), { recursive: true });
  mkdirSync(join(obj, "Debug", "net8.0"), { recursive: true });
  if (!existsSync(join(obj, "project.assets.json")))
    writeFileSync(join(obj, "project.assets.json"), told("assets", "{}"));
  if (!existsSync(built) || statSync(source).mtimeMs > statSync(built).mtimeMs) writeFileSync(built, readFileSync(source));
}
const broken = readFileSync(built, "utf8").includes("BROKEN");
const scenarios = broken ? ["red"] : told("scenario", "pass").split("+");
const logger = words.find((word) => /^trx(;|$)/.test(word));
const [, prefix = "theirs"] = /LogFilePrefix=(.*)/.exec(logger ?? "") ?? [];
const results = has("--results-directory") ? resolve(value("--results-directory")) : join(home, "TestResults");
const trace = words.map((word) => /EventPipeOutputPath=(.*)$/.exec(word)?.[1]).find(Boolean);
say(1, "Starting test execution, please wait...");
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
pause(5);
const start = new Date().toISOString();
pause(5);
if (told("writes")) writeFileSync(join(dirname(built), told("writes")), String(process.pid));
if (told("leaves")) mkdirSync(join(home, told("leaves")));
if (told("scenario") === "stop") {
  process.kill(process.ppid, "SIGTERM");
  setTimeout(() => {}, 20_000);
} else {
  scenarios.forEach((word, i) => {
    let [began, place] = [start, bin];
    if (i > 0 && told("late")) {
      // The next project is built after the tests of the one before.
      place = resolve("U", "bin");
      const late = join(place, "Debug", "net8.0", "T.dll");
      mkdirSync(dirname(late), { recursive: true });
      mkdirSync(resolve("U", "obj"), { recursive: true });
      writeFileSync(late, String(process.pid));
      const listed = told("late") === "listed" ? late + "\\n" : "";
      writeFileSync(resolve("U", "obj", "U.csproj.FileListAbsolute.txt"), listed);
      pause(5);
      began = new Date().toISOString();
    }
    const [, how, name] = /^(?:(lost|cut|blind|dropped|odbc):)?(.*)$/.exec(word);
    const file = (ending) => join(process.env.FIXTURES, name + ending);
    if (trace && how !== "blind") {
      // VSTest ends a test process that needs longer than this to end by itself, and by then the trace is not written.
      const patient = Number(process.env.VSTEST_TESTHOST_SHUTDOWN_TIMEOUT ?? 100) > 1000;
      let events = gunzipSync(readFileSync(file(".nettrace.gz")));
      // As if the runtime had had no room for these events: they are gone, but their numbers are missed.
      const wide = (text) => Buffer.from(text, "utf16le").toString("latin1");
      const swap = (one, other) => Buffer.from(events.toString("latin1").replaceAll(wide(one), wide(other)), "latin1");
      if (how === "odbc") events = swap("/System.Threading.dll", "/System.Data.Odbc.dll");
      if (how === "dropped") events = Buffer.from(events.toString("latin1").replace("EventBlock", "StackBlock"), "latin1");
      writeFileSync(trace.replace("{pid}", String(100 + i)), patient ? events : events.subarray(0, -1000));
    }
    say(2, "a word on stderr " + i);
    if (!logger || how === "lost") return;
    let report = readFileSync(file(".trx"), "utf8").replaceAll("@BIN@", place);
    report = report.replace(/ start="[^"]*"/, ' start="' + began + '"');
    if (how === "cut") report = report.slice(0, -20);
    const path = join(results, prefix + "_net8.0_2026123119044" + i + ".trx");
    mkdirSync(results, { recursive: true });
    if (told("attaches")) {
      writeFileSync(join(results, "attached.txt"), "x");
      const copies = join(results, /runDeploymentRoot="([^"]*)"/.exec(report)[1], "In", "host");
      mkdirSync(copies, { recursive: true });
      writeFileSync(join(copies, "attached.txt"), "x");
    }
    writeFileSync(path, report);
    say(1, "Results File: " + path);
  });
  say(1, "Total of " + scenarios.length);
  process.exitCode = scenarios.some((word) => /red|crash/.test(word)) ? 1 : 0;
}
`;

function fake(t: TestContext, files: Record<string, string> = {}, config = {}) {
  const w = repo(
    t,
    { ".gitignore": ignore, "T/T.csproj": project(), "T/Tests.cs": "// good", "readme.txt": "x", ...files },
    { config },
  );
  const bin = join(w.temp, "programs");
  mkdirSync(bin);
  writeFileSync(join(bin, "dotnet"), standIn, { mode: 0o755 });
  w.env.PATH = bin + delimiter + variable(w.env, "PATH");
  w.env.FIXTURES = fixtures;
  const last = () => {
    const row = w
      .records()
      .sort((a, b) => a.at.localeCompare(b.at))
      .at(-1);
    assert.ok(row);
    return row;
  };
  let said = "";
  return {
    ...w,
    last,
    run: (...words: string[]) => w.wrapped(["dotnet", "test", ...words]),
    lookup(...words: string[]) {
      const { code, err } = w.wrapped(["--reuse-only", "dotnet", "test", ...words]);
      said = err;
      return code;
    },
    /** What still-green said to the last lookup. */
    said: () => said,
    why: (...words: string[]) => w.wrapped(["why", "dotnet", ...words]).out,
    tell: (name: string, text: string) => writeFileSync(join(w.temp, name), text),
    /** Runs a command that has to end 0, and gives its record. */
    pass(...words: string[]) {
      const result = this.run(...words);
      assert.equal(result.code, 0, result.out + result.err);
      return last();
    },
  };
}

/** Several projects in layers, with linked files, settings and a target for all of them, and a solution. */
const large: Record<string, string> = {
  "Directory.Build.props": `<Project>
  <!-- Not ..\\shared, and no $(HOME) either. -->
  <PropertyGroup>
    <LangVersion>latest</LangVersion>
    <BuildDir>$(MSBuildThisFileDirectory)build/</BuildDir>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Some.Rules" PrivateAssets="all" />
    <None Include="$(BuildDir)notice.txt" Link="notice.txt" CopyToOutputDirectory="Always" />
  </ItemGroup>
</Project>`,
  "Directory.Build.targets": `<Project>
  <Target Name="ListSources" AfterTargets="Build" Condition="'$(IsPackable)' != 'false'">
    <PropertyGroup>
      <SourceList>$([MSBuild]::NormalizePath('$(MSBuildProjectDirectory)', 'obj', 'sources.txt'))</SourceList>
    </PropertyGroup>
    <ItemGroup>
      <Listed Include="@(Compile->'%(Filename)')" Condition="!$([System.String]::Copy('%(Filename)').EndsWith('.g'))" />
    </ItemGroup>
    <WriteLinesToFile File="$(SourceList)" Lines="@(Listed, '%0A')" Overwrite="true" />
    <Message Text="[$([System.DateTime]::UtcNow.Year)] wrote $(SourceList.Replace('\\', '/'))" />
  </Target>
</Project>`,
  "Directory.Packages.props": `<Project>
  <PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup>
  <ItemGroup><PackageVersion Include="Some.Rules" Version="1.2.0" /></ItemGroup>
</Project>`,
  "All.sln": `Microsoft Visual Studio Solution File, Format Version 12.00
Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "Lib", "src\\core\\Lib\\Lib.csproj", "{00000000-0000-0000-0000-000000000001}"
EndProject
Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "T", "T\\T.csproj", "{00000000-0000-0000-0000-000000000002}"
EndProject
`,
  "build/notice.txt": "x",
  "icon.png": "x",
  "samples/one.txt": "x",
  "src/core/Lib/Lib.csproj": `<Project Sdk="Microsoft.NET.Sdk">
  <ItemGroup>
    <Compile Remove="Drafts/**" />
    <EmbeddedResource Include="Texts\\**\\*.json" LogicalName="%(RecursiveDir)%(Filename)%(Extension)" />
    <None Include="..\\..\\..\\icon.png" Pack="true" PackagePath="\\" />
  </ItemGroup>
</Project>`,
  "T/T.csproj": project(`<ItemGroup>
    <ProjectReference Include="..\\src\\core\\Lib\\Lib.csproj" />
    <Compile Include="../src/core/Lib/Helper.cs" Link="Helper.cs" />
    <None Include="../samples/one.txt" Link="samples/one.txt" CopyToOutputDirectory="PreserveNewest" />
  </ItemGroup>`),
  "src/core/Lib/Helper.cs": "// good",
};

/** The stand-in needs a program without an ending in its name. */
const withFake = { skip: !posix && "Windows starts no script as a program" };

test("dotnet test: one row per class, and the output is the command's own", withFake, (t) => {
  const w = fake(t);
  const bare = w.bare(["dotnet", "test", "T"]);
  const run = w.run("T");
  assert.equal(run.code, 0, run.err);
  assert.equal(run.out, bare.out);
  assert.doesNotMatch(run.out, /Results File/);
  const row = w.last();
  assert.equal(row.what.runner, "dotnet-test");
  assert.deepEqual(row.counts, { files: 5, tests: 8, failed: 0, skipped: 1 });
  assert.deepEqual(
    row.files.map(([file, result, , tests, skipped, project]) => [file, result, tests, skipped, project]),
    [
      ["T/App.Bad", "pass", 1, 0, "T (net8.0)"],
      ["T/App.Crash", "pass", 1, 0, "T (net8.0)"],
      ["T/App.Good", "pass", 4, 1, "T (net8.0)"],
      ["T/App.Good+Inner", "pass", 1, 0, "T (net8.0)"],
      ["T/App.Net", "pass", 1, 0, "T (net8.0)"],
    ],
  );
  assert.equal(row.reusable, true, row.why ?? "");
  assert.ok(!existsSync(join(w.cwd, "T", "TestResults")));

  w.write("T/Tests.cs", "// BROKEN");
  const red = w.run("T");
  assert.equal(red.code, 1);
  assert.equal(w.last().verdict, "red");
  assert.deepEqual(w.last().failed, [["T/App.Bad", "No"]]);
  assert.equal(w.last().files.find(([file]) => file === "T/App.Bad")?.[1], "fail");
});

test("dotnet test: after 2>&1 the lines keep their order", withFake, (t) => {
  const w = fake(t);
  w.tell("scenario", "pass+nomatch");
  const { out } = w.bare(["sh", "-c", `"${node}" "$CLI" dotnet test T 2>&1`], {
    env: { CLI: join(import.meta.dirname, "..", "src", "cli.ts") },
  });
  const seen = out.split("\n").filter((line) => line !== "" && !line.startsWith("still-green"));
  assert.deepEqual(seen, [
    "Starting test execution, please wait...",
    "a word on stderr 0",
    "a word on stderr 1",
    "Total of 2",
  ]);
});

test("dotnet test: after 2>&1 a variable keeps a name that is none to a shell", withFake, (t) => {
  const w = fake(t);
  // Without a shell on the way here, which would lose it before still-green begins.
  const file = join(w.temp, "both");
  const both = openSync(file, "w");
  const words = [join(import.meta.dirname, "..", "src", "cli.ts"), "dotnet", "test", "T"];
  const { status } = spawnSync(node, words, {
    cwd: w.cwd,
    env: { ...w.env, "A:B": "1" },
    stdio: ["ignore", both, both],
  });
  closeSync(both);
  assert.equal(status, 0);
  assert.match(readFileSync(file, "utf8"), /^A:B is 1$/m);
});

test("dotnet test: a pass holds while its inputs and its build are the same", withFake, async (t) => {
  const w = fake(t);
  w.tell("assets", JSON.stringify({ project: { frameworks: { "net8.0": { dependencies: {} } } } }));
  assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
  const again = w.run("T");
  assert.equal(again.code, 0);
  assert.match(again.err, /not run: passed .* 5 files, 8 tests/);
  assert.equal(w.lookup("T", "--filter", "App"), 75);
  assert.equal(w.lookup("T", "-c", "Release"), 75);

  const built = join(w.cwd, "T", "bin", "Debug", "net8.0");
  await t.test("the build of another configuration beside it says nothing", () => {
    w.write("T/bin/Release/net8.0/T.dll", "x");
    w.write("T/obj/Release/net8.0/T.dll", "x");
    assert.equal(w.lookup("T"), 0, w.said());
  });
  for (const [name, change] of [
    ["a new file in bin", () => w.write("T/bin/Debug/net8.0/appsettings.json", "{}")],
    ["a changed file in bin", () => writeFileSync(join(built, "T.dll"), "// goof")],
    ["a changed restore", () => writeFileSync(join(w.cwd, "T", "obj", "project.assets.json"), "{}")],
    ["no bin at all", () => rmSync(join(w.cwd, "T", "bin"), { recursive: true })],
  ] as const) {
    await t.test(name, () => {
      w.wrapped(["--fresh", "a pass to compare with", "dotnet", "test", "T"]);
      assert.equal(w.lookup("T"), 0, w.said());
      change();
      assert.equal(w.lookup("T"), 75);
      assert.match(w.why("test", "T"), /T\/(bin|obj)\S* changed/);
    });
  }
  await t.test("a changed source, and a red on it", () => {
    assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
    w.write("T/Tests.cs", "// BROKEN");
    assert.equal(w.lookup("T"), 75);
    assert.equal(w.run("T").code, 1);
    assert.equal(w.lookup("T", "--filter", "App"), 75);
    assert.match(w.why("test", "T", "--filter", "App"), /failed .* on the same inputs/);
  });
  await t.test("bin and obj count even when the project calls them outputs", () => {
    const w = fake(t, {}, { outputs: ["**/bin", "**/obj"] });
    assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
    assert.equal(w.lookup("T"), 0, w.said());
    w.write("T/bin/Debug/net8.0/T.dll", "other");
    assert.equal(w.lookup("T"), 75);
  });
  await t.test("a file the tests leave in bin, unless it is an output", () => {
    const outputs = ["**/bin/**/*.log", "T/bin/Debug"];
    for (const [config, reusable] of [
      [{}, false],
      [{ outputs: outputs.slice(0, 1) }, true],
      [{ outputs }, true],
    ] as const) {
      const w = fake(t, {}, config);
      w.tell("writes", "seen.log");
      const row = w.pass("T");
      assert.equal(row.reusable, reusable, row.why ?? "");
      if (!reusable) assert.match(row.why ?? "", /^the tests wrote T\/bin\/Debug\/net8\.0\/seen\.log/);
      assert.equal(w.lookup("T"), reusable ? 0 : 75, w.said());
      w.write("T/bin/Debug/net8.0/seen.log", "another");
      assert.equal(w.lookup("T"), reusable ? 0 : 75, w.said());
      w.write("T/bin/Debug/net8.0/T.dll", "another");
      assert.equal(w.lookup("T"), 75);
    }
  });
  await t.test("a file the tests leave in the bin of another project", () => {
    const w = fake(t, { "App/App.csproj": project() });
    w.write("App/bin/Debug/net8.0/App.dll", "x");
    assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
    w.tell("writes", "../../../../App/bin/Debug/net8.0/app.db");
    const again = w.wrapped(["--fresh", "to leave a file", "dotnet", "test", "T"]);
    assert.equal(again.code, 0, again.err);
    assert.match(w.last().why ?? "", /^the tests wrote App\/bin\/Debug\/net8\.0\/app\.db/);
    assert.equal(w.lookup("T"), 75);
  });
  await t.test("a project that is built after the tests of another one", () => {
    const w = fake(t, { "U/U.csproj": project() });
    w.tell("scenario", "pass+pass");
    w.tell("late", "listed");
    assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
    assert.equal(w.lookup("T"), 0, w.said());
    w.tell("late", "by a test");
    assert.equal(w.wrapped(["--fresh", "to see it", "dotnet", "test", "T"]).code, 0);
    assert.match(w.last().why ?? "", /^the tests wrote U\/bin\/Debug\/net8\.0\/T\.dll/);
  });
  for (const path of ["T", "T/Tests.cs", "T/Database"])
    await t.test(`${path} in noReuse`, () => {
      const w = fake(t, { "T/Database/Some.cs": "// good" }, { noReuse: [path] });
      assert.match(w.pass("T").why ?? "", /^T\/App\.\w+ is in noReuse/);
      assert.equal(w.lookup("T"), 75);
    });
  await t.test("another project in noReuse", () => {
    const w = fake(t, { "Other/Some.cs": "// good" }, { noReuse: ["Other/Some.cs"] });
    assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
  });
});

test("dotnet test: old binaries prove nothing about new sources", withFake, async (t) => {
  const w = fake(t);
  for (const flag of ["--no-build", "--no-restore"]) {
    await t.test(flag, () => {
      w.pass("T");
      const row = w.pass("T", flag);
      assert.equal(row.reusable, false);
      assert.match(row.why ?? "", new RegExp(`${flag} tests what an earlier build left`));
      assert.equal(w.lookup("T", flag), 75);
    });
  }
  await t.test("a source that came with an old time, which the build passes over", () => {
    w.pass("T");
    const [file, other] = [join(w.cwd, "T", "Tests.cs"), join(w.temp, "Tests.cs")];
    writeFileSync(other, "// BROKEN");
    utimesSync(other, 1_700_000_000, 1_700_000_000);
    renameSync(other, file);
    const row = w.pass("T");
    assert.equal(row.reusable, false);
    assert.match(row.why ?? "", /^T\/Tests\.cs came with a time older than the build.*touch it/);
    assert.equal(w.lookup("T"), 75);
    const now = new Date();
    utimesSync(file, now, now);
    assert.equal(w.run("T").code, 1);
  });
  await t.test("a declared input that came with an old time", () => {
    const w = fake(t, { ".gitignore": `${ignore}gen/\n`, "T/gen/Client.cs": "// one" }, { inputs: ["T/gen"] });
    assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
    comes(w, "T/gen/Client.cs", "// two");
    assert.match(w.pass("T").why ?? "", /^T\/gen\/Client\.cs came with a time older than the build/);
    assert.equal(w.lookup("T"), 75);
  });
  await t.test("a file of a submodule that came with an old time", () => {
    const w = fake(t);
    const source = join(w.temp, "source");
    mkdirSync(source);
    w.gitIn(source, "init", "-q");
    writeFileSync(join(source, "a.cs"), "// one");
    w.gitIn(source, "add", "a.cs");
    w.gitIn(source, "commit", "-qm", "x");
    w.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub");
    w.gitIn(join(w.cwd, "sub"), "config", "core.filemode", "true");
    w.commit();
    assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
    comes(w, "sub/a.cs", "// one");
    const again = w.wrapped(["--fresh", "to see it", "dotnet", "test", "T"]);
    assert.equal(again.code, 0, again.err);
    assert.match(w.last().why ?? "", /^sub\/a\.cs came with a time older than the build/);
  });
});

/** Moves a file into place that has an old time, as an archive or `cp -p` gives it. */
function comes(w: ReturnType<typeof fake>, name: string, text: string) {
  const other = join(w.temp, "moved");
  writeFileSync(other, text);
  utimesSync(other, 1_700_000_000, 1_700_000_000);
  renameSync(other, join(w.cwd, name));
}

test("dotnet test: what lies outside the checkout counts or rules out reuse", withFake, async (t) => {
  const packages = (version: string, path: string) =>
    JSON.stringify({
      libraries: { "Some/1.0.0": { type: "package", path: "some/1.0.0" } },
      packageFolders: { [path]: {} },
      project: {
        restore: { configFilePaths: [join(path, "NuGet.config")] },
        frameworks: { "net8.0": { dependencies: { Some: { version } } } },
      },
    });
  await t.test("SDK, runtime, settings above the checkout and packages count", () => {
    const w = fake(t);
    const metadata = join(w.temp, "packages", "some", "1.0.0", ".nupkg.metadata");
    mkdirSync(join(metadata, ".."), { recursive: true });
    writeFileSync(metadata, "one");
    w.tell("assets", packages("[1.0.0, )", join(w.temp, "packages")));
    assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
    const above = join(w.cwd, "..", "NuGet.config");
    for (const [set, unset] of [
      [() => w.tell("sdk", "8.0.400"), () => rmSync(join(w.temp, "sdk"))],
      [() => w.tell("runtimes", "Microsoft.NETCore.App 8.0.32 [/x]"), () => rmSync(join(w.temp, "runtimes"))],
      [() => writeFileSync(above, "<configuration />"), () => rmSync(above)],
      [() => writeFileSync(metadata, "two"), () => writeFileSync(metadata, "one")],
    ] as const) {
      assert.equal(w.lookup("T"), 0, w.said());
      set();
      assert.equal(w.lookup("T"), 75, String(set));
      unset();
    }
    assert.equal(w.lookup("T"), 0, w.said());
  });
  await t.test("the user's secrets and MSBuild extensions count", () => {
    const secret = "<PropertyGroup><UserSecretsId>some-id</UserSecretsId></PropertyGroup>";
    const w = fake(t, { "T/T.csproj": project(secret) });
    const home = join(w.temp, "home");
    Object.assign(w.env, { HOME: home, XDG_DATA_HOME: join(home, "data") });
    for (const file of [
      join(home, ".microsoft", "usersecrets", "some-id", "secrets.json"),
      join(home, "data", "Microsoft", "MSBuild", "Current", "Microsoft.Common.targets", "ImportAfter", "x.targets"),
    ]) {
      w.pass("T");
      assert.equal(w.lookup("T"), 0, w.said());
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "one");
      assert.equal(w.lookup("T"), 75, file);
    }
  });
  await t.test("a floating version", () => {
    const w = fake(t);
    w.tell("assets", packages("[1.*, )", w.temp));
    assert.match(w.pass("T").why ?? "", /package Some floats/);
    assert.equal(w.lookup("T"), 75);
  });
  await t.test("a property in Directory.Build.rsp", () => {
    const w = fake(t, { "Directory.Build.rsp": "# none here: -p:Other=1\n-nologo -p:Some=1" });
    assert.match(w.pass("T").why ?? "", /Directory\.Build\.rsp sets -p:Some$/);
    w.write("Directory.Build.rsp", "-nologo -m:1\n-v:m -verbosity:minimal -ds /detailedSummary\n");
    assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
  });
  await t.test("the runtime of another machine", () => {
    const own = arch() === "ia32" ? "x86" : arch();
    const w = fake(t);
    assert.equal(w.pass("T", "--arch", own).reusable, true, w.last().why ?? "");
    assert.match(w.pass("T", "--arch", own === "x64" ? "arm64" : "x64").why ?? "", /runtime of another machine/);
  });
  await t.test("Directory.Build.props above the checkout", () => {
    const w = fake(t);
    writeFileSync(join(w.cwd, "..", "Directory.Build.props"), "<Project />");
    assert.match(w.pass("T").why ?? "", /Directory\.Build\.props lies outside the checkout/);
  });
  for (const [name, more, why] of [
    ["a reference", `<ItemGroup><ProjectReference Include="..\\..\\temp" /></ItemGroup>`, /outside the checkout/],
    ["coverage", `<PropertyGroup><CollectCoverage>true</CollectCoverage></PropertyGroup>`, /more than an answer/],
    ["single quotes", `<ItemGroup><Reference Include='..\\..\\shared\\Foo.dll' /></ItemGroup>`, /outside the checkout/],
    [
      "a line break",
      `<ItemGroup><None Include="a.txt;\n ..\\..\\shared\\Foo.dll" /></ItemGroup>`,
      /outside the checkout/,
    ],
    ["a path from an unknown folder", hint("$(SolutionDir)..\\shared\\Foo.dll"), /may lie outside the checkout/],
    ["a path from the environment", hint("$(SharedLibs)\\Foo.dll"), /takes SharedLibs from the environment/],
    ["a part of a variable", hint("$(SharedLibs.TrimEnd('/'))/Foo.dll"), /takes SharedLibs from the environment/],
    [
      "a folder of the user",
      `\n${hint("$([System.Environment]::GetFolderPath(SpecialFolder.UserProfile))/Foo.dll")}`,
      /^T\/T\.csproj uses .*GetFolderPath.*, which still-green cannot follow \(line 9\)$/,
    ],
    ["a binary of another build", hint("..\\Lib\\bin\\Debug\\net8.0\\Lib.dll"), /which another build made/],
    ["a command", `<Target Name="X"><Exec Command="cp ../../shared/Foo.dll ." /></Target>`, /outside the checkout/],
    ["a file of another kind", `<Import Project="more.xml" />`, /takes in more\.xml, which still-green does not read/],
    [
      "references that are not built",
      `<PropertyGroup><BuildProjectReferences>false</BuildProjectReferences></PropertyGroup>`,
      /leaves out the build/,
    ],
  ] as const)
    await t.test(`${name} in the project file`, () => {
      const w = fake(t, { "T/T.csproj": project(more) });
      w.env.SharedLibs = shared(w);
      assert.match(w.pass("T").why ?? "", why);
      assert.equal(w.lookup("T"), 75);
    });
  for (const [name, text, why] of [
    ["an import", `<Import Project="..\\shared\\common.props" />`, /^Directory\.Build\.props names .* outside/],
    [
      "an import by a property that a command takes too",
      `<PropertyGroup><P>../shared</P></PropertyGroup><Import Project="$(P)/common.props" /><Target Name="L"><Exec Command="ls $(P)" /></Target>`,
      /outside/,
    ],
    ["a search", `<Import Project="$([MSBuild]::GetPathOfFileAbove('common.props'))" />`, /not in the checkout/],
  ] as const)
    await t.test(`${name} in Directory.Build.props`, () => {
      const w = fake(t, { "Directory.Build.props": `<Project>${text}</Project>` });
      shared(w);
      assert.match(w.pass("T").why ?? "", why);
      assert.equal(w.lookup("T"), 75);
    });
  await t.test("a search that ends in the checkout, and a path in a comment", () => {
    const above = `$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)../'))`;
    const w = fake(t, {
      "Directory.Build.props": `<Project><!-- <Import Project="..\\shared\\common.props" /> --></Project>`,
      "T/Directory.Build.props": `<Project><Import Project="${above}" /></Project>`,
    });
    shared(w);
    assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
  });
  await t.test("a property on the command line, whose value stays hidden", () => {
    const w = fake(t);
    const row = w.pass("T", "-p:Password=secret");
    assert.match(row.why ?? "", /MSBuild property/);
    assert.doesNotMatch(JSON.stringify(row), /secret/);
  });
});

const hint = (path: string) =>
  `<ItemGroup><Reference Include="Foo"><HintPath>${path}</HintPath></Reference></ItemGroup>`;

/** A folder beside the checkout. */
function shared(w: { cwd: string }) {
  const folder = join(w.cwd, "..", "shared");
  mkdirSync(folder);
  writeFileSync(join(folder, "Foo.dll"), "x");
  writeFileSync(join(folder, "common.props"), "<Project />");
  return folder;
}

/** What stands in a project file, and why it needs a run, or null. `@` stands for a folder beside the checkout, `#` for
 * one with a space in its name. */
const forms: [string, RegExp | null][] = [
  // Functions that find a place still-green does not know.
  [hint("$([System.Environment]::GetFolderPath(SpecialFolder.UserProfile))/shared/Foo.dll"), /GetFolderPath.* follow/],
  [hint("$([System.IO.Directory]::GetParent($(MSBuildProjectDirectory)).Parent.FullName)/shared/Foo.dll"), /GetParent/],
  [hint("$([System.IO.Path]::GetTempPath())shared/Foo.dll"), /GetTempPath/],
  [hint("$([MSBuild]::GetProgramFiles32())/shared/Foo.dll"), /GetProgramFiles32/],
  [hint("$([Some.Thing]::Elsewhere())/Foo.dll"), /Elsewhere/],
  [hint("$([System.IO.Path]::Combine($([System.IO.Path]::GetTempPath()), 'Foo.dll'))"), /GetTempPath/],
  [hint("$([System.IO.File]::ReadAllText('where.txt').Trim())/Foo.dll"), /ReadAllText/],
  [hint("$(MSBuildProjectDirectory.Substring(0, 5))/shared/Foo.dll"), /Substring.* follow/],
  [hint("$(RepoRoot.Replace('/repo', '/shared'))/Foo.dll"), /Replace.* follow/],
  [hint("$([System.String]::Copy('$(MSBuildProjectDirectory)').Substring(0, 5))/shared/Foo.dll"), /follow/],
  [hint("$([MSBuild]::NormalizePath('$(MSBuildProjectDirectory)', '..', '..', 'shared', 'Foo.dll'))"), /outside/],
  [hint("$([System.IO.Path]::GetFullPath('../shared/Foo.dll', '$(MSBuildProjectDirectory)/..'))"), /outside/],
  [hint("$([System.IO.Path]::Combine('$(RepoRoot)', '..', 'shared', 'Foo.dll'))"), /may lie outside/],
  [hint("$([MSBuild]::NormalizeDirectory('..'))../shared/Foo.dll"), /outside/],
  [hint("$([System.String]::Concat('.', './', '../shared/Foo.dll'))"), /may lie outside/],
  [hint("$([System.String]::Copy('@/Foo.dll'))"), /outside/],
  [hint("..$([System.IO.Path]::DirectorySeparatorChar)../shared/Foo.dll"), /outside/],
  [hint("..$(Slash)../shared/Foo.dll"), /may lie outside/],
  [hint("%2E%2E/%2E%2E/shared/Foo.dll"), /outside/],
  [
    hint("$([MSBuild]::GetDirectoryNameOfFileAbove($(MSBuildThisFileDirectory), None.sln))/Foo.dll"),
    /not in the checkout/,
  ],
  [
    hint("$([MSBuild]::GetDirectoryNameOfFileAbove($(MSBuildThisFileDirectory), All.sln))/../shared/Foo.dll"),
    /may lie/,
  ],
  [`<MSBuild Projects="a.proj" Properties="Shared=..\\..\\shared" />`, /outside/],
  [`<PropertyGroup Condition="Exists('$([System.IO.Path]::GetTempPath())x')" />`, /GetTempPath/],
  ["<Version>$([System.IO.File]::ReadAllText('@/Foo.dll'))</Version>", /outside/],
  ["<Version>$([System.IO.File]::ReadAllText($([System.IO.Path]::GetTempPath())))</Version>", /GetTempPath/],
  ["<Version>1.$([System.Environment]::GetEnvironmentVariable('BUILD'))</Version>", /setting of the machine/],
  // Commands.
  [`<Exec Command="cp $HOME/shared/Foo.dll ." />`, /\$HOME.* only the shell/],
  [`<Exec Command="cp \${HOME}/shared/Foo.dll ." />`, /only the shell/],
  [`<Exec Command="cp ~/shared/Foo.dll ." />`, /only the shell/],
  [`<Exec Command="copy %USERPROFILE%\\shared\\Foo.dll ." />`, /only the shell/],
  [`<Exec Command="copy %25USERPROFILE%25\\shared\\Foo.dll ." />`, /only the shell/],
  ["<PostBuildEvent>cp ../../shared/Foo.dll .</PostBuildEvent>", /outside/],
  ["<PreBuildEvent>echo x\n cp ~/shared/Foo.dll .</PreBuildEvent>", /only the shell/],
  [`<Exec Command="cc -I../../shared a.c" />`, /outside/],
  [`<Exec Command="pack --from-dir:../../shared" />`, /outside/],
  [`<Exec Command="pack /from:..\\..\\shared a,~/b" />`, /outside/],
  [`<Exec Command="cat &lt;../../shared/Foo.dll &gt;x" />`, /outside/],
  [`<Exec Command="cp @/Foo.dll ." />`, /outside/],
  [`<Exec Command="cd .. &amp;&amp; cp ../shared/Foo.dll ." />`, /outside/],
  [`<Exec Command="(cd ../build/deep &amp;&amp; ls); cp ../../shared/Foo.dll ." />`, /outside/],
  [`<Exec Command="cp ../../none/Foo.dll ." />`, /outside/],
  [`<Exec WorkingDirectory=".." Command="cp ../shared/Foo.dll ." />`, /outside/],
  [`<Fetch>cp ../../shared/Foo.dll .</Fetch><Exec Command="$(Fetch)" />`, /outside/],
  // Quoted text and other paths with a space.
  [`<Exec Command="cp &quot;#/Foo.dll&quot; ." />`, /my shared\/Foo\.dll, outside/],
  [`<Exec Command="cp '#/Foo.dll' ." />`, /outside/],
  [`<PostBuildEvent>copy "#\\Foo.dll" "$(TargetDir)"</PostBuildEvent>`, /outside/],
  [`<PreBuildEvent>echo "don't"\n cp '#/Foo.dll' .</PreBuildEvent>`, /outside/],
  [`<Exec Command="sh -c &quot;cp '#/Foo.dll' .&quot;" />`, /outside/],
  [`<Exec Command="sh -c &quot;cp \\&quot;#/Foo.dll\\&quot; .&quot;" />`, /outside/],
  [`<Exec Command="cc -I&quot;#&quot; a.c" />`, /outside/],
  [`<Exec Command="pack &quot;--from=#/Foo.dll&quot;" />`, /outside/],
  [`<Exec Command="cp &quot;#/$(Name).dll&quot; ." />`, /outside/],
  [`<Exec Command="cp ~~ ." />`, /outside/],
  [`<Exec Command="cp &quot;../My Tools/../../shared/Foo.dll&quot; ." />`, /outside/],
  [`<Exec Command="cp &quot;$(Tools) old/../Foo.dll&quot; ." />`, /may lie outside/],
  [`<Exec Command="cd #" />`, /outside/],
  [`<From>#</From><Exec Command="ls &quot;$(From)&quot;" />`, /outside/],
  [`<PostBuildEvent>call "%ProgramFiles(x86)%\\Vendor\\x.exe"</PostBuildEvent>`, /only the shell/],
  [`<Exec Command="copy %Shared:~0,9%\\Foo.dll ." />`, /only the shell/],
  // What a command fetches, and other ways to write a place.
  [`<Exec Command="curl -o api.json https://example.com/api.json" />`, /answer otherwise each time/],
  [`<Api>https://example.com/api.json</Api><Exec Command="curl $(Api)" />`, /answer otherwise each time/],
  [hint("$(MSBuildProgramFiles32)\\Vendor\\x.dll"), /setting of the machine/],
  [`<Exec Command="csc /reference:@/Foo.dll" />`, /outside/],
  [`<Exec Command="csc -lib:@,x a.cs" />`, /outside/],
  [`<Exec Command="pack --from-dir:@/Foo.dll" />`, /outside/],
  [`<Exec Command="run -v @/Foo.dll:/data" />`, /outside/],
  [`<Exec Command="protoc -I$(ProjectDir)../../shared a.proto" />`, /outside/],
  [hint("$(MSBuildProjectDirectory.ToLower())/Foo.dll"), /ToLower.* follow/],
  [`<Exec Command="x &quot;a;#/Foo.dll&quot;" />`, /outside/],
  [`<Exec Command="x &quot;#/Foo.dll;a&quot;" />`, /outside/],
  [`<PostBuildEvent>csc /reference:"#\\None.dll;#\\Foo.dll"</PostBuildEvent>`, /outside/],
  ["<PostBuildEvent>cp ^^ .</PostBuildEvent>", /outside/],
  [`<PostBuildEvent>cp "../".."/shared/Foo.dll" .</PostBuildEvent>`, /outside/],
  [`<Exec Command="copy %A%\\Foo.dll ." />`, /only the shell/],
  [`<Exec Command="copy %A:~0,9%\\Foo.dll ." />`, /only the shell/],
  [`<Exec Command="cd ../.. &amp;&amp; node x.js" />`, /outside/],
  [`<P>../My Tool/bin/Debug/t.dll</P><Exec Command="dotnet &quot;$(P)&quot;" />`, /which another build made/],
  // The repository's own folder, and what names no place.
  ["<RepoRoot>$([MSBuild]::NormalizeDirectory('$(MSBuildThisFileDirectory)', '..'))</RepoRoot>", null],
  ["<RepoRoot>$([System.IO.Path]::GetFullPath('$(MSBuildThisFileDirectory)..'))</RepoRoot>", null],
  ["<RepoRoot>$([MSBuild]::GetDirectoryNameOfFileAbove($(MSBuildThisFileDirectory), All.sln))</RepoRoot>", null],
  [`<RepoRoot>$([MSBuild]::GetDirectoryNameOfFileAbove('$(MSBuildThisFileDirectory)', "All.sln"))/</RepoRoot>`, null],
  ["<Out>$([MSBuild]::EnsureTrailingSlash($([System.IO.Path]::Combine('$(RepoRoot)', 'build'))))</Out>", null],
  ["<Out>$(MSBuildProjectDirectory.Replace('\\', '/').TrimEnd('/'))/build</Out>", null],
  ["<Out>build/$(TargetFramework.Substring(3))/$(Version.Split('-')[0])</Out>", null],
  ["<Out>build/$([System.IO.Path]::GetFileName('$(MSBuildProjectDirectory)').Replace('.', '_'))</Out>", null],
  ["<Stamp>$([System.DateTime]::UtcNow.ToString('yyyyMMdd'))-$([System.Guid]::NewGuid())</Stamp>", null],
  ["<Count>$([MSBuild]::Add($([System.Math]::Max(1, 2)), 3))</Count>", null],
  ["<Version>$([System.IO.File]::ReadAllText('$(MSBuildThisFileDirectory)../version.txt').Trim())</Version>", null],
  ["<Version>1.0.$([Some.Clock]::Days())</Version>", null],
  [`<Message Text="$([System.IO.Path]::GetTempPath()) of $(HOME)" />`, null],
  [`<PropertyGroup Condition="$([MSBuild]::IsOSPlatform('Linux')) And Exists('../version.txt')" />`, null],
  [`<PropertyGroup Condition="$(MSBuildProjectDirectory.Contains('Tests')) Or '$(A)' == ''" />`, null],
  [`<Exec Command="git describe > /dev/null" />`, null],
  [`<Exec Command="git describe 2>NUL" />`, null],
  [`<Exec Command="/bin/sh build/x.sh" />`, null],
  [`<Exec Command="git --version &amp;&amp; /usr/bin/env node ../build/x.js --out=$(OutDir)" />`, null],
  [`<Exec Command="cd ../build &amp;&amp; node x.js" />`, null],
  [`<Exec Command="node &quot;$(MSBuildThisFileDirectory)../build/x.js&quot; @(Compile->'%(Identity)', ' ')" />`, null],
  ["<PostBuildEvent>node $(ProjectDir)../build/x.js $(TargetPath)</PostBuildEvent>", null],
  [`<PostBuildEvent>copy "$(TargetPath)" "$(ProjectDir)..\\build\\my tools\\"</PostBuildEvent>`, null],
  [`<Exec Command="sh -c &quot;node $(OutDir)x.js ../build/y&quot;" />`, null],
  [`<Exec Command="/bin/sh -c &quot;node $(OutDir)x.js&quot; > /dev/null" />`, null],
  [`<Tool>/usr/bin/env node $(OutDir)x.js ../build/y</Tool><Exec Command="$(Tool) z" />`, null],
  [`<Exec Command="git log --format=%25H -1 &amp;&amp; echo a:b c=d" />`, null],
  [`<Exec Command="protoc -I$(ProjectDir)../protos a.proto" />`, null],
  [`<Exec Command="cd .. &amp;&amp; node x.js" />`, null],
  [`<Exec Command="git log -1 --format=%cd --date=format:%Y%m%d" />`, null],
  [`<Exec Command="git log -1 --format=&quot;%h:%s&quot;" />`, null],
  [`<Exec Command="date &quot;+%Y%m%d&quot;" />`, null],
  [`<PreBuildEvent>printf "%s:%s" a b</PreBuildEvent>`, null],
  [`<PropertyGroup Condition="$(MSBuildProjectDirectory.ToLower().Contains('test'))" />`, null],
  [`<Import Project="..\\build\\Shared.projitems" Label="Shared" />`, null],
  [
    "<PackageReleaseNotes>$([System.IO.File]::ReadAllText('$(MSBuildProjectDirectory)/NOTES.md'))</PackageReleaseNotes>",
    null,
  ],
];

/** Commands of a project in `src/App` that go up to the root and stay inside. One step further up they need a run. */
const upward = [
  `<Exec Command="cd ../../web &amp;&amp; npm run build" />`,
  `<Exec Command="cd ../.. &amp;&amp; npm run build" />`,
  `<Exec Command="pushd ../../web" />`,
  `<Exec Command="cd &quot;../../web&quot; &amp;&amp; npm run build" />`,
  "<PreBuildEvent>cd ../../web\nnpm run build</PreBuildEvent>",
  `<Args>--in "$(A)" --out "../../web/x"</Args><Exec Command="tool $(Args)" />`,
  `<Args>"$(ProjectDir)a.xml" "../../web/x"</Args><Exec Command="tool $(Args)" />`,
  `<Args>-I$(A) -I../../web</Args><Exec Command="tool $(Args)" />`,
  `<Args>$(A) ../../web/x</Args><Exec Command="tool $(Args)" />`,
  `<Exec Command="sh -c &quot;node $(OutDir)x.js ../../web/y&quot;" />`,
  `<Exec Command="cmd /c &quot;copy $(TargetPath) ..\\..\\web\\&quot;" />`,
];

/** Ordinary files, by what they are for. */
const shapes: [string, string, string, RegExp | null][] = [
  [
    "a tool that every project runs from its own folder",
    "Directory.Build.targets",
    `<Target Name="Notice" AfterTargets="Build"><Exec Command="node ../build/x.js" /></Target>`,
    null,
  ],
  [
    "central package versions",
    "Directory.Packages.props",
    `<PropertyGroup>
      <ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>
      <TestVersion Condition="'$(TestVersion)' == ''">17.8.0</TestVersion>
    </PropertyGroup>
    <ItemGroup><PackageVersion Include="Microsoft.NET.Test.Sdk" Version="$(TestVersion)" /></ItemGroup>`,
    null,
  ],
  [
    "shared settings",
    "Directory.Build.props",
    `<PropertyGroup>
      <RepositoryRoot>$(MSBuildThisFileDirectory)</RepositoryRoot>
      <Nullable>enable</Nullable>
      <IsTests>$(MSBuildProjectName.EndsWith('.Tests'))</IsTests>
      <NoWarn>$(NoWarn);CS1591</NoWarn>
    </PropertyGroup>
    <ItemGroup Condition="$(IsTests)"><Using Include="Xunit" /></ItemGroup>`,
    null,
  ],
  [
    "settings that take in those above",
    "T/Directory.Build.props",
    `<Import Project="$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)../'))" />
    <PropertyGroup><IsPackable>false</IsPackable></PropertyGroup>`,
    null,
  ],
  [
    "output in one folder",
    "Directory.Build.targets",
    `<PropertyGroup>
      <PackageOutputPath>$([System.IO.Path]::Combine('$(RepositoryRoot)', 'artifacts', '$(Configuration)'))</PackageOutputPath>
    </PropertyGroup>`,
    null,
  ],
  [
    "linked files",
    "T/T.csproj",
    `<ItemGroup>
      <Compile Include="..\\build\\**\\*.cs" Link="Shared\\%(RecursiveDir)%(Filename)%(Extension)" />
      <None Include="..\\version.txt" CopyToOutputDirectory="PreserveNewest" />
    </ItemGroup>`,
    null,
  ],
  [
    "a commit in the version",
    "Directory.Build.targets",
    `<Target Name="Commit" BeforeTargets="GetAssemblyVersion">
      <Exec Command="git rev-parse --short HEAD 2>/dev/null" ConsoleToMSBuild="true" StandardOutputImportance="low">
        <Output TaskParameter="ConsoleOutput" PropertyName="SourceRevisionId" />
      </Exec>
    </Target>`,
    null,
  ],
  [
    "a generator in the repository",
    "T/T.csproj",
    `<Target Name="Generate" BeforeTargets="CoreCompile" Inputs="..\\build\\names.txt" Outputs="$(IntermediateOutputPath)Names.g.cs">
      <Exec Command="node &quot;$(MSBuildThisFileDirectory)..\\build\\x.js&quot; &quot;$(IntermediateOutputPath)Names.g.cs&quot;" />
      <ItemGroup><Compile Include="$(IntermediateOutputPath)Names.g.cs" /></ItemGroup>
    </Target>`,
    null,
  ],
  [
    "a project for several frameworks and systems",
    "T/T.csproj",
    `<PropertyGroup>
      <TargetFrameworks>net8.0;netstandard2.0</TargetFrameworks>
      <Modern>$([MSBuild]::IsTargetFrameworkCompatible('$(TargetFramework)', 'net8.0'))</Modern>
    </PropertyGroup>
    <ItemGroup Condition="$([MSBuild]::IsOSPlatform('Windows'))"><Compile Remove="Unix/**" /></ItemGroup>`,
    null,
  ],
  [
    "a library of a neighbour",
    "T/T.csproj",
    `<ItemGroup>
      <Reference Include="Foo"><HintPath>..\\..\\shared\\Foo.dll</HintPath></Reference>
    </ItemGroup>`,
    /^names .*shared\/Foo\.dll, outside the checkout \(line 3\)$/,
  ],
  [
    "a certificate of the user",
    "T/T.csproj",
    `<!-- For the
      browser. -->
    <Target Name="Trust" AfterTargets="Build"><Exec Command="cp ~/.certs/dev.pem $(OutDir)" /></Target>`,
    /^names ~\/\.certs\/dev\.pem in a command.* \(line 4\)$/,
  ],
];

test("dotnet test: which values of a project file need a run", async (t) => {
  const w = world(t);
  const beside = shared({ cwd: w.cwd }).replaceAll("\\", "/");
  for (const name of ["All.sln", "version.txt", "Directory.Build.props", "T/T.csproj", "build/deep/x.txt"])
    w.write(name, "x");
  const spaced = `${dirname(beside)}/my shared`;
  mkdirSync(spaced);
  writeFileSync(`${spaced}/Foo.dll`, "x");
  const look = (file: string, text: string) => {
    const path = join(w.cwd, file);
    const homes = /proj$|\.sln$/.test(file) ? [] : [join(w.cwd, "T")];
    return strays(path, text, { folder: dirname(path), homes, root: w.cwd }, {});
  };
  const same = (seen: string | null, wanted: RegExp | null) =>
    wanted === null ? assert.equal(seen, null) : assert.match(seen ?? "nothing", wanted);
  for (const [form, wanted] of forms)
    await t.test(form, () => {
      const text = form
        .replace("^^", `${beside.replace(/shared$/, 'sh"ar"ed')}/Foo.dll`)
        .replace("~~", `${spaced.replaceAll(" ", "\\ ")}/Foo.dll`)
        .replace(/@(?=[/,])/, beside)
        .replace(/#(?=[/\\<"&'])/g, spaced);
      same(look("T/T.csproj", `<Project>\n${text}</Project>`), wanted);
    });
  for (const form of upward)
    await t.test(form, () => {
      same(look("src/App/App.csproj", `<Project>${form}</Project>`), null);
      const further = form.replace(/\.\.([\\/])\.\./, "..$1..$1..");
      same(look("src/App/App.csproj", `<Project>${further}</Project>`), /outside/);
    });
  for (const [name, file, text, wanted] of shapes)
    await t.test(name, () => same(look(file, `<Project>\n${text}\n</Project>`), wanted));
  await t.test("a very long value", () => {
    const began = performance.now();
    const [value, word] = ["a".repeat(200_000), "b".repeat(200_000)];
    same(look("T/T.csproj", `<Project><A>${value}</A><Exec Command="${word}" /></Project>`), null);
    assert.ok(performance.now() - began < 2000);
  });
  await t.test("a path outside where nothing lies yet", () => {
    const file = `${beside}/later.props`;
    const text = `<Project><Import Project="${file}" Condition="Exists('${file}')" /></Project>`;
    same(look("T/T.csproj", text), null);
    writeFileSync(file, "<Project />");
    same(look("T/T.csproj", text), /later\.props, outside/);
  });
  for (const [file, text] of Object.entries(large)) w.write(file, text);
  for (const [file, text] of Object.entries(large))
    if (/\.(csproj|props|targets|sln)$/.test(file)) await t.test(`large: ${file}`, () => same(look(file, text), null));
});

test("dotnet test: a solution of many projects, with rules of its own, keeps its reuse", withFake, async (t) => {
  const w = fake(t, large);
  // A submodule nobody checked out, as in a new worktree.
  mkdirSync(join(w.cwd, "apps", "other"), { recursive: true });
  w.git("update-index", "--add", "--cacheinfo", `160000,${w.git("rev-parse", "HEAD")},apps/other`);
  w.git("commit", "-qm", "x");
  for (const words of [["T"], ["T/T.csproj", "--filter", "FullyQualifiedName~App"], ["All.sln", "-c", "Debug"]])
    await t.test(words.join(" "), () => {
      assert.equal(w.pass(...words).reusable, true, w.last().why ?? "");
      assert.equal(w.lookup(...words), 0, w.said());
    });
});

test("dotnet test: a run that connected is not reused", withFake, async (t) => {
  for (const [scenario, why] of [
    ["http", /opened a connection/],
    ["unix", /opened a connection/],
    ["dns", /looked up/],
    ["pass+http", /opened a connection/],
    ["blind:pass", /not watched/],
    ["dropped:pass", /lost events/],
    ["odbc:pass", /loaded System\.Data\.Odbc/],
  ] as const)
    await t.test(scenario, () => {
      const w = fake(t);
      w.tell("scenario", scenario);
      const row = w.pass("T");
      assert.equal(row.verdict, "green");
      assert.match(row.why ?? "", why);
      assert.equal(w.lookup("T"), 75);
    });
  await t.test("a process whose trace stops midway", () => {
    const w = fake(t);
    w.tell("scenario", "crash");
    assert.equal(w.run("T").code, 1);
    assert.equal(w.last().verdict, "red");
  });
});

test("dotnet test: a filter that matches nothing is no pass", withFake, (t) => {
  const w = fake(t);
  w.tell("scenario", "nomatch");
  const run = w.run("T", "--filter", "Nothing");
  assert.equal(run.code, 126);
  assert.match(run.err, /no test matches the name pattern in T/);
  assert.equal(w.last().verdict, "empty");
  assert.equal(w.wrapped(["--allow-empty", "dotnet", "test", "T", "--filter", "Nothing"]).code, 0);
  assert.equal(w.lookup("T", "--filter", "Nothing"), 75);
  // Without a filter nobody mistyped anything.
  assert.equal(w.run("T").code, 0);
  assert.equal(w.last().verdict, "empty");
  // In one of two projects a filter may well match nothing.
  w.tell("scenario", "nomatch+pass");
  assert.equal(w.pass("T", "--filter", "Some").reusable, true, w.last().why ?? "");
});

test("dotnet test: a report that is missing or cut short makes a partial run", withFake, async (t) => {
  for (const scenario of ["pass+lost:pass", "pass+cut:pass", "lost:pass"])
    await t.test(scenario, () => {
      const w = fake(t);
      w.tell("scenario", scenario);
      assert.equal(w.pass("T").verdict, "partial");
      assert.equal(w.lookup("T"), 75);
    });
});

test("dotnet test: reports and collectors the caller asked for", withFake, async (t) => {
  const w = fake(t);
  const results = join(w.cwd, "T", "TestResults");
  await t.test("a trx of their own is read and stays", () => {
    const run = w.run("T", "--logger", "trx");
    assert.match(run.out, /Results File: .*theirs/);
    assert.equal(w.last().counts?.tests, 8);
    assert.match(w.last().why ?? "", /logger|not declared/);
    assert.ok(existsSync(join(results, "theirs_net8.0_20261231190440.trx")));
    rmSync(results, { recursive: true });
  });
  await t.test("beside another logger ours leaves nothing behind", () => {
    const run = w.run("T", "--logger", "html;LogFileName=x.html");
    assert.doesNotMatch(run.out, /Results File/);
    assert.equal(w.last().counts?.tests, 8);
    assert.equal(w.last().reusable, false);
    assert.ok(!existsSync(results));
    mkdirSync(results);
    w.run("T", "--logger", "html;LogFileName=x.html");
    assert.ok(existsSync(results), "a folder that was there before stays");
    rmSync(results, { recursive: true });
  });
  await t.test("what tests of another framework attach stays, and the copies beside our report go", () => {
    const nunit = project(`<ItemGroup><PackageReference Include="NUnit" Version="4.2.2" /></ItemGroup>`);
    const w = fake(t, { "T/T.csproj": nunit }, { outputs: ["**/TestResults"] });
    const results = join(w.cwd, "T", "TestResults");
    const run = w.run("T");
    assert.doesNotMatch(run.out, /Results File/);
    assert.equal(w.last().reusable, true, w.last().why ?? "");
    assert.ok(!existsSync(results));
    w.tell("attaches", "yes");
    assert.equal(w.wrapped(["--fresh", "to attach", "dotnet", "test", "T"]).code, 0);
    assert.deepEqual(Object.keys(w.bytes(results)), [join(results, "attached.txt")]);
  });
  await t.test("a folder for our report alone, which comes and goes, says nothing", () => {
    const nunit = project(`<ItemGroup><PackageReference Include="NUnit" Version="4.2.2" /></ItemGroup>`);
    const w = fake(t, { "T/T.csproj": nunit });
    w.pass("T");
    w.write("T/Tests.cs", "// other");
    assert.equal(w.pass("T").reusable, true, w.last().why ?? "");
    assert.equal(w.lookup("T"), 0, w.said());
    // Git does not see an empty folder that the tests leave beside it.
    w.tell("leaves", "left");
    assert.equal(w.wrapped(["--fresh", "to leave a folder", "dotnet", "test", "T"]).code, 0);
    assert.match(w.last().why ?? "", /^the folder T was written during the run/);
    rmSync(join(w.temp, "leaves"));
    // What the tests leave there is a file nobody declared.
    w.tell("attaches", "yes");
    assert.equal(w.wrapped(["--fresh", "to attach", "dotnet", "test", "T"]).code, 0);
    assert.equal(w.last().reusable, false);
  });
  await t.test("a logger for people changes nothing", () => {
    assert.equal(w.pass("T", "--logger", "console;verbosity=detailed").reusable, true, w.last().why ?? "");
  });
  for (const words of [
    ["--collect", "XPlat Code Coverage"],
    ["--blame"],
    ["--diag", "log.txt"],
    ["-o", "out"],
    ["--", "NUnit.TestOutputXml=out"],
  ])
    await t.test(words.join(" "), () => {
      w.pass("T", ...words);
      assert.equal(w.last().reusable, false);
      assert.equal(w.lookup("T", ...words), 75);
    });
});

test("dotnet: what cannot be read gives the exit code and the time only", withFake, async (t) => {
  const w = fake(t);
  const plain = /still-green sees only its exit code/;
  for (const words of [
    ["vstest", "T.dll"],
    ["run", "--project", "T"],
    ["test", "T/bin/T.dll"],
    ["test", "T", "--list-tests"],
    ["test", "T", "-bl"],
    ["test", "T", "--newFlag"],
    ["test", "T", "other"],
    ["test", "T", "--", "Unknown.Setting=1"],
    ["test"],
  ])
    await t.test(words.join(" "), () => assert.match(w.why(...words), plain));
  await t.test("another SDK", () => {
    w.tell("sdk", "10.0.100");
    assert.match(w.why("test", "T"), plain);
    rmSync(join(w.temp, "sdk"));
    assert.doesNotMatch(w.why("test", "T"), plain);
  });
  await t.test("Microsoft.Testing.Platform", () => {
    w.write(
      "Directory.Build.props",
      "<Project><PropertyGroup><EnableMSTestRunner>true</EnableMSTestRunner></PropertyGroup></Project>",
    );
    assert.match(w.why("test", "T"), plain);
    rmSync(join(w.cwd, "Directory.Build.props"));
  });
  const group = (text: string) => `<Project><PropertyGroup>${text}</PropertyGroup></Project>`;
  const loggers = `<RunSettings><LoggerRunSettings><Loggers><Logger friendlyName="trx" /></Loggers></LoggerRunSettings></RunSettings>`;
  for (const [name, files, env] of [
    ["a logger in the project", { "T/T.csproj": group("<VSTestLogger>trx</VSTestLogger>") }],
    [
      "a results folder above it",
      { "Directory.Build.props": group("<VSTestResultsDirectory>r</VSTestResultsDirectory>") },
    ],
    ["settings above it", { "Directory.Build.targets": group("<VSTestCLIRunSettings>a=b</VSTestCLIRunSettings>") }],
    ["a logger in the environment", {}, { VSTestLogger: "trx" }],
    ["a file of settings in the environment", {}, { RunSettingsFilePath: "x.runsettings" }],
    [
      "a file of settings that an imported file names",
      {
        "Directory.Build.props": `<Project><Import Project="eng/Testing.props" /></Project>`,
        "eng/Testing.props": group(
          "<RunSettingsFilePath>$(MSBuildThisFileDirectory)loggers.runsettings</RunSettingsFilePath>",
        ),
        "eng/loggers.runsettings": loggers,
      },
    ],
    ["the SDK of the other platform", { "eng/Testing.props": `<Project><Sdk Name='MSTest.Sdk' /></Project>` }],
  ] as [string, Record<string, string>, NodeJS.ProcessEnv?][])
    await t.test(`${name}: the command as it is`, () => {
      const w = fake(t, files);
      Object.assign(w.env, env);
      assert.match(w.why("test", "T"), plain);
      assert.equal(w.run("T").code, 0);
      assert.ok(readFileSync(join(w.temp, "ran"), "utf8").endsWith('["test","T"]\n'));
    });
  await t.test("a logger as a property: the command as it is", () => {
    assert.match(w.why("test", "T", "-p:VSTestLogger=trx"), plain);
  });
  await t.test("no option of the runner is taken for a value of ours", () => {
    assert.match(w.why("test", "T", "-v", "q", "-m:1", "--disable-build-servers", "/nologo"), /no run of this command/);
  });
});

test("dotnet test: a stopped run takes the place of an older pass", withFake, (t) => {
  const w = fake(t);
  w.pass("T");
  assert.equal(w.lookup("T"), 0, w.said());
  w.tell("scenario", "stop");
  const stopped = w.wrapped(["--fresh", "again", "dotnet", "test", "T"]);
  assert.equal(stopped.signal, "SIGTERM", stopped.err);
  assert.equal(w.last().verdict, "stopped");
  assert.equal(w.lookup("T"), 75);
});

/** The real SDK, as a global.json in the project chooses it. */
const pinned = '{ "sdk": { "version": "8.0.100", "rollForward": "latestFeature" } }';

const tests = `using System.Net.Sockets;
using Xunit;
namespace App;
public class Good {
  [Fact] public void One() => Assert.Equal("42", File.ReadAllText("data.txt").Trim());
  [Theory] [InlineData(1)] [InlineData(2)] public void Many(int n) => Assert.True(n > 0);
  [Fact(Skip = "later")] public void Later() { }
}
public class Net {
  [Fact] public void Connects() {
    using var client = new TcpClient();
    if (File.Exists("connect.txt")) try { client.Connect("127.0.0.1", 9); } catch (SocketException) { }
  }
  [Fact] public void Pipes() { if (File.Exists("pipe.txt")) Pipe(); }
  // In a method of its own, since .NET loads what a method names before it begins.
  static void Pipe() {
    var name = OperatingSystem.IsWindows() ? "still-green-none" : "/tmp/still-green-none";
    using var pipe = new System.IO.Pipes.NamedPipeClientStream(name);
    try { pipe.Connect(100); } catch (TimeoutException) { }
  }
}
`;

test("the real dotnet test", async (t) => {
  const w = repo(t, {
    ".gitignore": ignore,
    "global.json": pinned,
    "T/T.csproj": project(`<ItemGroup><None Update="*.txt" CopyToOutputDirectory="PreserveNewest" /></ItemGroup>`),
    "T/Tests.cs": tests,
    "T/data.txt": "42",
  });
  Object.assign(w.env, { DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1", MSBUILDDISABLENODEREUSE: "1" });
  const asked = spawnSync("dotnet", ["--version"], { cwd: w.cwd, env: w.env, encoding: "utf8" });
  if (asked.status !== 0 || !asked.stdout.trim().startsWith("8.")) {
    t.skip("no .NET SDK 8 here, so nothing of this ran against the real dotnet");
    return;
  }
  // On a new machine NuGet writes its settings for the user at the first question.
  w.bare(["dotnet", "nuget", "list", "source"]);
  const words = ["test", "T", "--disable-build-servers", "-m:1"];
  const run = (...more: string[]) => {
    const result = w.wrapped(["dotnet", ...words, ...more]);
    const { why } = last();
    // Now and then the runtime leaves a trace that cannot be read. That rules out reuse and says nothing about the rest.
    if (!/cannot be told: /.test(why ?? "")) return result;
    t.diagnostic(`run again: ${why}`);
    return w.wrapped(["--fresh", "the trace could not be read", "dotnet", ...words, ...more]);
  };
  let said = "";
  const lookup = (...more: string[]) => {
    const { code, err } = w.wrapped(["--reuse-only", "dotnet", ...words, ...more]);
    said = err;
    return code;
  };
  const last = () => {
    const row = w
      .records()
      .sort((a, b) => a.at.localeCompare(b.at))
      .at(-1);
    assert.ok(row);
    return row;
  };
  const pass = (...more: string[]) => {
    const result = run(...more);
    assert.equal(result.code, 0, result.out + result.err);
    return last();
  };
  await t.test("the first run builds, and its pass holds", () => {
    const result = run();
    assert.equal(result.code, 0, result.out + result.err);
    const row = last();
    assert.equal(row.verdict, "green", result.err);
    assert.deepEqual(row.counts, { files: 2, tests: 6, failed: 0, skipped: 1 });
    assert.deepEqual(
      row.files.map(([file, , , , , project]) => [file, project]),
      [
        ["T/App.Good", "T (net8.0)"],
        ["T/App.Net", "T (net8.0)"],
      ],
    );
    assert.equal(row.reusable, true, row.why ?? "");
    assert.equal(lookup(), 0, said);
  });
  await t.test("the output is the command's own, and a build with nothing to do changes nothing", () => {
    const bare = w.bare(["dotnet", ...words]);
    assert.equal(bare.code, 0, bare.out);
    assert.equal(lookup(), 0, said);
    const wrapped = w.wrapped(["--fresh", "to compare", "dotnet", ...words]);
    const steady = (text: string) =>
      text
        .replace(/\d\d:\d\d:\d\d\.\d+/g, "T")
        .replace(/(< )?\d+ m?s\b/g, "N")
        .split(/\r?\n/)
        .sort();
    assert.deepEqual(steady(wrapped.out), steady(bare.out));
    assert.ok(!existsSync(join(w.cwd, "T", "TestResults")));
  });
  await t.test("a filter that matches nothing", () => {
    assert.equal(w.bare(["dotnet", ...words, "--filter", "Nothing"]).code, 0);
    assert.equal(run("--filter", "Nothing").code, 126);
    assert.equal(last().verdict, "empty");
    assert.equal(pass("--filter", "FullyQualifiedName~Good").counts?.tests, 4);
  });
  await t.test("binaries of older sources pass, and prove nothing", () => {
    pass();
    w.write("T/Tests.cs", tests.replace(`"42"`, `"43"`));
    const row = pass("--no-build");
    assert.equal(row.verdict, "green");
    assert.equal(row.reusable, false);
    assert.equal(lookup("--no-build"), 75);
    assert.equal(lookup(), 75);
    const { code } = run();
    w.write("T/Tests.cs", tests);
    assert.equal(code, 1);
    assert.deepEqual(last().failed, [["T/App.Good", "One"]]);
  });
  await t.test("a connection, though it stays on this machine and fails", () => {
    w.write("T/connect.txt", "yes");
    const row = pass();
    assert.match(row.why ?? "", /opened a connection/);
    assert.equal(lookup(), 75);
  });
  await t.test("a named pipe, which is no socket on Windows", () => {
    for (const folder of ["T", "T/bin/Debug/net8.0"]) rmSync(join(w.cwd, folder, "connect.txt"));
    assert.equal(pass().reusable, true, last().why ?? "");
    w.write("T/pipe.txt", "yes");
    assert.match(pass().why ?? "", posix ? /opened a connection/ : /loaded System\.IO\.Pipes/);
    assert.equal(lookup(), 75);
  });
  await t.test("a build that fails", () => {
    w.write("T/Tests.cs", "broken");
    assert.equal(run().code, 1);
    assert.equal(last().verdict, "red");
    assert.equal(readFileSync(join(w.cwd, "T", "Tests.cs"), "utf8"), "broken");
  });
});
