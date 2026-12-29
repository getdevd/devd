import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { MessageKind } from "../../../src/core/message-kinds.ts";
import { MIGRATIONS, type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loads the cause module inside the test, so a base without it fails by assertion. */
async function causes() {
  const mod = await import("../../../src/core/wake-cause.ts").catch(() => null);
  expect(mod?.wakeCause).toBeDefined();
  expect(mod?.messageKind).toBeDefined();
  if (mod === null) throw new Error("the cause module is missing");
  return mod;
}

/** All rows of one table; none when the table does not exist yet. */
function tableRows(path: string, table: string, order: string) {
  const db = new Database(path);
  try {
    const found = db.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(table);
    return found === null
      ? []
      : db.query<Record<string, unknown>, []>(`SELECT * FROM ${table} ORDER BY ${order}`).all();
  } finally {
    db.close();
  }
}

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const TL1 = "11111111-1111-4111-8111-111111111111";
const TL2 = "22222222-1111-4111-8111-111111111111";
const EM = "33333333-1111-4111-8111-111111111111";
const ENG = "44444444-1111-4111-8111-111111111111";

function session(id: string, name: string, role: NewSession["role"]): NewSession {
  return {
    session_id: id,
    name,
    role,
    card_id: role === "engineer" ? "A-1" : null,
    project: role === "em" ? null : "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  };
}

/** Runs the real entry point in this process at the fixed time NOW. */
async function runMain(
  home: string,
  argv: string[],
  env: Record<string, string>,
  stdin: string,
): Promise<{ code: number; out: string }> {
  let out = "";
  const deps: CliDeps = {
    clock: new FakeClock(NOW),
    env: { HOME: home, ...env },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: fakeFactory({}).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () => stdin,
  };
  return { code: await main(argv, deps), out };
}

function world() {
  const path = join(tempDir(), "devd.db");
  const clock = new FakeClock(NOW);
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  expect(typeof store.recordTlWake).toBe("function");
  store.insertSession(session(TL1, "tl:P", "tl"));
  store.insertSession(session(TL2, "tl:Q", "tl"));
  store.insertSession(session(EM, "em", "em"));
  store.insertSession(session(ENG, "eng:A-1", "engineer"));
  const send = (from: string, kind: MessageKind = "session-tell", text = "x") =>
    store.addMessage({ kind, type: "message", from, to: "tl:P", text });
  const rows = () => tableRows(path, "tl_wakes", "rowid");
  return { store, clock, path, send, rows };
}

/** The labels in the order that ranks them, each with a stored kind and sender that give it. */
const LABELS: Array<{ label: string; kind: MessageKind; from: string }> = [
  { label: "inbox", kind: "session-tell", from: "eng:A-1" },
  { label: "tick", kind: "tick-flag-lead", from: "devd" },
  { label: "engineer-ended", kind: "engineer-ended-blocked", from: "devd" },
  { label: "owner", kind: "owner-line", from: "owner" },
  { label: "em", kind: "session-tell", from: "em" },
];

describe("wake cause", () => {
  test("each label alone is itself, and a mixed pair takes the earlier in either order", async () => {
    const { wakeCause } = await causes();
    for (const l of LABELS) expect(wakeCause([l.label])).toBe(l.label);
    for (const [i, a] of LABELS.entries()) {
      for (const b of LABELS.slice(i + 1)) {
        expect(wakeCause([a.label, b.label])).toBe(a.label);
        expect(wakeCause([b.label, a.label])).toBe(a.label);
      }
    }
    expect(wakeCause(["owner", "tick"])).toBe("tick");
  });

  test("no message is none, and an unknown kind is other", async () => {
    const { wakeCause } = await causes();
    expect(wakeCause([])).toBe("none");
    expect(wakeCause(["mystery"])).toBe("other");
    expect(wakeCause(["mystery", "em"])).toBe("em");
  });

  test("a message cause comes from its stored kind, not from its text", async () => {
    const { messageKind } = await causes();
    const k = (from_addr: string, message_kind?: MessageKind) =>
      messageKind({ from_addr, message_kind });
    expect(k("owner", "owner-line")).toBe("owner");
    expect(k("em", "session-tell")).toBe("em");
    expect(k("eng:A-1", "session-ask")).toBe("inbox");
    expect(k("devd", "session-ask")).toBe("inbox");
    expect(k("devd", "engineer-ended-done")).toBe("engineer-ended");
    expect(k("devd", "engineer-ended-blocked")).toBe("engineer-ended");
    expect(k("devd", "tick-flag")).toBe("tick");
    expect(k("devd")).toBe("other");
    expect(k("stranger")).toBe("other");
  });
});

describe("recordWake", () => {
  test("a turn with a tick and an owner message writes one row with cause tick", () => {
    const w = world();
    const ids = [w.send("owner", "owner-line"), w.send("devd", "tick-flag-lead")];
    expect(w.store.recordTlWake(TL1, ids, "d1")).toBe(true);
    expect(w.rows()).toEqual([{ time: NOW, session: "tl:P", cause: "tick", pending: 2 }]);
  });

  test("each label alone, and each mixed pair in both orders, persists the expected cause", () => {
    const w = world();
    const expected: string[] = [];
    let n = 0;
    const turn = (picked: typeof LABELS) =>
      w.store.recordTlWake(
        TL1,
        picked.map((l) => w.send(l.from, l.kind)),
        `d${n++}`,
      );
    for (const l of LABELS) {
      turn([l]);
      expected.push(l.label);
    }
    for (const [i, a] of LABELS.entries()) {
      for (const b of LABELS.slice(i + 1)) {
        turn([a, b]);
        turn([b, a]);
        expected.push(a.label, a.label);
      }
    }
    expect(w.rows().map((r) => r.cause)).toEqual(expected);
  });

  test("a turn with no message writes none, and a row with no kind writes other", () => {
    const w = world();
    expect(w.store.recordTlWake(TL1, [], "d1")).toBe(true);
    const db = new Database(w.path);
    db.run(
      "INSERT INTO messages (type, from_addr, to_addr, text, created_at) VALUES ('message', 'stranger', 'tl:P', 'old', 1)",
    );
    const old = z
      .object({ id: z.number() })
      .parse(db.query("SELECT MAX(id) AS id FROM messages").get());
    db.close();
    expect(w.store.recordTlWake(TL1, [old.id], "d2")).toBe(true);
    expect(w.rows().map((r) => r.cause)).toEqual(["none", "other"]);
  });

  test("the same sender and text give a cause from each stored kind", () => {
    const w = world();
    const text = "X-1 ended (done)";
    const ended = w.send("devd", "engineer-ended-blocked", text);
    const tick = w.send("devd", "tick-flag-lead", text);
    const asked = w.send("devd", "session-ask", text);
    w.store.recordTlWake(TL1, [ended], "d1");
    w.store.recordTlWake(TL1, [tick], "d2");
    w.store.recordTlWake(TL1, [asked], "d3");
    expect(w.rows().map((r) => r.cause)).toEqual(["engineer-ended", "tick", "inbox"]);
  });

  test("a retried delivery writes one row; a later turn with the same pending batch writes its own", () => {
    const w = world();
    const ids = [w.send("devd", "tick-flag-lead"), w.send("em")];
    expect(w.store.recordTlWake(TL1, ids, "d1")).toBe(true);
    expect(w.store.recordTlWake(TL1, ids, "d1")).toBe(false);
    expect(w.rows()).toHaveLength(1);
    expect(w.store.recordTlWake(TL1, ids, "d2")).toBe(true);
    expect(w.rows()).toHaveLength(2);
  });

  test("an Engineer and an unknown session write nothing; an EM writes a row", () => {
    const w = world();
    expect(w.store.recordTlWake(ENG, [], "d1")).toBe(false);
    expect(w.store.recordTlWake("55555555-1111-4111-8111-111111111111", [], "d1")).toBe(false);
    expect(w.rows()).toEqual([]);
    expect(w.store.recordTlWake(EM, [], "d2")).toBe(true);
    expect(w.rows()).toEqual([{ time: NOW, session: "em", cause: "none", pending: 0 }]);
  });

  test("devd wakes prints the counts of the last 24 hours over all TL sessions", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const path = join(home, ".devd", "devd.db");
    const opened = Store.open(path, new FakeClock(NOW));
    if (!opened.ok) throw new Error(opened.error.kind);
    expect(typeof opened.value.wakeCounts).toBe("function");
    opened.value.close();
    const db = new Database(path);
    const add = (session: string, cause: string, age: number) =>
      db.run("INSERT INTO tl_wakes (time, session, cause) VALUES (?, ?, ?)", [
        NOW - age,
        session,
        cause,
      ]);
    add("tl:P", "tick", 23 * HOUR);
    add("tl:Q", "tick", 23 * HOUR);
    add("tl:Q", "owner", 23 * HOUR);
    add("tl:P", "tick", 25 * HOUR);
    add("tl:Q", "em", 25 * HOUR);
    db.close();
    const res = await runMain(home, ["wakes"], {}, "");
    expect(res).toEqual({ code: 0, out: "tick 2\nowner 1\n" });
    const empty = tempDir();
    expect(await runMain(empty, ["wakes"], {}, "")).toEqual({ code: 0, out: "" });
  });
});

describe("migration 60", () => {
  test("a database one version back keeps its rows, and the next TL turn writes a wake", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path);
    for (const m of MIGRATIONS.filter((x) => x.version < 60)) {
      db.run(m.sql);
      m.after?.(db, NOW);
    }
    db.run("PRAGMA user_version = 59");
    db.run(
      "INSERT INTO messages (type, from_addr, to_addr, text, created_at) VALUES ('message', 'tick', 'tl:P', 'old', 1)",
    );
    db.close();
    const opened = Store.open(path, new FakeClock(NOW));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    expect(store.getMessage(1)?.text).toBe("old");
    expect(typeof store.recordTlWake).toBe("function");
    store.insertSession(session(TL1, "tl:P", "tl"));
    expect(store.recordTlWake(TL1, [1], "d1")).toBe(true);
    expect(store.wakeCounts(0)).toEqual([{ cause: "other", count: 1 }]);
  });
});

describe("the hooks", () => {
  function hookWorld(role: "tl" | "em") {
    const w = world();
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const id = role === "tl" ? TL1 : EM;
    w.store.close();
    const db = new Database(w.path);
    db.run("UPDATE sessions SET secret_hash = ? WHERE session_id = ?", [
      hashSessionSecret("test-secret"),
      id,
    ]);
    db.close();
    mkdirSync(join(home, ".devd"), { recursive: true });
    const env = {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: id,
      DEVD_ROLE: role,
      DEVD_PROJECT: "P",
    };
    const run = async (argv: string[], stdin: string) =>
      (await runMain(home, argv, env, stdin)).out;
    return { w, home, run };
  }

  test("TL prompts count observed pending messages without injecting or acknowledging them", async () => {
    const { w, home, run } = hookWorld("tl");
    // The hook reads the db at HOME/.devd/devd.db: put the seeded store there.
    await Bun.write(join(home, ".devd", "devd.db"), Bun.file(w.path));
    const prompt = JSON.stringify({ session_id: TL1, prompt: "hi" });
    await run(["hook", "UserPromptSubmit"], prompt);
    const dbPath = join(home, ".devd", "devd.db");
    const db = new Database(dbPath);
    db.run(
      "INSERT INTO messages (type, from_addr, to_addr, text, created_at, message_kind) VALUES ('message', 'owner', 'tl:P', 'x', ?, 'owner-line')",
      [NOW],
    );
    db.close();
    await run(["hook", "UserPromptSubmit"], prompt);
    expect(tableRows(dbPath, "tl_wakes", "rowid").map((r) => r.cause)).toEqual(["none", "owner"]);
    expect(tableRows(dbPath, "messages", "id")[0]?.acked_at).toBeNull();
    await run(
      ["hook", "UserPromptSubmit"],
      JSON.stringify({
        session_id: TL1,
        prompt: "devd: new message 1 from owner; run devd inbox",
      }),
    );
    expect(tableRows(dbPath, "tl_wakes", "rowid").map((r) => r.cause)).toEqual([
      "none",
      "owner",
      "owner",
    ]);
  });

  test("the stop hook of a TL or EM reports idle without recording a wake", async () => {
    const roles: Array<"tl" | "em"> = ["tl", "em"];
    for (const role of roles) {
      const { w, home, run } = hookWorld(role);
      await Bun.write(join(home, ".devd", "devd.db"), Bun.file(w.path));
      const dbPath = join(home, ".devd", "devd.db");
      const db = new Database(dbPath);
      db.run(
        "INSERT INTO messages (type, from_addr, to_addr, text, created_at) VALUES ('message', 'owner', ?, 'x', ?)",
        [role === "tl" ? "tl:P" : "em", NOW],
      );
      db.close();
      const out = await run(["hook", "Stop"], JSON.stringify({ stop_hook_active: true }));
      expect(out).toBe("");
      expect(tableRows(dbPath, "tl_wakes", "rowid")).toEqual([]);
      expect(tableRows(dbPath, "messages", "id")[0]?.acked_at).toBeNull();
    }
  });
});
