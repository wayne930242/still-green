import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Reporter, TestModule, TestSpecification, Vitest } from "vitest3/node";
import { eventWriter } from "../events.ts";

/** Vitest loads CLI reporters by their default export. Keep failures even if the run is stopped before its end. */
export default class VitestReporter implements Reporter {
  private write = eventWriter();
  private ctx?: Vitest;
  private specs?: readonly TestSpecification[];
  private broken = false;
  private ended = new Set<string>();

  onInit(ctx: Vitest) {
    this.ctx = ctx;
    this.write({ t: "run", runtime: `node ${process.versions.node}` });
  }

  onTestRunStart(specs: readonly TestSpecification[]) {
    this.specs = specs;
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
      for (const test of failed) this.write({ t: "failed", file, project, name: test.fullName.slice(0, 200) });
      if (!module.ok() && !failed.length) this.write({ t: "failed", file, project, name: "" });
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

  onTestRunEnd(modules: readonly TestModule[], errors: readonly unknown[], reason: string) {
    try {
      const { ctx, specs } = this;
      if (!ctx || !specs || this.broken || reason === "interrupted") return;
      const refuse = (why: string) => this.write({ t: "refuse", why });
      if (errors.length) refuse("Vitest reported unhandled errors");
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
      for (const project of new Set([ctx.getRootProject(), ...ctx.projects])) {
        const { config, vite } = project;
        if (config.browser?.enabled) refuse("Vitest browser mode requires a run");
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
      this.write({ t: "end" });
    } catch {
      /* Unreadable configuration or a changed API leaves a partial report. */
    }
  }
}
