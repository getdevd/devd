/** `devd owner close`: the chief of staff closes an owner request only after the owner has answered it. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

type Role = "em" | "operator" | "tl" | "engineer" | "groomer";

function world(operatorOn: boolean) {
  const home = homeWith(
    operatorOn ? { operator: { enabled: true }, chief_of_staff: { alone: false } } : {},
  );
  const clock = new FakeClock(1_800_000_000_000);
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const roles: Role[] = ["em", "operator", "tl", "engineer", "groomer"];
  for (const role of roles)
    store.insertSession({
      session_id: `s-${role}`,
      name: role,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: role,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
  const db = new Database(path);
  const insert = (from: string, to: string, cls: string, replyTo: number | null): number => {
    const res = db.run(
      `INSERT INTO messages (type, from_addr, to_addr, text, created_at, acked_at, message_class, reply_to)
       VALUES ('message', ?, ?, 'x', ?, ?, ?, ?)`,
      [from, to, clock.now(), clock.now(), cls, replyTo],
    );
    return Number(res.lastInsertRowid);
  };
  const request = () => insert("ops", "em", "owner-decision", null);
  const run = async (as: string, argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const deps = depsFor(
      { home, clock },
      (t) => out.push(t),
      (t) => err.push(t),
    );
    const code = await main(argv, {
      ...deps,
      env:
        as === "owner" ? deps.env : { ...deps.env, DEVD_SESSION_ID: as, DEVD_SESSION_SECRET: "s" },
    });
    return { code, out: out.join(""), err: err.join("") };
  };
  return { store, request, insert, run, clock };
}

test("the chief of staff at role em closes an answered request, not an unanswered one", async () => {
  const w = world(true);
  const answered = w.request();
  const open = w.request();
  const other = w.request();
  w.insert("owner", "ops", "owner-line", answered);
  w.insert("tl", "ops", "owner-line", open); // a non-owner reply
  w.insert("owner", "ops", "owner-line", null); // an owner message that answers nothing
  expect(other).toBeGreaterThan(open);
  const before = Number((await w.run("s-em", ["owner", "--count"])).out);
  const res = await w.run("s-em", ["owner", "close", String(answered)]);
  expect(res.out).toBe(`closed ${answered}\n`);
  expect(Number((await w.run("s-em", ["owner", "--count"])).out)).toBe(before - 1);
  for (const id of [open, other]) {
    const refused = await w.run("s-em", ["owner", "close", String(id)]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("only the owner or the em may close a request");
  }
});

test("an owner reply to another request does not allow the close", async () => {
  const w = world(true);
  const a = w.request();
  const b = w.request();
  w.insert("owner", "ops", "owner-line", a);
  expect((await w.run("s-em", ["owner", "close", String(b)])).code).not.toBe(0);
  expect((await w.run("s-operator", ["owner", "close", String(b)])).err).toContain(
    "only the owner or the session at em may close a request",
  );
});

test("the operator closes an answered request", async () => {
  const w = world(true);
  const id = w.request();
  w.insert("owner", "ops", "owner-line", id);
  expect((await w.run("s-operator", ["owner", "close", String(id)])).out).toBe(`closed ${id}\n`);
});

test("the owner and the em close both kinds; others are refused for both", async () => {
  for (const answeredFirst of [true, false]) {
    const w = world(false);
    const id = w.request();
    if (answeredFirst) w.insert("owner", "ops", "owner-line", id);
    for (const role of ["tl", "engineer", "groomer"])
      expect((await w.run(`s-${role}`, ["owner", "close", String(id)])).code).not.toBe(0);
    expect((await w.run("s-em", ["owner", "close", String(id)])).out).toBe(`closed ${id}\n`);
    const id2 = w.request();
    if (answeredFirst) w.insert("owner", "ops", "owner-line", id2);
    expect((await w.run("owner", ["owner", "close", String(id2)])).out).toBe(`closed ${id2}\n`);
  }
});
