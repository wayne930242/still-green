import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { variable } from "../src/which.ts";
import { node, repo } from "./repo.ts";
import { posix } from "./world.ts";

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
const value = (name) => words[words.indexOf(name) + 1];
const has = (name) => words.includes(name);
const target = words.find((word, i) => !word.startsWith("-") && !/^--(results-directory|logger|filter|collect|environment)$/.test(words[i - 1] ?? ""));
const home = resolve(target?.endsWith("proj") ? dirname(target) : (target ?? "."));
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
if (told("scenario") === "stop") {
  process.kill(process.ppid, "SIGTERM");
  setTimeout(() => {}, 20_000);
} else {
  scenarios.forEach((word, i) => {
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
    let report = readFileSync(file(".trx"), "utf8").replaceAll("@BIN@", bin).replace(/ start="[^"]*"/, ' start="' + start + '"');
    if (how === "cut") report = report.slice(0, -20);
    const path = join(results, prefix + "_net8.0_2026123119044" + i + ".trx");
    mkdirSync(results, { recursive: true });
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
  await t.test("a project in noReuse", () => {
    const w = fake(t, {}, { noReuse: ["T"] });
    assert.match(w.pass("T").why ?? "", /^T\/App\.\w+ is in noReuse/);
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
});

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
    const w = fake(t, { "Directory.Build.rsp": "-p:Some=1" });
    assert.match(w.pass("T").why ?? "", /Directory\.Build\.rsp sets a property/);
  });
  await t.test("Directory.Build.props above the checkout", () => {
    const w = fake(t);
    writeFileSync(join(w.cwd, "..", "Directory.Build.props"), "<Project />");
    assert.match(w.pass("T").why ?? "", /Directory\.Build\.props lies outside the checkout/);
  });
  for (const [name, more, why] of [
    ["a reference", `<ItemGroup><ProjectReference Include="..\\..\\temp" /></ItemGroup>`, /outside the checkout/],
    ["coverage", `<PropertyGroup><CollectCoverage>true</CollectCoverage></PropertyGroup>`, /more than an answer/],
  ] as const)
    await t.test(`${name} in the project file`, () => {
      const w = fake(t, { "T/T.csproj": project(more) });
      assert.match(w.pass("T").why ?? "", why);
      assert.equal(w.lookup("T"), 75);
    });
  await t.test("a property on the command line, whose value stays hidden", () => {
    const w = fake(t);
    const row = w.pass("T", "-p:Password=secret");
    assert.match(row.why ?? "", /MSBuild property/);
    assert.doesNotMatch(JSON.stringify(row), /secret/);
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
    assert.deepEqual(w.bytes(results), {});
    rmSync(results, { recursive: true });
  });
  await t.test("a logger for people changes nothing", () => {
    assert.equal(w.pass("T", "--logger", "console;verbosity=detailed").reusable, true, w.last().why ?? "");
  });
  for (const words of [["--collect", "XPlat Code Coverage"], ["--blame"], ["--diag", "log.txt"], ["-o", "out"]])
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
  });
  await t.test("no option of the runner is taken for a value of ours", () => {
    rmSync(join(w.cwd, "Directory.Build.props"));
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
  const run = (...more: string[]) => w.wrapped(["dotnet", ...words, ...more]);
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
    const row = pass();
    assert.equal(row.verdict, "green");
    assert.deepEqual(row.counts, { files: 2, tests: 5, failed: 0, skipped: 1 });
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
  await t.test("a build that fails", () => {
    w.write("T/Tests.cs", "broken");
    assert.equal(run().code, 1);
    assert.equal(last().verdict, "red");
    assert.equal(readFileSync(join(w.cwd, "T", "Tests.cs"), "utf8"), "broken");
  });
});
