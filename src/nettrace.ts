/** An event of a trace. */
export interface Traced {
  provider: string;
  name: string;
  payload: Buffer;
}

/** The tags between the objects of a trace. */
const [nothing, begin, end] = [1, 5, 6];

/**
 * The events in a trace file the .NET runtime wrote (EventPipe, format `Nettrace` version 4).
 * Throws when events are missing: the file is no such trace or stops before its end, or the runtime had no room for them.
 */
export function readTrace(bytes: Buffer): Traced[] {
  const events: Traced[] = [];
  const kinds = new Map<number, { provider: string; name: string }>();
  // A thread numbers its events from 1 on, also those the runtime drops. The system may give its id to a later thread.
  const last = new Map<number, number[]>();
  const lost = () => new Error("the trace lost events");
  const intro = 8 + 4 + 20;
  if (bytes.toString("latin1", 0, 8) !== "Nettrace" || bytes.toString("latin1", 12, intro) !== "!FastSerialization.1")
    throw new Error("no trace of the .NET runtime");
  let at = intro;
  const unread = (why: string) => new Error(`${why} at byte ${at} of ${bytes.length}`);
  const expect = (tag: number) => {
    if (bytes[at] !== tag) throw unread("the trace cannot be read");
    at++;
  };
  while (bytes[at] !== nothing) {
    // An object: its type (a nested object without a type of its own), its content, and an end tag.
    for (const tag of [begin, begin, nothing]) expect(tag);
    const length = bytes.readInt32LE(at + 8);
    const type = bytes.toString("latin1", at + 12, at + 12 + length);
    at += 12 + length;
    expect(end);
    if (type === "Trace") {
      // Its version stands before its name: the time, the clock, the pointer size and the like.
      at += 48;
    } else {
      const size = bytes.readInt32LE(at);
      at += 4;
      at += (4 - (at % 4)) % 4;
      if (size < 0 || at + size >= bytes.length) throw unread("the trace is cut short");
      const block = bytes.subarray(at, at + size);
      if (type === "MetadataBlock")
        for (const { payload } of blobs(block)) {
          const [provider, after] = text(payload, 4);
          // Between the two stands the event's number.
          const [name] = text(payload, after + 4);
          kinds.set(payload.readInt32LE(0), { provider, name });
        }
      else if (type === "EventBlock")
        for (const { kind, payload, thread, order } of blobs(block)) {
          const seen = last.get(thread) ?? [];
          if (order !== 1 && order !== (seen.at(-1) ?? 0) + 1) throw lost();
          last.set(thread, order === 1 ? [...seen, order] : [...seen.slice(0, -1), order]);
          const known = kinds.get(kind);
          if (known === undefined) throw new Error("the trace holds an event without a name");
          events.push({ ...known, payload });
        }
      else if (type === "SPBlock") {
        // The number of the last event of each thread so far, behind the time and how many threads there are.
        for (let i = 12; i < size; i += 12) {
          const order = block.readUInt32LE(i + 8);
          if (order !== 0 && !last.get(Number(block.readBigUInt64LE(i)))?.includes(order)) throw lost();
        }
      } else if (type !== "StackBlock") throw unread("the trace cannot be read");
      at += size;
    }
    expect(end);
  }
  return events;
}

/** UTF-16 up to its zero, and where the next field begins. */
export function text(bytes: Buffer, from: number): [text: string, after: number] {
  let to = from;
  while (bytes.readUInt16LE(to) !== 0) to += 2;
  return [bytes.toString("utf16le", from, to), to + 2];
}

/** The events of a block. In a compressed one each header names only what differs from the header before it. */
function* blobs(block: Buffer): Generator<{ kind: number; payload: Buffer; thread: number; order: number }> {
  let at = block.readInt16LE(0);
  if ((block.readInt16LE(2) & 1) === 0) throw new Error("the trace is not compressed, so it is of another version");
  const number = () => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = block.readUInt8(at++);
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return Number(value);
    }
  };
  let [kind, size, thread, order] = [0, 0, 0, 0];
  while (at < block.length) {
    const flags = block.readUInt8(at++);
    if (flags & 1) kind = number();
    order++;
    if (flags & 2) {
      order = (order + number()) >>> 0;
      thread = number();
      number(); // the processor
    }
    if (flags & 4) number(); // the thread
    if (flags & 8) number(); // the stack
    number(); // the time since the event before
    if (flags & 16) at += 16;
    if (flags & 32) at += 16;
    if (flags & 128) size = number();
    if (at + size > block.length) throw new Error("the trace is cut short");
    // The highest bit marks a kind whose time is not in order.
    yield { kind: kind & 0x7fffffff, payload: block.subarray(at, at + size), thread, order };
    at += size;
  }
}
