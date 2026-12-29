/** `devd blocker`, the TL's sends about a blocked card, the TL rights and the verifier's own cards. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

type SessionInput = Parameters<Store["insertSession"]>[0];
const clock = new FakeClock(1_800_000_000_000);
const as = (id: string) => ({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: id });
const ids = {
  tlP: "00000000-0000-4000-8000-0000000000a1",
  tlQ: "00000000-0000-4000-8000-0000000000a2",
  em: "00000000-0000-4000-8000-0000000000a3",
  eng: "00000000-0000-4000-8000-0000000000a4",
  ver: "00000000-0000-4000-8000-0000000000a5",
  ops: "00000000-0000-4000-8000-0000000000a6",
};

function world() {
  const repoP = tempDir();
  const repoQ = tempDir();
  const home = homeWith({
    operator: { enabled: true },
    // An install with a tech lead: the blocker routes below name `tl:p`.
    machines: { hq: { slots: 2 } },
    connections: {
      one: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K1",
        states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
      },
    },
    projects: {
      p: { repo: repoP, connection: "one" },
      q: { repo: repoQ, connection: "one" },
    },
  });
  mkdirSync(join(home, ".devd", "locks"));
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const add = (
    id: string,
    role: SessionInput["role"],
    name: string,
    project: string | null,
    extra: { card_id?: string; verifier?: true } = {},
  ) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
      ...extra,
    });
  add(ids.tlP, "tl", "tl:p", "p");
  add(ids.tlQ, "tl", "tl:q", "q");
  add(ids.em, "em", "em", null);
  add(ids.ops, "operator", "ops", null);
  add(ids.eng, "engineer", "eng:A-1", "p", { card_id: "A-1" });
  add(ids.ver, "engineer", "eng:V-1", "p", { card_id: "V-1", verifier: true });
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
    { id: "canceled", name: "Canceled", type: "canceled" },
  ]);
  fake.put("A-1", "Doing", "one", "old");
  fake.put("A-9", "Backlog", "nine", "old");
  const { factory } = fakeFactory({ one: fake });
  const blocker = openBlocker(store, {
    card: "A-1",
    project: "p",
    cause: "spec-review.origin",
    detail: "d",
    remedy: { kind: "card-edit", text: "remove x" },
    check: { kind: "holder-answer" },
  }).blocker;
  const cli = (argv: string[], who: string | null, extra: Record<string, string> = {}) =>
    run(argv, {
      home,
      clock,
      env: { K1: "key", ...(who === null ? {} : as(who)), ...extra },
      tracker: factory,
    });
  return { home, store, fake, blocker, cli, dbPath };
}

describe("devd blocker", () => {
  test("only the TL of the project escalates; the EM answers; others are refused", async () => {
    const w = world();
    const id = String(w.blocker.id);
    expect((await w.cli(["blocker", "escalate", id, "--reason", "r"], ids.tlQ)).code).not.toBe(0);
    expect((await w.cli(["blocker", "escalate", id, "--reason", "r"], ids.eng)).code).not.toBe(0);
    expect((await w.cli(["blocker", "escalate", id, "--reason", "r"], ids.em)).code).not.toBe(0);
    const done = await w.cli(["blocker", "escalate", id, "--reason", "no fix known"], ids.tlP);
    expect(done.code).toBe(0);
    expect(w.fake.comments.filter((c) => c.id === "A-1")).toHaveLength(1);
    const again = await w.cli(["blocker", "escalate", id, "--reason", "again"], ids.tlP);
    expect(again.code).not.toBe(0);
    expect((await w.cli(["blocker", "answer", id, "--text", "x"], ids.tlP)).code).not.toBe(0);
    // With the operator split on, the session at em is the chief of staff: the operator answers.
    expect((await w.cli(["blocker", "answer", id, "--text", "try this"], ids.em)).code).not.toBe(0);
    expect((await w.cli(["blocker", "answer", id, "--text", "try this"], ids.ops)).code).toBe(0);
    const s = Store.open(w.dbPath, clock);
    if (!s.ok) throw new Error("store");
    expect(s.value.getBlocker(w.blocker.id)).toMatchObject({
      state: "open",
      substate: "answered",
      owner: "em",
      answer: "try this",
    });
    s.value.close();
  });

  test("missing names the capability and records one gap", async () => {
    const w = world();
    const done = await w.cli(
      ["blocker", "missing", String(w.blocker.id), "--capability", "log reader"],
      ids.tlP,
    );
    expect(done.code).toBe(0);
    const s = Store.open(w.dbPath, clock);
    if (!s.ok) throw new Error("store");
    expect(s.value.listGaps().map((g) => g.cause_kind)).toEqual(["missing-capability"]);
    s.value.close();
  });
});

describe("a TL's sends about a blocked card", () => {
  test("tell and ask to ops or the EM that name the card are refused with the blocker", async () => {
    const w = world();
    for (const verb of ["tell", "ask"]) {
      for (const to of ["ops", "em"]) {
        const r = await w.cli([verb, to, "A-1 is stuck, please check the default branch"], ids.tlP);
        expect(r.code).not.toBe(0);
        expect(r.err).toContain(`blocker ${w.blocker.id} on A-1`);
      }
    }
    const s = Store.open(w.dbPath, clock);
    if (!s.ok) throw new Error("store");
    expect(s.value.messagesOf(["ops", "em"]).filter((m) => m.from_addr === "tl:p")).toEqual([]);
    s.value.close();
  });

  test("a send that names no blocked card still goes", async () => {
    const w = world();
    const r = await w.cli(["tell", "em", "A-7 is fine"], ids.tlP);
    expect(r.err).not.toContain("blocker");
  });

  test("tell owner and ask owner are refused always, with the text", async () => {
    const w = world();
    for (const verb of ["tell", "ask"]) {
      const r = await w.cli([verb, "owner", "hello"], ids.tlP);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("escalate to the EM");
    }
    const s = Store.open(w.dbPath, clock);
    if (!s.ok) throw new Error("store");
    expect(s.value.messagesOf(["owner"]).filter((m) => m.from_addr === "tl:p")).toEqual([]);
    s.value.close();
  });
});

describe("TL rights over its own project", () => {
  const read = (home: string) =>
    JSON.parse(readFileSync(join(home, ".devd", "config.json"), "utf8"));

  test("a TL sets repos of its own project; another project and an Engineer are refused", async () => {
    const w = world();
    const map = JSON.stringify({ p: { path: read(w.home).projects.p.repo } });
    expect(
      (await w.cli(["config", "set", "projects.p.repos", map], ids.tlP, { DEVD_ROLE: "tl" })).code,
    ).toBe(0);
    expect(read(w.home).projects.p.repos).toBeDefined();
    const other = await w.cli(["config", "set", "projects.q.repos", map], ids.tlP, {
      DEVD_ROLE: "tl",
    });
    expect(other.code).not.toBe(0);
    const eng = await w.cli(["config", "set", "projects.p.repos", map], ids.eng, {
      DEVD_ROLE: "engineer",
    });
    expect(eng.code).not.toBe(0);
  });

  test("an Engineer is refused whatever DEVD_ROLE it sets", async () => {
    const w = world();
    const map = JSON.stringify({ p: { path: read(w.home).projects.p.repo } });
    const eng = await w.cli(["config", "set", "projects.p.repos", map], ids.eng, {
      DEVD_ROLE: "tl",
    });
    expect(eng.code).not.toBe(0);
    expect(read(w.home).projects.p.repos).toBeUndefined();
  });

  test("a TL repairs a config whose repos map is invalid now; an invalid result writes nothing", async () => {
    const w = world();
    const file = join(w.home, ".devd", "config.json");
    const config = read(w.home);
    config.projects.p.repos = { bad: { path: "relative/path" } };
    writeFileSync(file, JSON.stringify(config));
    const before = readFileSync(file, "utf8");
    const fixed = JSON.stringify({ p: { path: config.projects.p.repo } });
    const still = await w.cli(
      ["config", "set", "projects.p.repos", '{"x":{"path":"rel"}}'],
      ids.tlP,
      { DEVD_ROLE: "tl" },
    );
    expect(still.code).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(
      (await w.cli(["config", "set", "projects.p.repos", fixed], ids.tlP, { DEVD_ROLE: "tl" }))
        .code,
    ).toBe(0);
    expect(read(w.home).projects.p.repos.p.path).toBe(config.projects.p.repo);
  });

  test("a TL write of a repo setting stores a record and sends nothing to ops, the EM or the owner", async () => {
    const w = world();
    const map = JSON.stringify({ p: { path: read(w.home).projects.p.repo } });
    await w.cli(["config", "set", "projects.p.repos", map], ids.tlP, { DEVD_ROLE: "tl" });
    const s = Store.open(w.dbPath, clock);
    if (!s.ok) throw new Error("store");
    const all = s.value.messagesOf([ids.tlP, "tl:p", "em", "ops", "owner"]);
    const recorded = all.filter((m) => m.message_kind === "config-recorded");
    expect(recorded).toHaveLength(1);
    expect(all.filter((m) => m.message_kind === "config-changed")).toEqual([]);
    expect(
      recorded.every((m) => m.to_addr !== "owner" && m.to_addr !== "em" && m.to_addr !== "ops"),
    ).toBe(true);
    s.value.close();
  });
});

describe("a verifier's own cards", () => {
  test("edits and cancels a card it filed; any other card is refused", async () => {
    const w = world();
    w.store.appendEvent("card.created", {
      card: "A-9",
      actor: "eng:V-1",
      session: ids.ver,
      source: "x",
    });
    const body = join(w.home, "body.md");
    writeFileSync(body, "new text\n");
    const edit = (card: string) =>
      w.cli(["card", "edit", card, "--body-file", body, "--project", "p"], ids.ver);
    expect((await edit("A-9")).code).toBe(0);
    expect((await edit("A-1")).code).not.toBe(0);
    expect(
      (await w.cli(["card", "move", "A-1", "canceled", "--project", "p"], ids.ver)).code,
    ).not.toBe(0);
    expect((await w.cli(["card", "move", "A-9", "canceled", "--project", "p"], ids.ver)).code).toBe(
      0,
    );
  });

  test("a card that left Backlog is no more its to edit, and its only move is to cancel", async () => {
    const w = world();
    for (const card of ["A-1", "A-9"])
      w.store.appendEvent("card.created", {
        card,
        actor: "eng:V-1",
        session: ids.ver,
        source: "x",
      });
    const body = join(w.home, "body.md");
    writeFileSync(body, "new text\n");
    // A-1 stands in Doing: the card is active work now.
    expect(
      (await w.cli(["card", "edit", "A-1", "--body-file", body, "--project", "p"], ids.ver)).code,
    ).not.toBe(0);
    expect(
      (await w.cli(["card", "move", "A-1", "canceled", "--project", "p"], ids.ver)).code,
    ).not.toBe(0);
    // A-9 stands in Backlog: a move to any other state is refused.
    expect((await w.cli(["card", "move", "A-9", "todo", "--project", "p"], ids.ver)).code).not.toBe(
      0,
    );
    expect((await w.cli(["card", "move", "A-9", "canceled", "--project", "p"], ids.ver)).code).toBe(
      0,
    );
  });
});
