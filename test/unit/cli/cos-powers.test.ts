/** The chief of staff (role em, operator split on) runs no operations; the operator keeps its powers. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(Date.parse("2026-12-13T09:00:00Z"));

function world() {
  // The chief of staff is not alone here: an install with no machines would count as alone.
  const home = homeWith({
    operator: { enabled: true },
    chief_of_staff: { alone: false },
    projects: { devd: { repo: tempDir() } },
  });
  mkdirSync(join(home, ".devd", "locks"));
  writeFileSync(join(home, ".devd", "decisions.md"), "");
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const roles: NewSession["role"][] = ["em", "operator", "tl", "engineer"];
  for (const role of roles)
    opened.value.insertSession({
      session_id: `s-${role}`,
      name: role === "tl" ? "tl:devd" : role,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: `h-${role}`,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("test-secret"),
    });
  // An open ask to em, an unmet need, and an owner prompt of the em session written after it.
  opened.value.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:devd",
    to: "em",
    text: "which size?",
  });
  addOwnerNeed(opened.value, {
    card: "MOX-1",
    what: "a key",
    env: null,
    machine: "hq",
    project: null,
    by: "s-em",
  });
  clock.advance(1000);
  opened.value.recordOwnerPrompt(
    {
      uid: "u1",
      session_id: "s-em",
      role: "em",
      project: "devd",
      card_id: null,
      text: "done MOX-1",
    },
    () => ({ capture: true, retention_days: 30 }),
  );
  opened.value.close();
  // One acked owner request that addresses em: the row `devd owner close` closes.
  new Database(join(home, ".devd", "devd.db")).run(
    `INSERT INTO messages (type, from_addr, to_addr, text, created_at, acked_at, message_class)
     VALUES ('message', 'ops', 'em', 'push proof?', ?, ?, 'owner-decision')`,
    [clock.now(), clock.now()],
  );
  return home;
}

const as = (role: string) => ({
  DEVD_ROLE: role,
  DEVD_SESSION_SECRET: "test-secret",
  DEVD_SESSION_ID: `s-${role}`,
});

async function exec(home: string, role: string, argv: string[]) {
  return await run(argv, { home, clock, env: as(role) });
}

/** Every command that D2 closes to the chief of staff, with the text of its refusal. */
const OPERATIONS: readonly (readonly [string[], string])[] = [
  [["decision", "add", "x"], "only the owner or an EM session may change decisions.md"],
  [["decision", "remove", "d-00000000"], "only the owner or an EM session may change decisions.md"],
  [["owner", "close", "1"], "only the owner or the em may close a request"],
  [["config", "set", "rank.keys", "bug,age"], "rank.keys may be set by an EM session only"],
  [["owner-need", "close", "1", "--reason", "x"], "only the EM can close a need"],
  [["gap", "approve", "1", "--owner-prompt", "1"], "only the EM or the owner may do this"],
  [["blocker", "answer", "1", "--text", "x"], "only the EM answers a blocker"],
  [
    ["release", "run", "--project", "devd", "--commit", "abcdef1"],
    "only an EM session may start a release",
  ],
];

/** The files and the rows a refused command must leave as they were. */
function snapshot(home: string): string {
  const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
  const rows = JSON.stringify([
    db.query("SELECT * FROM messages ORDER BY id").all(),
    db.query("SELECT * FROM events ORDER BY id").all(),
  ]);
  db.close();
  return [
    readFileSync(join(home, ".devd", "decisions.md"), "utf8"),
    readFileSync(join(home, ".devd", "config.json"), "utf8"),
    rows,
  ].join("\n--\n");
}

test("the em session is refused every operation with the existing text and changes nothing", async () => {
  const home = world();
  for (const [argv, refusal] of OPERATIONS) {
    const before = snapshot(home);
    const r = await exec(home, "em", argv);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(refusal);
    expect(snapshot(home)).toBe(before);
  }
});

test("the em session still records the owner's answer: devd answer and owner-need met", async () => {
  const home = world();
  const answered = await exec(home, "em", ["answer", "1", "the middle size"]);
  expect(answered.err).toBe("");
  expect(answered.code).toBe(0);
  const met = await exec(home, "em", ["owner-need", "met", "1", "--owner-prompt", "1"]);
  expect(met.err).toBe("");
  expect(met.code).toBe(0);
});

test("the operator session keeps what it had: decisions, config, needs and gaps", async () => {
  const home = world();
  const add = await exec(home, "operator", ["decision", "add", "x"]);
  expect(add.code).toBe(0);
  const id = /d-[0-9a-f]{8}/.exec(add.out)?.[0] ?? "d-00000000";
  expect((await exec(home, "operator", ["decision", "remove", id])).code).toBe(0);
  expect((await exec(home, "operator", ["config", "set", "rank.keys", "bug,age"])).code).toBe(0);
  // `devd owner close` stays the EM's own: the operator is refused, as before (see owner-close-em-request).
  const close = await exec(home, "operator", ["owner", "close", "1"]);
  expect(close.code).not.toBe(0);
  expect(close.err).toContain("only the owner or the session at em may close a request");
  const need = await exec(home, "operator", ["owner-need", "close", "1", "--reason", "x"]);
  expect(need.err).toBe("");
  expect(need.code).toBe(0);
  const blocker = await exec(home, "operator", ["blocker", "answer", "1", "--text", "x"]);
  expect(blocker.err).not.toContain("only the EM answers a blocker");
  const gap = await exec(home, "operator", ["gap", "approve", "1", "--owner-prompt", "1"]);
  expect(gap.err).not.toContain("only the EM or the owner may do this");
});

test("a TL and an Engineer are refused with the existing text", async () => {
  for (const role of ["tl", "engineer"]) {
    const home = world();
    const add = await exec(home, role, ["decision", "add", "x"]);
    expect(add.code).not.toBe(0);
    expect(add.err).toContain("only the owner or an EM session may change decisions.md");
    expect((await exec(home, role, ["config", "set", "rank.keys", "bug,age"])).code).not.toBe(0);
    expect((await exec(home, role, ["decision", "remove", "d-00000000"])).code).not.toBe(0);
    const close = await exec(home, role, ["owner", "close", "1"]);
    expect(close.code).not.toBe(0);
    expect(close.err).toContain("only the owner or the em may close a request");
  }
});
