"use strict";
// Loaded into each test process beside the tests. When one connects or sends to another machine, it says so once in the
// events of the run and lets the call go on. It sees this process only, not a program the test starts.
const { appendFileSync } = require("node:fs");
const { Socket } = require("node:net");
const { Socket: Datagrams } = require("node:dgram");

const events = process.env.STILL_GREEN_EVENTS;
const here = /^(localhost|.+\.localhost|127(\.\d+){3}|::1|::ffff:127(\.\d+){3}|0\.0\.0\.0|::|)$/i;
let told = !events;

/** Node takes (options), (path), (port, host), or what it made of them before. */
function goesAway(args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (first !== null && typeof first === "object") return !first.path && !here.test(first.host ?? "");
  const isPath = typeof first === "string" && Number.isNaN(Number(first));
  return !isPath && typeof second === "string" && !here.test(second);
}

/** (port, address) or (message, offset, length, port, address), where all but the first may be missing. */
const sendsAway = ([, ...args]) => !here.test(args.findLast((word) => typeof word === "string") ?? "");

function watch(owner, name, away) {
  const original = owner[name];
  owner[name] = function (...args) {
    try {
      if (!told && away(args)) {
        told = true;
        const file = globalThis.__vitest_worker__?.filepath ?? process.argv[1] ?? "";
        appendFileSync(events, `${JSON.stringify({ t: "network", file })}\n`, { mode: 0o600 });
      }
    } catch {}
    return Reflect.apply(original, this, args);
  };
}

watch(Socket.prototype, "connect", goesAway);
watch(Datagrams.prototype, "connect", sendsAway);
watch(Datagrams.prototype, "send", sendsAway);
