import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SOURCE = readFileSync(join(import.meta.dir, "../../../src/core/store.ts"), "utf8");
const QUOTES = ["'", '"', "`"];

/** The index after the quoted text that starts at `from`. */
function skipQuoted(text: string, from: number): number {
  const quote = text.charAt(from);
  let i = from + 1;
  while (i < text.length && text.charAt(i) !== quote) i += text.charAt(i) === "\\" ? 2 : 1;
  return i + 1;
}

/** The index after the comment that starts at `from`, or `from` when there is none. */
function skipComment(text: string, from: number): number {
  const two = text.slice(from, from + 2);
  if (two === "//") {
    const end = text.indexOf("\n", from);
    return end === -1 ? text.length : end;
  }
  if (two === "/*") return text.indexOf("*/", from) + 2;
  return from;
}

/** `text` with each comment replaced by spaces and its line breaks kept, so offsets hold. */
function blankComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const quoted = QUOTES.includes(text.charAt(i)) ? skipQuoted(text, i) : i;
    const next = quoted === i ? skipComment(text, i) : quoted;
    if (next === i) {
      out += text.charAt(i);
      i++;
    } else {
      const piece = text.slice(i, next);
      out += quoted === i ? piece.replace(/[^\n]/g, " ") : piece;
      i = next;
    }
  }
  return out;
}

/** The index just after the parenthesis that closes the one at `open`. */
function closeParen(text: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const c = text.charAt(i);
    if (QUOTES.includes(c)) {
      i = skipQuoted(text, i);
      continue;
    }
    if (c === "(") depth++;
    if (c === ")") depth--;
    i++;
    if (depth === 0) return i;
  }
  throw new Error("unbalanced parenthesis");
}

const CLEAN = blankComments(SOURCE);
const lineOf = (index: number): number => SOURCE.slice(0, index).split("\n").length;

type Method = { name: string; body: string };

const METHOD_HEAD = /^ {2}(?:(?:private|static|readonly|get|set|async) )*(#?\w+)\s*[<(]/;

/** The methods of `Store`: a method starts at two spaces of indent and ends at `  }`. */
function methods(): Method[] {
  const lines = CLEAN.split("\n");
  const found: Method[] = [];
  let from = lines.findIndex((l) => l.startsWith("export class Store {")) + 1;
  let name: string | null = null;
  for (let i = from; i < lines.length && lines[i] !== "}"; i++) {
    const line = lines[i] ?? "";
    const head = METHOD_HEAD.exec(line)?.[1];
    if (name === null && head !== undefined && !line.trimEnd().endsWith(";")) {
      name = head;
      from = i;
    }
    if (name !== null && line === "  }") {
      found.push({ name, body: lines.slice(from, i + 1).join("\n") });
      name = null;
    }
  }
  return found;
}

const WRITE_TOKEN = /\.run\(|\b(?:INSERT|UPDATE|DELETE)\b|\batomically(?:Now)?\(/;

function callsOf(body: string): string[] {
  return [...body.matchAll(/this\.(#?\w+)\(/g)].map((m) => m[1] ?? "");
}

/** The names of the store methods that write: a write token, or a call of one that does. */
function writers(all: Method[]): Set<string> {
  const writes = new Set<string>(all.filter((m) => WRITE_TOKEN.test(m.body)).map((m) => m.name));
  let changed = true;
  while (changed) {
    const before = writes.size;
    for (const m of all) if (callsOf(m.body).some((c) => writes.has(c))) writes.add(m.name);
    changed = writes.size > before;
  }
  return writes;
}

/** `body` without the callbacks that run under a lock: the arguments of `atomically*` and `.transaction`. */
function unlocked(body: string): string {
  let text = body;
  for (const m of [...text.matchAll(/\batomically(?:Now)?\(|\.transaction\(/g)].reverse()) {
    const open = m.index + m[0].length - 1;
    const end = closeParen(text, open);
    text = text.slice(0, open) + " ".repeat(end - open) + text.slice(end);
  }
  return text;
}

/** Grows `seed` with each method that `add` accepts, until nothing more joins. */
function grow(all: Method[], seed: Set<string>, add: (m: Method, set: Set<string>) => boolean) {
  let changed = true;
  while (changed) {
    const before = seed.size;
    for (const m of all) if (!seed.has(m.name) && add(m, seed)) seed.add(m.name);
    changed = seed.size > before;
  }
  return seed;
}

/**
 * The writers that a caller outside the store can start without a lock: the public ones, and the
 * private ones that an exposed method calls outside its own lock.
 */
function exposedWriters(all: Method[], writes: Set<string>): Set<string> {
  const exposed = new Set(
    all.filter((m) => writes.has(m.name) && !m.name.startsWith("#")).map((m) => m.name),
  );
  for (const m of all) {
    if (!exposed.has(m.name)) continue;
    for (const c of callsOf(unlocked(m.body))) if (writes.has(c)) exposed.add(c);
  }
  return exposed;
}

/** The methods that reach `target` through calls outside a lock. */
function reachers(all: Method[], target: string): Set<string> {
  return grow(all, new Set([target]), (m, set) =>
    callsOf(unlocked(m.body)).some((c) => set.has(c)),
  );
}

type Call = { line: number; marked: boolean; locked: boolean; body: string; named: boolean };

function transactionAt(index: number, length: number): Call {
  const open = index + length - 1;
  const end = closeParen(CLEAN, open);
  const first = SOURCE.slice(0, index).lastIndexOf("\n") + 1;
  const assigned = /\bconst (\w+) =\s*$/.exec(CLEAN.slice(Math.max(0, index - 40), index));
  const direct = /^\s*\.immediate\s*\(/.test(CLEAN.slice(end));
  const viaName =
    assigned !== null &&
    new RegExp(`\\b${assigned[1]}\\.immediate\\(`).test(CLEAN.slice(end, end + 200));
  const body = CLEAN.slice(open, end);
  return {
    line: lineOf(index),
    marked: SOURCE.slice(first, SOURCE.indexOf("\n", end)).includes("read-only"),
    locked: direct || viaName,
    body,
    named: /^\(\s*\w+\s*\)$/.test(body),
  };
}

function transactions(): Call[] {
  return [...CLEAN.matchAll(/this\.#db\s*\.transaction\(/g)].map((m) =>
    transactionAt(m.index, m[0].length),
  );
}

/** The failure of a deferred call with a function literal, or null. */
function literalFailure(call: Call, writes: Set<string>): string | null {
  const writing = WRITE_TOKEN.test(call.body) || callsOf(call.body).some((c) => writes.has(c));
  if (writing && call.marked) return "marked read-only but the body writes";
  if (writing) return "a deferred transaction writes; add .immediate()";
  return call.marked ? null : "a deferred read needs the read-only marker";
}

/** The failure of a deferred wrapper that takes its function by name, or null. */
function wrapperFailure(call: Call, all: Method[], writes: Set<string>): string | null {
  if (!call.marked) return "a deferred wrapper needs .immediate() or read-only";
  const owner = all.find((m) => m.body.includes(call.body) && m.body.includes("transaction("));
  if (owner === undefined) return null;
  const exposed = exposedWriters(all, writes);
  const reached = [...reachers(all, owner.name)].filter((n) => n !== owner.name && exposed.has(n));
  return reached.length > 0
    ? `read-only wrapper is reached by writers ${reached.join(", ")}`
    : null;
}

test("every store transaction that writes takes the write lock first", () => {
  const all = methods();
  const writes = writers(all);
  expect(writes.has("appendEvent")).toBe(true);
  expect(writes.has("setSessionLive")).toBe(true);
  expect(writes.has("getSession")).toBe(false);
  const failures: string[] = [];
  for (const call of transactions()) {
    if (call.locked) continue;
    const why = call.named ? wrapperFailure(call, all, writes) : literalFailure(call, writes);
    if (why !== null) failures.push(`line ${call.line}: ${why}`);
  }
  expect(failures).toEqual([]);
});

const SessionRow = z.strictObject({ e: z.string().nullable(), substate: z.string() });
const PeerError = z.looseObject({ code: z.string() });

function openPair(): { store: Store; peer: Database; hook: { run: () => void } } {
  const path = join(tempDir(), "devd.db");
  const hook = { run: () => {} };
  const opened = Store.open(path, new FakeClock(5_000), {
    busyTimeoutMs: 100,
    afterSessionRead: () => {
      const run = hook.run;
      hook.run = () => {};
      run();
    },
  });
  if (!opened.ok) throw new Error(opened.error.kind);
  const peer = new Database(path);
  peer.run("PRAGMA busy_timeout = 100");
  return { store: opened.value, peer, hook };
}

const PEER_WRITE = "UPDATE sessions SET unreachable_error = 'peer' WHERE session_id = 's1'";

// Base result (deferred transaction): the peer write commits between the read and the write,
// and setSessionLive throws SQLITE_BUSY_SNAPSHOT. Fixed: the peer is refused with SQLITE_BUSY.
test("a peer write between the read and the write of setSessionLive is refused, not committed (base: SQLITE_BUSY_SNAPSHOT)", () => {
  const { store, peer, hook } = openPair();
  store.insertSession({
    session_id: "s1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "s1",
    cwd: "/w",
    status: "running",
    started_at: 1_000,
  });
  const refused: unknown[] = [];
  hook.run = () => {
    try {
      peer.run(PEER_WRITE);
    } catch (e) {
      refused.push(e);
    }
  };
  expect(() => store.setSessionLive("s1", "waiting-in-hook")).not.toThrow();
  expect(refused).toHaveLength(1);
  expect(PeerError.parse(refused[0]).code).toBe("SQLITE_BUSY");
  peer.run(PEER_WRITE);
  const row = SessionRow.parse(
    peer
      .query("SELECT unreachable_error AS e, substate FROM sessions WHERE session_id = 's1'")
      .get(),
  );
  expect(row).toEqual({ e: "peer", substate: "waiting" });
});
