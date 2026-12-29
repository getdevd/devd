/**
 * The chief of staff that is the only standing session (`chief_of_staff.alone`) does the acts of
 * the manager role. While another standing session exists, the same session is refused them.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(Date.parse("2026-12-27T09:00:00Z"));
const SECRET = "test-secret";
/** Stands for the id of the blocker that the owner holds; `exec` swaps it in. */
const HELD = "HELD";

type World = { readonly home: string; readonly fake: FakeTracker };

/** A home with the operator on, a worker machine and the chief_of_staff.alone key `alone`. */
function world(alone: boolean): World {
  const home = homeWith({
    machines: { hq: { slots: 2 } },
    operator: { enabled: true },
    chief_of_staff: { alone },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "AGX",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { devd: { repo: tempDir(), connection: "c" } },
  });
  const dir = join(home, ".devd");
  mkdirSync(join(dir, "locks"));
  writeFileSync(join(dir, "decisions.md"), "MARK-UNTAGGED an old line with no tag\n");
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const roles: NewSession["role"][] = ["em", "engineer"];
  for (const role of roles)
    store.insertSession({
      session_id: `s-${role}`,
      name: role,
      role,
      card_id: null,
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: `h-${role}`,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(SECRET),
    });
  addOwnerNeed(store, {
    card: "MOX-1",
    what: "a key",
    env: null,
    machine: "hq",
    project: null,
    by: "s-engineer",
  });
  for (const resource of ["key-a", "key-b"])
    store.saveGap({
      project: "devd",
      cause_kind: "credential",
      resource,
      state: "reported",
      cards: ["A-1"],
      count_at_report: 1,
      waiting_at: null,
      landed_at: null,
    });
  const blocker = openBlocker(store, {
    card: "A-2",
    project: "devd",
    cause: "spec-review.other",
    detail: "d",
    remedy: { kind: "card-edit", text: "remove x" },
    check: { kind: "holder-answer" },
  }).blocker;
  clock.advance(1000);
  for (const n of [1, 2, 3])
    store.recordOwnerPrompt(
      {
        uid: `u${n}`,
        session_id: "s-em",
        role: "em",
        project: "devd",
        card_id: null,
        text: "yes",
      },
      () => ({ capture: true, retention_days: 30 }),
    );
  store.close();
  const db = new Database(join(dir, "devd.db"));
  db.query("UPDATE blockers SET owner = 'owner' WHERE id = ?").run(blocker.id);
  db.run(
    `INSERT INTO messages (type, from_addr, to_addr, text, created_at, acked_at, message_class)
     VALUES ('message', 'ops', 'em', 'push proof?', ?, ?, 'owner-decision')`,
    [clock.now(), clock.now()],
  );
  db.close();
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-9", "Done", "c", "done card");
  return { home, fake };
}

const as = (role: string) => ({
  DEVD_ROLE: role,
  DEVD_SESSION_SECRET: SECRET,
  DEVD_SESSION_ID: `s-${role}`,
});

function heldId(w: World): string {
  const db = new Database(join(w.home, ".devd", "devd.db"), { readonly: true });
  const row = db.query<{ id: number }, []>("SELECT id FROM blockers WHERE card = 'A-2'").get();
  db.close();
  return String(row?.id ?? 0);
}

const exec = (w: World, role: string, argv: string[]) =>
  run(
    argv.map((a) => (a === HELD ? heldId(w) : a)),
    {
      home: w.home,
      clock,
      env: { K: "k", ...as(role) },
      tracker: fakeFactory({ c: w.fake }).factory,
    },
  );

/** Each act of D2 with the text that refuses its role. */
const ACTS: readonly (readonly [string, string[], string])[] = [
  [
    "decision add",
    ["decision", "add", "x"],
    "only the owner or an EM session may change decisions.md",
  ],
  ["decision tag", ["decision", "tag"], "only the owner or an EM session may change decisions.md"],
  [
    "decision remove",
    ["decision", "remove", "d-00000000"],
    "only the owner or an EM session may change decisions.md",
  ],
  [
    "config set",
    ["config", "set", "rank.keys", "bug,age"],
    "rank.keys may be set by an EM session only",
  ],
  [
    "owns",
    ["config", "set", "--project", "devd", "owns", '{"teams":["AGX"]}'],
    "only the EM may change it",
  ],
  [
    "owner-need close",
    ["owner-need", "close", "1", "--reason", "x"],
    "only the EM can close a need",
  ],
  ["owner close", ["owner", "close", "1"], "only the owner or the em may close a request"],
  [
    "symptom replace",
    [
      "symptom",
      "replace",
      "--card",
      "A-9",
      "--query",
      "select count(*) + 1 from events",
      "--reason",
      "x",
    ],
    "only the owner, an EM, a TL or a verifier may do this",
  ],
  [
    "blocker hand",
    ["blocker", "hand", HELD, "--reason", "x"],
    "only the EM or the owner hands a blocker",
  ],
  [
    "release run",
    ["release", "run", "--project", "devd", "--commit", "abcdef1"],
    "only an EM session may start a release",
  ],
  [
    "gap approve",
    ["gap", "approve", "1", "--owner-prompt", "1"],
    "only the EM or the owner may do this",
  ],
  [
    "gap decline",
    ["gap", "decline", "2", "--reason", "no", "--owner-prompt", "2"],
    "only the EM or the owner may do this",
  ],
  ["gap fix", ["gap", "fix", "1", "F-1"], "only the EM or the owner may do this"],
];

describe("the em session at the chief of staff", () => {
  test("with chief_of_staff.alone true does each act and is refused none", async () => {
    const w = world(true);
    for (const [name, argv, refusal] of ACTS) {
      const r = await exec(w, "em", argv);
      expect({ name, refused: r.err.includes(refusal) }).toEqual({ name, refused: false });
      expect({ name, prompt: r.err.includes("no owner prompt") }).toEqual({ name, prompt: false });
    }
  });

  test("with chief_of_staff.alone true the acts that write do write", async () => {
    const w = world(true);
    const dir = join(w.home, ".devd");
    const add = await exec(w, "em", ["decision", "add", "keep it short"]);
    expect({ code: add.code, err: add.err }).toEqual({ code: 0, err: "" });
    expect(readFileSync(join(dir, "decisions.md"), "utf8")).toContain("keep it short");
    const tag = await exec(w, "em", ["decision", "tag"]);
    expect({ code: tag.code, err: tag.err }).toEqual({ code: 0, err: "" });
    expect(readFileSync(join(dir, "decisions.md"), "utf8")).toMatch(/MARK-UNTAGGED.*\(decision d-/);
    const key = await exec(w, "em", ["config", "set", "rank.keys", "bug,age"]);
    expect({ code: key.code, err: key.err }).toEqual({ code: 0, err: "" });
    expect(readFileSync(join(dir, "config.json"), "utf8")).toContain("bug");
    const owns = await exec(w, "em", [
      "config",
      "set",
      "--project",
      "devd",
      "owns",
      '{"teams":["AGX"]}',
    ]);
    expect({ code: owns.code, err: owns.err }).toEqual({ code: 0, err: "" });
    expect(readFileSync(join(dir, "config.json"), "utf8")).toContain("owns");
    for (const argv of [
      ["owner-need", "close", "1", "--reason", "x"],
      ["owner", "close", "1"],
      ["blocker", "hand", HELD, "--reason", "x"],
      ["gap", "approve", "1", "--owner-prompt", "1"],
      ["gap", "fix", "1", "F-1"],
      ["gap", "decline", "2", "--reason", "no", "--owner-prompt", "2"],
    ]) {
      const r = await exec(w, "em", argv);
      expect({ act: argv.join(" "), code: r.code, err: r.err }).toEqual({
        act: argv.join(" "),
        code: 0,
        err: "",
      });
    }
    const list = await exec(w, "em", ["gap", "list"]);
    expect(list.out).toContain("1\tapproved");
    expect(list.out).toContain("2\tdeclined");
  });

  test("with chief_of_staff.alone false is refused each act", async () => {
    const w = world(false);
    for (const [name, argv, refusal] of ACTS) {
      const r = await exec(w, "em", argv);
      expect({ name, failed: r.code !== 0, refused: r.err.includes(refusal) }).toEqual({
        name,
        failed: true,
        refused: true,
      });
    }
  });
});

describe("an Engineer session", () => {
  test("is refused each act with chief_of_staff.alone true and false", async () => {
    for (const alone of [true, false]) {
      const w = world(alone);
      for (const [name, argv] of ACTS) {
        const r = await exec(w, "engineer", argv);
        expect({ name, alone, failed: r.code !== 0 }).toEqual({ name, alone, failed: true });
      }
    }
  });
});
