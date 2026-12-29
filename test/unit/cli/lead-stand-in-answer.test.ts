/** With no tech lead, the chief of staff answers the blocker that em holds, and is woken for it. */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { cosRig } from "../../helpers/cos-rig.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";

const clock = new FakeClock(1_800_000_000_000);
const cos = "00000000-0000-4000-8000-0000000000b1";
const project = { repo: "/r/p", connection: "c" };
const connections = {
  c: {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "K",
    states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
  },
};
const machines = { hq: { slots: 2 } };

function world(extra: object) {
  const home = homeWith({
    operator: { enabled: true },
    connections,
    projects: { p: project },
    ...extra,
  });
  mkdirSync(join(home, ".devd", "locks"));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.operatorOn = true;
  store.insertSession({
    session_id: cos,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  let n = 0;
  const open = (holder: string, kind: "card" | "need" | "ask") =>
    store.openBlocker({
      card: `A-${++n}`,
      project: "p",
      cause: `c.${n}`,
      detail: "d",
      remedy_kind: "none",
      remedy: "",
      recheck: JSON.stringify({ kind: "holder-answer" }),
      kind,
      holder,
    }).blocker;
  const answer = (id: number) =>
    run(["blocker", "answer", String(id), "--text", "yes"], {
      home,
      clock,
      env: { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: cos },
    });
  return { store, open, answer };
}

describe("devd blocker answer by the chief of staff", () => {
  test("on a one-machine config it answers a card and a need blocker that em holds", async () => {
    const w = world({});
    const card = w.open("em", "card");
    const need = w.open("em", "need");
    expect((await w.answer(card.id)).code).toBe(0);
    expect((await w.answer(need.id)).code).toBe(0);
    expect(w.store.getBlocker(card.id)).toMatchObject({ substate: "answered", answer: "yes" });
    expect(w.store.getBlocker(need.id)).toMatchObject({ substate: "answered", answer: "yes" });
  });

  test("it is refused for a blocker that owner holds and an ask blocker that em holds", async () => {
    const w = world({});
    const owner = w.open("owner", "need");
    const ask = w.open("em", "ask");
    expect((await w.answer(owner.id)).code).not.toBe(0);
    expect((await w.answer(ask.id)).code).not.toBe(0);
    expect(w.store.getBlocker(owner.id)?.substate).toBe("open");
    expect(w.store.getBlocker(ask.id)?.substate).toBe("open");
  });

  test("on a config with machines it is refused", async () => {
    const w = world({ machines });
    const card = w.open("em", "card");
    const out = await w.answer(card.id);
    expect(out.code).not.toBe(0);
    expect(w.store.getBlocker(card.id)?.substate).toBe("open");
  });
});

describe("the wake for a blocker-em message", () => {
  const send = (r: ReturnType<typeof cosRig>, holder: string) => {
    const b = r.store.openBlocker({
      card: "A-1",
      project: "p",
      cause: "c",
      detail: "d",
      remedy_kind: "none",
      remedy: "",
      recheck: JSON.stringify({ kind: "holder-answer" }),
      kind: "card",
      holder,
    }).blocker;
    r.store.addDevdMessage({
      kind: "blocker-em",
      type: "message",
      from: "devd",
      to: "em",
      card_id: "A-1",
      text: `blocker ${b.id} on A-1 (project p): c`,
    });
  };
  const wakes = (r: ReturnType<typeof cosRig>) =>
    r.typed.filter((t) => t.text === "audit loop").length;

  test("on a one-machine config an unread message wakes it once", async () => {
    const r = cosRig({ projects: { p: project }, connections });
    r.addEm("running");
    await r.pass();
    const before = wakes(r);
    send(r, "em");
    await r.pass();
    await r.pass();
    expect(wakes(r) - before).toBe(1);
  });

  test("on a config with machines it does not wake", async () => {
    const r = cosRig({ projects: { p: project }, connections, machines });
    r.addEm("running");
    await r.pass();
    const before = wakes(r);
    send(r, "tl:p");
    await r.pass();
    expect(wakes(r) - before).toBe(0);
  });
});
