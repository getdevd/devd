import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Result } from "../../../src/core/result.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { NewSession } from "../../../src/core/store.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";

type T = Awaited<ReturnType<typeof engineerRepo>>;

/** Scripted idle times by session id; a missing id is "no transcript". */
const idles = new Map<string, number>();
const idleCalls: string[] = [];
const idleFails = new Set<string>();

async function setup() {
  idles.clear();
  idleCalls.length = 0;
  idleFails.clear();
  const t = await engineerRepo();
  const res = await t.cli(["spawn", "engineer", "--card", "A-1", "--project", "p1"]);
  if (res.code !== 0) throw new Error(res.err);
  await t.runner.drain();
  t.runner.idle = async (s: SessionRef): Promise<Result<number | null, SessionError>> => {
    idleCalls.push(s.sessionId);
    if (idleFails.has(s.sessionId)) return err({ kind: "idle-failed", detail: "unreadable" });
    return ok(idles.get(s.sessionId) ?? null);
  };
  return t;
}

/** Writes a marker the way devd verify does (not imported: this file must load on a base without it). */
function writeMarker(dir: string, card: string, pid: number, at: number) {
  mkdirSync(join(dir, "verify-running"), { recursive: true });
  writeFileSync(
    join(dir, "verify-running", `${encodeURIComponent(card)}.json`),
    JSON.stringify({ pid, started_at: at }),
  );
}

const lockDir = (t: T) => join(t.repo.home, ".devd", "locks");
const stalls = (t: T) =>
  t
    .db((s) => s.messagesOf(["tl:p1", "owner"]))
    .filter((m) => m.from_addr === "poll" && m.text.includes("no activity"));
/** Raw access to the database: one SQL statement. */
function sql(t: T, statement: string): unknown[] {
  const db = new Database(t.dbPath);
  try {
    return db.query(statement).all();
  } finally {
    db.close();
  }
}
/** The open stall states of the alarm: sent and not cleared since. */
const stallRows = (t: T) => {
  const kinds = t
    .db((s) => s.eventsOfKind("alarm.state"))
    .filter((e) => e.data.kind === "verify-stalled");
  return kinds.at(-1)?.data.cleared === true || kinds.length === 0 ? 0 : 1;
};

function extra(t: T, over: Partial<NewSession>): NewSession {
  return {
    session_id: "x",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "x",
    cwd: t.repo.dir,
    status: "running",
    started_at: 1,
    ...over,
  };
}

describe("devd poll reports an Engineer that idles with no verify running", () => {
  test("299 s: no tell; 300 s: one tell; 400 s: still one", async () => {
    const t = await setup();
    idles.set(ID1, 299);
    await t.cli(["poll"]);
    expect(stalls(t)).toHaveLength(0);
    idles.set(ID1, 300);
    const res = await t.cli(["poll"]);
    expect(res.code).toBe(0);
    const [m, ...rest] = stalls(t);
    expect(rest).toHaveLength(0);
    expect(m?.type).toBe("message");
    expect(m?.to_addr).toBe("tl:p1");
    expect(m?.text).toContain("eng:A-1");
    expect(m?.text).toContain("5 minutes");
    expect(m?.text).toContain("card A-1");
    idles.set(ID1, 400);
    await t.cli(["poll"]);
    expect(stalls(t)).toHaveLength(1);
  });

  test("a session waiting in the hook is told the same way", async () => {
    const t = await setup();
    sql(t, "UPDATE sessions SET status = 'waiting-in-hook'");
    idles.set(ID1, 300);
    await t.cli(["poll"]);
    expect(stalls(t)).toHaveLength(1);
  });

  test("a live marker hides the report", async () => {
    const t = await setup();
    idles.set(ID1, 600);
    writeMarker(lockDir(t), "A-1", process.pid, 1);
    await t.cli(["poll"]);
    expect(stalls(t)).toHaveLength(0);
  });

  test("a new stretch is told again; null and failed reads keep the row", async () => {
    const t = await setup();
    idles.set(ID1, 300);
    await t.cli(["poll"]);
    expect(stalls(t)).toHaveLength(1);
    idles.delete(ID1); // no transcript
    await t.cli(["poll"]);
    idles.set(ID1, 300);
    idleFails.add(ID1);
    const failed = await t.cli(["poll"]);
    expect(failed.code).toBe(0);
    expect(failed.err.split("\n").filter((l) => l.startsWith("devd poll: warning:"))).toHaveLength(
      1,
    );
    idleFails.delete(ID1);
    await t.cli(["poll"]);
    expect(stalls(t)).toHaveLength(1);
    expect(stallRows(t)).toBe(1);
    idles.set(ID1, 10);
    await t.cli(["poll"]);
    expect(stallRows(t)).toBe(0);
    idles.set(ID1, 300);
    await t.cli(["poll"]);
    expect(stalls(t)).toHaveLength(2);
  });

  test("only Engineers with a card on this machine are asked; no project tells the owner", async () => {
    const t = await setup();
    t.db((s) => {
      s.insertSession(
        extra(t, { session_id: "tl1", name: "tl:p1", role: "tl", card_id: null, project: "p1" }),
      );
      s.insertSession(extra(t, { session_id: "em1", name: "em", role: "em", card_id: null }));
      s.insertSession(
        extra(t, { session_id: "far", name: "eng:A-2", card_id: "A-2", machine: "box2" }),
      );
      s.insertSession(extra(t, { session_id: "dead", name: "eng:A-3", card_id: "A-3" }));
      s.insertSession(extra(t, { session_id: "nocard", name: "eng:none", card_id: null }));
      s.insertSession(
        extra(t, { session_id: "own", name: "eng:A-4", card_id: "A-4", project: null }),
      );
    });
    // A second crash is not resumed: the row stays gone.
    t.db((s) => {
      s.recordAutoResume("dead", "crash");
      s.recordSessionExit("dead", null);
    });
    for (const id of ["tl1", "em1", "far", "dead", "nocard", "own", ID1]) idles.set(id, 900);
    await t.cli(["poll"]);
    // The TL and the EM are asked by the stalled-prompt step of the tick, not by this report.
    for (const id of ["far", "dead", "nocard"]) expect(idleCalls).not.toContain(id);
    const leads = t
      .db((s) => s.messagesOf(["owner", "em", "tl:p1"]))
      .filter((m) => m.text.includes("no activity") && /tl:p1|\bem\b/.test(m.text));
    expect(leads).toHaveLength(0);
    const owner = t.db((s) => s.messagesOf(["em"])).filter((m) => m.text.includes("eng:A-4"));
    expect(owner).toHaveLength(1);
    expect(owner[0]?.to_addr).toBe("em");
  });

  test("a remote row is skipped: no runner is asked for it", async () => {
    const t = await setup();
    t.db((s) =>
      s.insertSession(
        extra(t, { session_id: "far", name: "eng:A-2", card_id: "A-2", machine: "box2" }),
      ),
    );
    idles.set("far", 900);
    t.runner.idle = async (s: SessionRef) => {
      if (s.sessionId === "far") throw new Error("a remote row must not be asked");
      return ok(null);
    };
    expect((await t.cli(["poll"])).code).toBe(0);
    expect(stalls(t)).toHaveLength(0);
  });
});
