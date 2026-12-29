import { readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Reporter, TestCase, TestModule, TestSpecification, TestSuite, Vitest } from "vitest3/node";
import { eventsVariable, eventWriter } from "../events.ts";

/** Vitest loads CLI reporters by their default export. Keep failures even if the run is stopped before its end. */
export default class VitestReporter implements Reporter {
  private write = eventWriter();
  private ctx?: Vitest;
  private specs?: readonly TestSpecification[];
  private broken = false;
  private ended = new Set<string>();
  private failed = new WeakSet<TestCase | TestSuite | TestModule>();

  onInit(ctx: Vitest) {
    this.ctx = ctx;
    this.write({ t: "run", runtime: `node ${process.versions.node}` });
    const watch = process.env.STILL_GREEN_WATCH;
    if (!watch) {
      this.write({ t: "refuse", why: "Vitest worker connections were not watched" });
      return;
    }
    try {
      // Vitest filters process.execArgv. Version 3 builds pools from the root config,
      // version 4 takes the worker arguments from each resolved project instead.
      const preload = `--require=${watch}`;
      if (ctx.version.startsWith("3.")) {
        ctx.config.poolOptions ??= {};
        for (const kind of ["forks", "threads"] as const) {
          ctx.config.poolOptions[kind] ??= {};
          const pool = ctx.config.poolOptions[kind];
          pool.execArgv = [preload, ...(pool.execArgv ?? [])];
        }
      } else {
        for (const project of ctx.projects) {
          const config = project.config as { execArgv?: string[] };
          config.execArgv = [preload, ...(config.execArgv ?? [])];
        }
      }
    } catch {
      this.write({ t: "refuse", why: "Vitest worker connections cannot be watched" });
    }
  }

  onTestRunStart(specs: readonly TestSpecification[]) {
    this.specs = specs;
  }

  onTestCaseResult(test: TestCase) {
    try {
      if (test.result().state !== "failed" || this.failed.has(test)) return;
      this.failed.add(test);
      this.write({
        t: "failed",
        file: test.module.moduleId,
        project: test.project.name,
        name: test.fullName.slice(0, 200),
      });
    } catch {
      this.broken = true;
    }
  }

  onTestSuiteResult(suite: TestSuite) {
    this.suiteFailed(suite);
  }

  /** After a failed beforeAll the suite ends only when its afterAll has, and the run may be stopped before that. */
  onHookStart({ name, entity }: Parameters<NonNullable<Reporter["onHookStart"]>>[0]) {
    if (name === "afterAll") this.suiteFailed(entity);
  }

  /** Reports a suite, or a whole file, that failed by itself and not through a test or suite in it. */
  private suiteFailed(suite: TestSuite | TestModule) {
    try {
      if (suite.state() !== "failed" || this.failed.has(suite)) return;
      const through = suite.children
        .array()
        .some((child) => (child.type === "test" ? child.result().state : child.state()) === "failed");
      if (through && !suite.errors().length) return;
      this.failed.add(suite);
      const [module, name] = suite.type === "module" ? [suite, ""] : [suite.module, suite.fullName.slice(0, 200)];
      this.write({ t: "failed", file: module.moduleId, project: suite.project.name, name });
    } catch {
      this.broken = true;
    }
  }

  onTestModuleEnd(module: TestModule) {
    try {
      const file = module.moduleId;
      const project = module.project.name;
      this.ended.add(JSON.stringify([project, file]));
      const tests = [...module.children.allTests()];
      const pattern = this.ctx?.config.testNamePattern;
      // Vitest matches space-separated names including the file, not the displayed `suite > case`.
      const matched = tests.some((test) => {
        if (!pattern || test.result().state !== "skipped") return true;
        const names = [test.name];
        let parent = test.parent;
        while (parent.type === "suite") {
          names.unshift(parent.name);
          parent = parent.parent;
        }
        const path = relative(parent.project.config.root, parent.moduleId).split(sep).join("/");
        return Boolean([path, ...names].join(" ").match(pattern));
      });
      const failed = tests.filter((test) => test.result().state === "failed");
      for (const test of failed) this.onTestCaseResult(test);
      const suites = [...module.children.allSuites()];
      for (const suite of suites) this.suiteFailed(suite);
      if (suites.some((suite) => suite.options.shuffle))
        this.write({ t: "refuse", why: "a shuffled Vitest suite requires a run" });
      if (tests.some((test) => test.diagnostic()?.flaky))
        this.write({ t: "refuse", why: "a flaky test passed on retry" });
      if (!module.ok() && ![...failed, ...suites, module].some((task) => this.failed.has(task)))
        this.write({ t: "failed", file, project, name: "" });
      if (["queued", "pending"].includes(module.state()) || tests.some((test) => test.result().state === "pending"))
        this.broken = true;
      const { duration, collectDuration, setupDuration } = module.diagnostic();
      this.write({
        t: "module",
        file,
        project,
        ok: module.ok(),
        matched,
        ms: Math.round(duration + collectDuration + setupDuration),
        tests: tests.length,
        skipped: tests.filter((test) => test.result().state === "skipped").length,
      });
    } catch {
      this.broken = true;
    }
  }

  async onTestRunEnd(modules: readonly TestModule[], errors: readonly unknown[], reason: string) {
    try {
      // Vitest 3 can return a failed import without sending onTestModuleEnd.
      for (const module of modules) {
        if (!module.ok() && !this.ended.has(JSON.stringify([module.project.name, module.moduleId])))
          this.onTestModuleEnd(module);
      }
      const { ctx, specs } = this;
      if (!ctx || !specs || this.broken || reason === "interrupted") return;
      const refuse = (why: string) => this.write({ t: "refuse", why });
      // Vitest 4 closes inside startVitest, after this event. A failed teardown
      // can go only to the logger, with no change to the exit code.
      if (modules.length) {
        const error = ctx.logger.error.bind(ctx.logger);
        ctx.logger.error = (...args) => {
          refuse("Vitest reported an error during close");
          return error(...args);
        };
      }
      if (errors.length) refuse("Vitest reported unhandled errors");
      if (reason === "failed" && modules.length) refuse("Vitest reported a failure");
      if (specs.some((spec) => !watchedPool(spec.pool))) refuse("a Vitest pool cannot be watched");
      // Vitest 3 discovers a workspace beside the config. Its imports aren't in Vite's list.
      if (ctx.version.startsWith("3.") && !ctx.config.projects && !Array.isArray(ctx.config.workspace)) {
        const file = ctx.vite.config.configFile;
        const dir = file ? dirname(file) : ctx.config.root;
        const workspace =
          ctx.config.workspace || readdirSync(dir).find((name) => /^vitest\.(workspace|projects)\./.test(name));
        if (workspace) refuse(`Vitest workspace ${workspace} requires a run`);
      }
      const summary = ctx.snapshot.summary;
      if (summary.added || summary.updated || summary.filesRemoved || summary.didUpdate)
        refuse("Vitest wrote or updated snapshots");
      if (
        ctx.config.coverage.enabled ||
        ctx.config.outputFile ||
        ctx.config.changed ||
        ctx.config.related ||
        ctx.config.watch ||
        ctx.config.ui ||
        ctx.config.standalone
      )
        refuse("the Vitest configuration requires a run");
      for (const reporter of ctx.config.reporters) {
        if (reporter === this) continue;
        if (
          !Array.isArray(reporter) ||
          !["default", "dot", "verbose", "agent", fileURLToPath(import.meta.url)].includes(reporter[0])
        )
          refuse("the configured reporter requires a run");
      }
      const input = (path: string, directory = false) => this.write({ t: "input", path: resolve(path), directory });
      const local = createRequire(realpathSync(process.argv[1] ?? ""));
      const { BaseSequencer } = await import(pathToFileURL(local.resolve("vitest/node")).href);
      for (const project of new Set([ctx.getRootProject(), ...ctx.projects])) {
        const { config, vite } = project;
        if (config.browser?.enabled) refuse("Vitest browser mode requires a run");
        if (Object.keys(config.env ?? {}).some((name) => name.toUpperCase() === eventsVariable))
          refuse("Vitest overrides the worker events channel");
        if (!watchedPool(config.pool) || "poolRunner" in config) refuse(`Vitest pool ${config.pool} cannot be watched`);
        if (restricted(config as WorkerOptions))
          refuse("under --permission a Vitest worker cannot report its connections");
        if (config.sequence.shuffle || config.sequence.sequencer !== BaseSequencer)
          refuse("Vitest shuffle or a custom sequencer requires a run");
        if (vite.config.envDir) input(vite.config.envDir, true);
        if (config.runner) input(config.runner);
        if (typeof config.diff === "string") input(config.diff);
        for (const path of config.snapshotSerializers) input(path);
        for (const env of [config.environment, ...(config.environmentMatchGlobs ?? []).map(([, env]) => env)]) {
          if (isAbsolute(env) || env.startsWith(".")) input(resolve(config.root, env));
          else if (!["node", "jsdom", "happy-dom", "edge-runtime"].includes(env))
            refuse(`Vitest environment ${env} requires a run`);
        }
        if (config.snapshotOptions?.resolveSnapshotPath || config.snapshotEnvironment)
          refuse("custom snapshot paths require a run");
        if (vite.config.configFile) input(vite.config.configFile);
        for (const dependency of vite.config.configFileDependencies ?? []) input(dependency);
        for (const path of [...config.setupFiles, ...[config.globalSetup].flat().filter(Boolean)]) input(path);
        for (const { replacement } of vite.config.resolve.alias) {
          if (replacement.startsWith("/@fs/"))
            input(replacement.replace(/^\/@fs\/(?=[A-Za-z]:)/, "").replace(/^\/@fs/, ""), true);
          else if (isAbsolute(replacement)) input(replacement, true);
          else if (replacement.startsWith(".")) refuse("a relative alias cannot be resolved");
        }
      }
      // A shard can have fewer modules than the initial list, but no unexpected or unfinished module.
      const expected = new Set(specs.map((spec) => JSON.stringify([spec.project.name, spec.moduleId])));
      if (!ctx.config.shard && specs.length !== modules.length) return;
      for (const module of modules) {
        const key = JSON.stringify([module.project.name, module.moduleId]);
        if (!expected.delete(key) || !this.ended.has(key)) return;
      }
      this.write({ t: "end", emptySelection: !specs.length });
    } catch {
      /* Unreadable configuration or a changed API leaves a partial report. */
    }
  }
}

const watchedPool = (pool: string) => pool === "forks" || pool === "threads";

/** Where Vitest 3 and 4 take the Node options of a worker from. */
interface WorkerOptions {
  execArgv?: string[];
  poolOptions?: Record<string, { execArgv?: string[] } | undefined>;
  env?: Record<string, string | undefined>;
}

/** Under Node's permissions, which a Node config file can set too, a worker may be unable to write what its network watch saw. */
function restricted({ execArgv = [], poolOptions = {}, env = {} }: WorkerOptions): boolean {
  const pools = Object.values(poolOptions).flatMap((pool) => pool?.execArgv ?? []);
  const inherited = [env.NODE_OPTIONS, process.env.NODE_OPTIONS].flatMap((words) => words?.split(/[\s"']+/) ?? []);
  return [...execArgv, ...pools, ...inherited].some((word) =>
    /^--(experimental-(default-)?config-file|(experimental-)?permission)(=|$)/.test(word.replaceAll("_", "-")),
  );
}
