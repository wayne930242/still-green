import { readFileSync, writeSync } from "node:fs";

export function say(text: string): void {
  try {
    writeSync(2, `still-green: ${text}\n`);
  } catch {}
}

export function version(): string {
  return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
}
