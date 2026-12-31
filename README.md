# still-green

One command in front of every test run: `still-green <the test command you use today>`.
It runs that command unchanged and keeps one record of the run.
In a project that has a `still-green.json`, it does not run again what already passed on the same inputs.

```sh
npm install --save-dev still-green
```

```json
{
  "scripts": {
    "test": "still-green node --test \"tests/*.test.ts\""
  }
}
```

It needs Node 22.19 or newer and has no dependencies.
Put it directly in front of the test runner: in front of `npm test` it sees only npm's exit code.

## What stays the same

The command gets its arguments, folder, stdin, stdout and stderr directly; only the stdout of `dotnet test` [passes through still-green](#net).
Its exit code is the answer, and when a signal ends it, the same signal ends still-green.
still-green passes SIGTERM, SIGHUP, SIGINT and SIGQUIT on and waits for the command.
Ctrl-C and Ctrl-\ in a terminal reach the command from the terminal, so still-green does not send them again.
A SIGINT or SIGQUIT that another program sends to still-green alone, while it runs in the foreground of a terminal, looks the same and is not passed on.
If the record cannot be written, still-green says so on stderr, and the answer stays the command's.

There is one exception.
When `node --test` ends 0 but no file or test name matches the pattern you typed, still-green ends 126.
The same applies to `vitest run -t <pattern>` when Vitest finds files but no test name matches, and to `dotnet test --filter <expression>` when no test of any project matches.
`--allow-empty` keeps the 0.
A run in which every test is skipped, a file of plain assertions and an empty shard keep their 0, and one line on stderr says that no test ran.

## Commands

```text
still-green [--allow-empty] [--tier small|large|all] [--fresh "<why>"] [--reuse-only] [--] <test command>
still-green why <test command>
still-green report [--json] [--since 7d] [DIR…]
still-green --help
still-green --version
```

Wrong use of still-green's own options ends 2, and nothing runs.
A command that is not found ends 127.

| Variable | Effect |
|---|---|
| `STILL_GREEN=off` | Runs the command and nothing else. |
| `STILL_GREEN=reuse-only` | The same as `--reuse-only`, for a caller that cannot reach the words, as before `npm test`. Since 0.2.0; an older still-green runs the command. |
| `STILL_GREEN_DIR` | Keeps the records in this folder. |

still-green sets `STILL_GREEN_RUN` for the command.
A still-green inside that run only runs its own command and leaves no record.

## Reuse

With a [`still-green.json`](#configuration), a command that passed in the last 24 hours ends 0 at once while its inputs are the same:

```text
still-green: not run: passed 14 min ago on the same inputs (run 7f3a9c11, 3 files, 41 tests, 12 s). Again: --fresh "<why>"
```

The inputs are the command, the project's folder in the checkout, the files of the checkout as they lie on disk and whether git tracks them, the commit, installed packages, `.env*` files, the environment, whether the output goes to a terminal, the versions of Node, the system and still-green, the time zone, and what the configuration adds.
Another worktree on the same machine has the same inputs when all of these are equal.

| Command | Effect |
|---|---|
| `still-green why <test command>` | Says whether the command would run, and every reason. It starts no test and writes nothing. |
| `--fresh "<why>"` | Runs although a pass holds, and records the reason. |
| `--reuse-only` | Ends 0 when a pass holds, else 75. It never starts a test. Ask with the output going where the run's will go: a pass seen on a terminal does not answer through a pipe. |

In doubt the command runs. That is so when

- something failed on the same inputs before, in this command or another one, even if it passed since;
- the last run of this command on the same inputs was stopped, or proved too little to be reused. For `vitest run` and `dotnet test` that holds while the run lasts and after SIGKILL to still-green, too;
- a file that git ignores is not declared, a link leaves the checkout, or git cannot vouch for the files (a submodule that is checked out and not clean, a nested repository, a filter, converted line ends, `core.filemode=false`);
- a test file is large, ran no test, or reached another machine over TCP or UDP;
- a file was written during the run and is no output, even if its content is the same as before, or one came and went in a folder where no output is made;
- `NODE_OPTIONS` holds a quote;
- a path in `noReuse`, or a plain path in `tiers.large.files`, matches nothing;
- the run asks for more than an answer, such as coverage (also when a tool such as `c8` stands before still-green) or a report for a machine;
- still-green knows only the exit code of the runner ([supported runners](#supported-runners)).

In projects that reuse passes, [`preload/connect.cjs`](preload/connect.cjs) watches connections in Node test processes and in Vitest forks and threads.
It does not block connections.
For `dotnet test` the .NET runtime itself notes them ([.NET](#net)).

still-green cannot see everything a test depends on. These stay open:

- files outside the checkout that a test opens by itself, and programs it finds on `PATH`: name their versions as `facts`;
- a wrong line in `outputs`;
- a file that changed or went missing inside an installed package of the same version. In a package with an install script only a change that keeps the file's size stays unseen;
- settings above the git root, such as a `package.json` there with `"type": "module"`;
- the path of the checkout and its kind: in a linked worktree `.git` is a file, so a test that reads `.git/HEAD` passes only in the main checkout. Name such a test in `noReuse`;
- tags, branches and what is staged. Name a test that reads them in `noReuse`;
- the clock: a test that begins to fail on a certain date stays green until the pass is too old, 24 hours by default;
- an edit that keeps a file's size and puts its old time back within the same second, which git does not notice;
- state an earlier test left behind, empty folders, and services on the same machine;
- connections made by a program that a test starts, and names a test only looks up in DNS;
- a failure that a stopped run had not reported yet, and any failure of a `vitest run` or `dotnet test` whose still-green was ended by SIGKILL: passes of other commands on the same inputs still hold;
- a `node --test` run whose still-green was ended by SIGKILL: it leaves no mark, so every older pass still holds;
- the time a file was written, for a test that compares such times;
- a failure seen only on another machine. Records are meant for one machine: do not share their folder between two.

## Tiers and times

A test file is large when a glob in `tiers.large.files` matches its path or a folder it is in, and small otherwise, so a new file needs no list.
`--tier small` runs the small files among those a `node --test` command names, `--tier large` the large ones.
A tier without a file ends 126.
Large files always run: a pass that holds one is never reused.

`still-green report` lists the slowest files, the time of each tier and the time of the whole against `budget`.
Given folders, such as the records of several CI shards, it reads them as one run.
It ends 0 over budget too.
A small file whose last five quiet runs have a median over `small.file` is named after the run and in the report.

## Records

Each run writes one JSON file, readable only by you:

```text
~/.local/state/still-green/<project>/runs/<command>/<time>-<key>-<random>.json
```

`XDG_STATE_HOME` moves `~/.local/state`.
Records are kept for 30 days and up to 200 MB per project.

| `verdict` | Meaning |
|---|---|
| `green` | The command ended 0 and a test ran. |
| `red` | The command ended with another code or crashed, or a file failed. |
| `empty` | The command ended 0, but no test ran. |
| `partial` | The command ended 0 without a whole report. |
| `stopped` | A signal stopped the run, or a `vitest run` or `dotnet test` has not ended. |

[`src/record.ts`](src/record.ts) describes every field.
A record never holds output, error messages, environment values, or the value of an option still-green does not know.
It does hold the names of failed tests, and the names of environment variables with four digits of a hash each.
A failure also leaves a mark on its inputs in `red/`, which stays longer than the records.

[Supported runners](#supported-runners) says what a record holds for each runner.
A `node --test` run with `--watch` leaves no record.

## Supported runners

Any command can stand behind still-green. How much it does depends on the runner:

| Runner | Recorded | Reuse of a whole run | Tiers | Reuse per test file |
|---|---|---|---|---|
| `node --test`, Node 22 or newer | Result, time and number of tests per file, and the failed tests | Yes | Yes | No |
| `vitest run`, Vitest 3.2 through 4 | Project, result, time and test counts per file, and the failed tests | Yes | No | No |
| `dotnet test`, SDK 8 with VSTest | Project, result, time and test counts per test class, and the failed tests | Yes | No | No |
| Any other command | Exit code and time | No | No | No |

When `node --test` runs with `--permission` or a Node config file, still-green records only its exit code and time.

Use the project's own `vitest run`, directly or through `npx`, `bunx` or `pnpm exec`.
Other versions, watch, UI, browser, standalone, bench, list and options still-green cannot read give only the exit code and time.
The key covers config, setup files and snapshots in the checkout.
External aliases, an external `envDir` or runner, Vitest 3 workspace files, custom sequencers and pools other than `forks` or `threads` require a run.
An environment package set in the config, other than `node`, `jsdom`, `happy-dom` and `edge-runtime`, always runs.
Shuffle, in the config or on a single `describe`, and workers under `--permission` or with a Node config file require a run too.
So do snapshot writes, coverage, machine reports, `--changed`, `related` and tests that passed only on retry.
Vitest caches in `node_modules/.vite` and ignored `.vitest` directories do not count.

Declare generated files that git ignores in `still-green.json`.
Put files the tests or their tools read in `inputs`, including a generated config that another config extends.
Use `outputs` only for files they never read, such as a report or a write-only `cacheDir`.

### .NET

`dotnet test [<project or solution>] [--filter …]` is tested with xunit 2.
Every other framework with a VSTest adapter, such as NUnit or MSTest, is read through the same report (TRX).
A record names a test class like a file in its project's folder, such as `tests/App.Tests/App.OrderTests`, so `noReuse` can name the project's folder.
A report does not tell in which file a class stands: a file or folder inside a project counts for the whole project there.

These give only the exit code and time:

- another SDK than 8, Microsoft.Testing.Platform, `dotnet vstest`, `dotnet run`, and a built `.dll` or `.exe`;
- a folder with several projects or solutions, and a solution filter (`.slnf`);
- `VSTestLogger`, `VSTestResultsDirectory` or `VSTestCLIRunSettings` in a project, props or targets file, in the environment or as `-p:`, since our words would take their place;
- runsettings with loggers or data collectors, `--collect` and `--blame` without `--logger trx`, and options still-green cannot read.

**What counts beside the usual inputs:** the SDK that `global.json` selects, the installed runtimes, `NuGet.config` and `.editorconfig` above the checkout, NuGet's settings of the user and the machine, MSBuild's extensions of the user, and the user secrets of the projects.

**`bin` and `obj`** need no line in `still-green.json`.
A pass holds as long as both, and the NuGet packages the projects use, are as the run left them.
So a pass does not answer in another worktree, or after `bin` was deleted: there the tests run once.
A build of another configuration beside them does no harm.
A file the tests write into the `bin` of any project rules out reuse, since the next run would find it there; name it in `outputs` if no test reads it.
A `TestResults` folder with files in it needs a line in `outputs`, such as `**/TestResults`.
Unless the only framework is xunit 2, tests may leave files there, so still-green's report goes there too.
It is taken out again, and so is the folder when still-green made it and nothing else is in it.

**Reuse needs a run** with

- `--no-build` or `--no-restore`, which test what an earlier build left;
- an MSBuild property other than `Configuration`, since a build that is up to date does not see it;
- a word in `Directory.Build.rsp` or `MSBuild.rsp` that says more than how MSBuild prints and how many processes it uses;
- a source, a declared input or a submodule's file that came with an older time than the build, such as a file moved into place. MSBuild passes over it; `touch` it;
- a floating package version;
- a project, props or targets file that names a path outside the checkout where something lies, or one still-green cannot follow: `..` behind a property, a variable of the environment, a search above the file (`GetPathOfFileAbove`) that finds nothing in the checkout, or an import of another kind of file. A path outside the checkout where nothing lies yet, such as an optional import, keeps reuse until something lies there;
- a property function still-green does not know, such as `GetFolderPath` or `GetParent`, or one that cuts a part out of a folder's path. It knows those that join paths, search above the file, or give a text, a number, a time or an answer. In a version or a description others do no harm, unless they ask for files or the environment, and what a build only prints does not count;
- a command (`Exec`, `PreBuildEvent`, `PostBuildEvent`) with a word that leads out of the checkout, `~`, a variable of the shell (`$NAME`, `%NAME%`) or an address (`https://…`). `/dev/null` and a program in `/bin` or `/usr/bin` that begins a command are fine;
- a reference to what another build made: a `HintPath` into a `bin` or `obj`, or `BuildProjectReferences` set to false;
- `--arch` or `--runtime` for another kind of machine;
- `Directory.Build.props`, `Directory.Build.targets` or `Directory.Packages.props` above the checkout;
- a logger other than `console`, `--results-directory`, `--output`, `--diag`, a report NUnit is told to write, or coverage in a project file.

**Connections.** A test that opens any connection, also to a database on the same machine, rules out reuse, and so does one that looks up a name.
In projects that reuse passes, still-green asks the .NET runtime of the test processes to write its connections to a file (EventPipe, through `DOTNET_` variables that only these processes and what they start get).
A test process always connects once to `dotnet test`. If that one is missing or the file is cut short, the run is not reused.
So that the file gets its end, VSTest waits up to five seconds for a test process to finish, not a tenth of a second (`VSTEST_TESTHOST_SHUTDOWN_TIMEOUT`).
The runtime does not see connections that native code makes.
A run that loads one of these is therefore not reused: ODBC, OLE DB, Oracle's unmanaged client, the clients of IBM and SAP, Confluent.Kafka, the native gRPC, LDAP (`System.DirectoryServices`), WinHTTP, LibGit2Sharp and, on Windows, SqlClient and named pipes.
Another native client stays open, and so do HTTP/3 and datagrams to an address without a name.
Name such a project in `noReuse`.

**Output.** VSTest prints where it wrote the report still-green reads (`Results File: …`).
still-green takes that line out, so stdout passes through it.
On a terminal it touches nothing, and the line stays.

These stay open:

- a retry that the test framework does not report;
- a source edited while another build was reading it;
- a `bin` and `obj` copied from another checkout: whether MSBuild builds a copied F# library again depends on the times of the copied files, so old binaries may pass;
- what a command of the build fetches without an address that has `://`, such as `npm install` or `git@host:…`;
- a path outside the checkout that a command of the build writes with braces (`/shared/{a,b}.dll`), behind a quote that is not closed, or with a space and its option in the same quotes (`"--from /my files/a.dll"`);
- a test that starts a program from the `bin` of a project it does not refer to: this command does not build that project;
- a test that deletes a file in `bin` which its next run needs.

### Reuse per test file

Reuse per test file needs to know which files a test used.
still-green does not know that yet, so it compares the whole checkout.
Other tools answer it for one runner each, in one of two ways: they record what a test executed, or they follow the imports in the code.
The second way misses what no import shows, such as a data file or a module chosen at run time.

| Runner | Existing answer | How it knows |
|---|---|---|
| Vitest | [testcache](https://github.com/chsotelo/testcache) | Records what each file executed and read |
| Vitest | `vitest related`, `--changed` | Imports |
| Jest | `--findRelatedTests`, `--onlyChanged` | Imports |
| `bun test` | `--changed` | Imports |
| Playwright | `--only-changed` | Imports of the test files, not the app under test |
| pytest | [pytest-testmon](https://github.com/tarpas/pytest-testmon) | Records what each test executed |
| Go | `go test`, built in | The package and its imports, plus files and variables the test read |
| .NET | [TestDetta](https://github.com/selcukgural/TestDetta) | Records coverage per test class |
| .NET | [dotnet-tia](https://github.com/SebHenn/dotnet-tia) | References in the code |

We have not tried these with still-green.
A runner moves into the first table when an adapter in [`src/adapters`](src/adapters) reports its results per file and a test proves that a change which breaks a test is never answered from a record.

## Configuration

`still-green.json` is optional; without it nothing is reused.
The nearest one from the working folder up to the git root counts, and paths in a record are relative to its folder.

```json
{
  "v": 1,
  "project": "my-app",
  "git": "tree",
  "inputs": ["dist/gui"],
  "outputs": ["dist/server", "coverage"],
  "noReuse": ["tests/history.test.ts"],
  "facts": [["git", "--version"]],
  "tiers": { "large": { "files": ["tests/**/*.large.test.ts"] } },
  "small": { "file": "30s", "reuse": "24h" },
  "budget": "10m"
}
```

`project` names the folder of the records; without it, the name in `package.json` does, or else the folder's name.

| Key | Meaning |
|---|---|
| `git` | `"commit"` (default): another commit is another input. `"tree"`: only the files count, so tests on uncommitted files still hold after the commit, except that a new or deleted file costs one more run. Choose it when no test reads the commit or the history. Neither covers tags, branches or what is staged. |
| `inputs` | Files git ignores and tests read, such as a build. They count. |
| `outputs` | Files git ignores and no test reads. |
| `noReuse` | Test files, or folders of them, that depend on more than the inputs, such as the history or another checkout. A run with one of them is never reused. |
| `facts` | Commands whose output counts. |
| `ignoreEnv` | Variables that do not count. still-green already leaves out those that tell only the terminal, the session or the number of workers. |
| `tiers.large.files` | The large test files, or folders of them. |
| `small.file`, `budget` | How long a small file and the whole may take. |
| `small.reuse` | How long a pass holds: `"24h"` unless you say otherwise. `false` turns reuse off. |

Tests that make folders in the checkout, such as `tests/tmp-1`, need `"outputs": ["tests/tmp-*"]`, or their passes are not reused. Folders that stay after the run need a line in `.gitignore` too.

Paths and globs are relative to the file's folder.
[`src/config.ts`](src/config.ts) lists every key the file may have.
With an unknown key or a wrong value still-green names the mistake, runs the command and records nothing.

## Development

```sh
npm ci
npm run check   # types and lint
npm test        # includes a check of the packed package
npm run build
```
