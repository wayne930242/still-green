# still-green

One command in front of every test run: `still-green <the test command you use today>`.
It runs that command unchanged and keeps one record of the run.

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

The command gets its arguments, folder, stdin, stdout and stderr directly.
Its exit code is the answer, and when a signal ends it, the same signal ends still-green.
still-green passes SIGTERM, SIGHUP and SIGINT on and waits for the command.
Ctrl-C in a terminal reaches the command from the terminal, so still-green does not send it again.
A SIGINT that another program sends to still-green alone, while it runs in the foreground of a terminal, looks the same and is not passed on.
If the record cannot be written, still-green says so on stderr, and the answer stays the command's.

There is one exception.
When the files or the test name you typed match nothing, `node --test` ends 0 and still-green ends 126.
`--allow-empty` keeps the 0.
A run in which every test is skipped, a file of plain assertions and an empty shard keep their 0, and one line on stderr says that no test ran.

## Commands

```text
still-green [--allow-empty] [--] <test command>
still-green --help
still-green --version
```

Wrong use of still-green's own options ends 2, and nothing runs.
A command that is not found ends 127.

| Variable | Effect |
|---|---|
| `STILL_GREEN=off` | Runs the command and nothing else. |
| `STILL_GREEN_DIR` | Keeps the records in this folder. |

still-green sets `STILL_GREEN_RUN` for the command.
A still-green inside that run only runs its own command and leaves no record.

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
| `stopped` | A signal stopped the run. |

[`src/record.ts`](src/record.ts) describes every field.
A record never holds output, error messages, environment values, or the value of an option still-green does not know.
It does hold the names of failed tests.

| Runner | What is recorded |
|---|---|
| `node --test`, Node 22 or newer | Result, time and number of tests per file, and the failed tests |
| Any other command | Exit code and time |

When `node --test` runs with `--permission` or a Node config file, still-green records only its exit code and time.
A run with `--watch` leaves no record.

## Configuration

`still-green.json` is optional.
The nearest one from the working folder up to the git root counts, and paths in a record are relative to its folder.

```json
{
  "v": 1,
  "project": "my-app"
}
```

`project` names the folder of the records; without it, the name in `package.json` does, or else the folder's name.
[`src/config.ts`](src/config.ts) lists every key the file may have; this version uses `project` only.
With an unknown key or a wrong value still-green names the mistake, runs the command and records nothing.

## Development

```sh
npm ci
npm run check   # types and lint
npm test        # includes a check of the packed package
npm run build
```
