import { expect, test } from "bun:test";
import { hostname } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { WaitStop } from "../../../src/tick/open-wait.ts";
import { readLocal } from "../../../src/tick/wait-condition.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T0 = 1_800_000_000_000;

function store(): Store {
  const opened = Store.open(join(tempDir("wait-gone-"), "d.db"), new FakeClock(T0));
  if (!opened.ok) throw new Error("store");
  return opened.value;
}

const stop = (): WaitStop => ({
  id: 1,
  at: T0,
  session: "s",
  card: "A-1",
  project: "p",
  until: null,
  reason: "ship",
  started: T0,
  rule: "waiting",
  condition: { kind: "command", ref: "ship" },
  hand: false,
  exited: false,
});

const started = (s: Store, pid: number, host = hostname()) =>
  s.appendEvent("command.started", { session: "s", card: "A-1", command: "ship", pid, host });

/** A pid above the kernel limit: no process has it. */
function deadPid(): number {
  return 2_147_483_000;
}

test("a start whose process is gone reads satisfied with source command-gone", () => {
  const s = store();
  started(s, deadPid());
  const r = readLocal(s, T0 + 1000, stop());
  expect(r).toMatchObject({ state: "satisfied", source: "command-gone" });
});

test("a live process reads unsatisfied", () => {
  const s = store();
  started(s, process.pid);
  expect(readLocal(s, T0 + 1000, stop())).toEqual({ state: "unsatisfied" });
});

test("a start on another host reads unreadable", () => {
  const s = store();
  started(s, deadPid(), "another-host");
  expect(readLocal(s, T0 + 1000, stop())).toMatchObject({ state: "unreadable" });
});

test("an end event after the start reads satisfied by the event", () => {
  const s = store();
  started(s, deadPid());
  s.appendEvent("command.ok", { session: "s", card: "A-1", command: "ship", key: "A-1|ship" });
  expect(readLocal(s, T0 + 1000, stop())).toMatchObject({ state: "satisfied", source: "command" });
});

test("no start reads unreadable", () => {
  expect(readLocal(store(), T0 + 1000, stop())).toMatchObject({ state: "unreadable" });
});
