/** The owner banner and `devd owner` count and list only live requests of the last 7 days. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { promptHook } from "../../../src/cli/hook-messages.ts";
import { main } from "../../../src/cli/router.ts";
import { ownerWaitOf } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;
const OWNER_RECENT_MS = 7 * DAY;

function rig() {
  const home = homeWith({});
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const add = (type: "ask" | "message", text: string, ageMs: number, from = "em") => {
    clock.advance(-ageMs);
    const id = store.addMessage({ kind: "session-tell", type, from, to: "owner", text });
    clock.advance(ageMs);
    return id;
  };
  const deps = (out: string[]) =>
    depsFor(
      { home, clock },
      (t) => out.push(t),
      () => {},
    );
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const code = await main(argv, deps(out));
    return { code, out: out.join("") };
  };
  const banner = async () => {
    const out: string[] = [];
    await promptHook({ ...deps(out), readStdin: async () => "" });
    return out.join("");
  };
  const fixture = () => ({
    oldFollow: add("message", "old follow-up", 20 * DAY),
    summary: add("message", "SUMMARY: done", HOUR),
    blocked: add("message", "BLOCKED: need key", 2 * HOUR),
  });
  return { store, clock, add, run, banner, fixture };
}

test("openOwnerMessages with a cut-off returns only live requests", () => {
  const { store, add } = rig();
  add("ask", "ask 10d", 10 * DAY);
  const edge = add("message", "BLOCKED edge", OWNER_RECENT_MS);
  add("message", "BLOCKED before", OWNER_RECENT_MS + 1);
  const hour = add("message", "BLOCKED 1h", HOUR);
  const ask2 = add("ask", "ask 2d", 2 * DAY);
  add("message", "old follow-up", 20 * DAY);
  add("message", "follow-up", HOUR);
  add("message", "SUMMARY: x", HOUR);
  add("message", "RELEASE: x", HOUR);
  const acked = add("ask", "acked", HOUR);
  const closed = add("ask", "closed", HOUR);
  store.closeOwnerMessage(closed);
  store.ackMessages([acked], ["owner"]);
  const ids = store.openOwnerMessages(NOW - OWNER_RECENT_MS).map((m) => m.id);
  expect(ids).toEqual([edge, ask2, hour]);
});

test("the banner and --count count only live requests", async () => {
  const { run, banner, fixture } = rig();
  fixture();
  expect((await run("owner", "--count")).out).toBe("1\n");
  expect(await banner()).toBe("1 open requests; run devd owner\n");
});

test("devd owner folds repeats and ends with the hidden count", async () => {
  const { run, add, fixture } = rig();
  const f = fixture();
  const rep = [1, 2, 3].map(() => add("message", "BLOCKED: same", HOUR, "eng:x"));
  const ask = add("ask", "approve?", HOUR);
  const base = await run("owner");
  expect(base.out.split("\n")).toEqual([
    `${f.blocked}  card -  2h  BLOCKED: need key`,
    `${rep.join(",")}  card -  1h  x3  BLOCKED: same`,
    `${ask}  card -  1h  approve?`,
    "",
  ]);
  add("ask", "old ask", 10 * DAY);
  const more = (await run("owner")).out.trimEnd().split("\n");
  expect(more[more.length - 1]).toBe("1 older open requests hidden; run devd owner --all");
});

test("devd owner --all lists every open message oldest first", async () => {
  const { run, add, fixture } = rig();
  const f = fixture();
  const old = add("ask", "old ask", 10 * DAY);
  const all = await run("owner", "--all");
  const lines = all.out.trimEnd().split("\n");
  expect(lines.map((l) => l.split("  ")[0])).toEqual(
    [f.oldFollow, old, f.blocked, f.summary].map(String),
  );
  expect(all.out).not.toContain("hidden");
});

test("an old ask can be closed", async () => {
  const { store, run, add } = rig();
  const id = add("ask", "old ask", 10 * DAY);
  expect((await run("owner", "close", String(id))).code).toBe(0);
  expect(store.openOwnerMessages()).toEqual([]);
});

test("a card held by an ask 10 days old is still held", () => {
  const { store, clock } = rig();
  store.insertSession({
    session_id: "00000000-0000-4000-8000-0000000000e1",
    name: "eng:e1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: NOW,
  });
  clock.advance(-10 * DAY);
  store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "old ask",
    card_id: "A-1",
  });
  clock.advance(10 * DAY);
  const row = store.getSession("00000000-0000-4000-8000-0000000000e1");
  if (row === null) throw new Error("session");
  expect(ownerWaitOf(store, row, NOW)).toContain("waiting on owner: old ask");
});

test("the live window is 7 days", async () => {
  const mod = await import("../../../src/core/store.ts");
  expect(Reflect.get(mod, "OWNER_RECENT_MS")).toBe(7 * DAY);
});
