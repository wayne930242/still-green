import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { eventWriter } from "../events.ts";

/** The parts of a `node:test` event we read. */
interface TestEvent {
  type: string;
  data?: {
    name: string;
    nesting: number;
    file?: string;
    /** The file that ran, when a test is defined in a module it imports. Newer Node only. */
    entryFile?: string;
    skip?: string | boolean;
    todo?: string | boolean;
    details?: { passed?: boolean; duration_ms: number; type?: string; error?: { failureType?: string } };
    counts?: { tests: number; skipped: number; todo: number };
  };
}

// Node warns on stderr about a third reporter, so ours must not count. It is loaded before the reporters are connected
// and starts after.
const listeners = EventEmitter.defaultMaxListeners;
EventEmitter.defaultMaxListeners = listeners + 5;

/** Writes what still-green records about a `node --test` run, and prints nothing. */
// biome-ignore lint/correctness/useYield: Node wants a generator, and a yielded text would be printed.
export default async function* report(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  EventEmitter.defaultMaxListeners = listeners;
  let take: ((event: TestEvent) => void) | null = translator();
  for await (const event of source) {
    try {
      take?.(event);
    } catch {
      // An event we do not understand must not break the run. Without `end` it counts as partial.
      take = null;
    }
  }
}

function translator(): (event: TestEvent) => void {
  const folder = process.cwd();
  const write = eventWriter();
  write({ t: "run", runtime: `node ${process.versions.node}` });
  const files = new Set<string>();
  /** Tests counted here, for a run without a process per file: Node then sums up no single file. */
  const own = new Map<string, { ms: number; tests: number; skipped: number }>();
  let summed = false;

  return ({ type, data }) => {
    if (data === undefined) return;
    let file = data.entryFile ?? data.file;
    if (type === "test:summary" && data.counts) {
      const { tests, skipped, todo } = data.counts;
      if (file !== undefined) {
        summed = true;
        write({ t: "tests", file, tests, skipped: skipped + todo });
        return;
      }
      for (const [file, sum] of summed ? [] : own) {
        if (!files.has(file)) write({ t: "file", file, ok: true, ms: Math.round(sum.ms) });
        write({ t: "tests", file, tests: sum.tests, skipped: sum.skipped });
      }
      write({ t: "end" });
      return;
    }
    if (type !== "test:complete" && type !== "test:fail") return;
    // Without a process per file, Node 22 names a file only by the test that stands for it.
    if (file === undefined && data.nesting === 0) file = resolve(folder, data.name);
    if (file === undefined) return;

    const { passed = false, duration_ms: ms = 0, error, type: kind } = data.details ?? {};
    if (resolve(folder, data.name) === file) {
      // Node reports each file as a test of its own. A failed hook of the file has only a `test:fail`.
      if (type === "test:fail") {
        write({ t: "failed", file, name: "" });
      } else {
        files.add(file);
        write({ t: "file", file, ok: passed, ms: Math.round(ms) });
      }
      return;
    }
    // `test:complete` comes at once, `test:fail` only when it is the test's turn to be printed.
    if (type === "test:fail") return;
    if (!passed && !data.todo && error?.failureType !== "subtestsFailed") {
      write({ t: "failed", file, name: data.name.slice(0, 200) });
    }
    const sum = own.get(file) ?? { ms: 0, tests: 0, skipped: 0 };
    own.set(file, sum);
    if (data.nesting === 0) sum.ms += ms;
    if (kind === "suite") return;
    sum.tests += 1;
    if (data.skip || data.todo) sum.skipped += 1;
  };
}
