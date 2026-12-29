import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

// NODE_OPTIONS also reaches npx and pnpm themselves. Only replace the local Vitest main,
// never a different binary chosen by the package runner or a process started by a test.
const entry = process.argv[1];
try {
  const target = process.env.STILL_GREEN_VITEST;
  if (entry && target && realpathSync(entry) === target) {
    const options = process.env.NODE_OPTIONS?.replace(`--import=${import.meta.url}`, "").trim();
    if (options) process.env.NODE_OPTIONS = options;
    else delete process.env.NODE_OPTIONS;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        const resolved = next(specifier, context);
        if (context.parentURL || resolved.url !== pathToFileURL(target).href) return resolved;
        hooks.deregister();
        const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
        return { shortCircuit: true, url: new URL(`./vitest.${ext}`, import.meta.url).href };
      },
    });
  }
} catch {
  // A missing or unreadable entry runs as-is, without a report.
}
