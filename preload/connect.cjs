"use strict";
// Loaded into each test process beside the tests. When one connects to another machine, it says so once in the events
// of the run and lets the connection go on. It sees this process only, not a program the test starts.
const { appendFileSync } = require("node:fs");
const { Socket } = require("node:net");

const events = process.env.STILL_GREEN_EVENTS;
const here = /^(localhost|.+\.localhost|127(\.\d+){3}|::1|::ffff:127(\.\d+){3}|0\.0\.0\.0|::|)$/i;
const connect = Socket.prototype.connect;
let told = !events;

/** Node takes (options), (path), (port, host), or what it made of them before. */
function goesAway(args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (first !== null && typeof first === "object") return !first.path && !here.test(first.host ?? "");
  const isPath = typeof first === "string" && Number.isNaN(Number(first));
  return !isPath && typeof second === "string" && !here.test(second);
}

Socket.prototype.connect = function (...args) {
  try {
    if (!told && goesAway(args)) {
      told = true;
      appendFileSync(events, `${JSON.stringify({ t: "network", file: process.argv[1] ?? "" })}\n`);
    }
  } catch {}
  return Reflect.apply(connect, this, args);
};
