/** `devd owner` lists, counts and closes the open requests to the owner. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

const MIN = 60_000;
const START = 1_800_000_000_000;
const ENG = "00000000-0000-4000-8000-0000000000e1";

function rig() {
  const home = homeWith({});
  const clock = new FakeClock(START);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: ENG,
    name: "eng:e1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: START,
  });
  const stall = (name: string) =>
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "devd",
      to: "owner",
      text: `BLOCKED devd audit: stall (${name}): the pane has not changed for 10 minutes`,
    });
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const errs: string[] = [];
    const code = await main(
      argv,
      depsFor(
        { home, clock },
        (t) => out.push(t),
        (t) => errs.push(t),
      ),
    );
    return { code, out: out.join(""), err: errs.join("") };
  };
  return { store, clock, run, stall };
}

test("devd owner folds repeats, keeps age order and counts", async () => {
  const { store, clock, run, stall } = rig();
  const first = stall("eng:a");
  for (let i = 0; i < 4; i++) stall("eng:a");
  clock.advance(10 * MIN);
  const other = stall("eng:b");
  clock.advance(10 * MIN);
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "BLOCKED: pick one",
  });
  clock.advance(30 * MIN);
  const late = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "approve spend?",
  });
  const listed = await run("owner");
  const stallText = "BLOCKED devd audit: stall (eng:a): the pane has not changed for 10 minutes";
  expect(listed.out.split("\n")).toEqual([
    `${first},${first + 1},${first + 2},${first + 3},${first + 4}  card -  50m  x5  ${stallText}`,
    `${other}  card -  40m  BLOCKED devd audit: stall (eng:b): the pane has not changed for 10 minutes`,
    `${ask}  card -  30m  BLOCKED: pick one`,
    `${late}  card -  0m  approve spend?`,
    "",
  ]);
  expect((await run("owner", "--count")).out).toBe("8\n");
});

test("devd owner close closes one request and tells its sender", async () => {
  const { store, run } = rig();
  const a = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ENG,
    to: "owner",
    text: "which way?",
  });
  const b = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "other",
  });
  expect((await run("owner", "--count")).out).toBe("2\n");
  const res = await run("owner", "close", String(a), "--note", "take the left way");
  expect(res.code).toBe(0);
  expect((await run("owner", "--count")).out).toBe("1\n");
  expect(store.openOwnerMessages().map((m) => m.id)).toEqual([b]);
  const told = store.messagesOf([ENG]).filter((m) => m.from_addr === "owner");
  expect(told.map((m) => m.text)).toEqual(["take the left way"]);
  expect((await run("owner", "close", String(a))).code).not.toBe(0);
});

test("devd owner keeps identical non-alert requests on their own lines", async () => {
  const { store, run } = rig();
  const a = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "same",
    card_id: "A-1",
  });
  const b = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "same",
    card_id: "B-2",
  });
  expect((await run("owner")).out).toBe(`${a}  card A-1  0m  same\n${b}  card B-2  0m  same\n`);
});
