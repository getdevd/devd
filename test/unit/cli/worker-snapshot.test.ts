import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ok } from "../../../src/core/result.ts";
import { scanRig } from "../../helpers/scan-rig.ts";

/**
 * The worker store as bytes and as rows: a hash of the database file and of its sidecars, the
 * event count, each session row and the names in the lock directory. The files are hashed
 * before the database is opened, so reading it cannot change what is compared.
 */
function stateOf(home: string) {
  const db = join(home, ".devd", "devd.db");
  const files = [db, `${db}-wal`, `${db}-shm`].map((f) =>
    existsSync(f) ? createHash("sha256").update(readFileSync(f)).digest("hex") : null,
  );
  const read = new Database(db, { readonly: true });
  try {
    const events = read.query("SELECT COUNT(*) AS n FROM events").get();
    const sessions = read
      .query("SELECT session_id, status, exit_reason FROM sessions ORDER BY session_id")
      .all();
    const locks = join(home, ".devd", "locks");
    return {
      files,
      events,
      sessions,
      locks: existsSync(locks) ? readdirSync(locks).sort() : [],
    };
  } finally {
    read.close();
  }
}

/** The session rows of the stored state that are recorded gone. */
const goneIn = (state: ReturnType<typeof stateOf>): string[] =>
  state.sessions.flatMap((row) => {
    const parsed = z.object({ session_id: z.string(), status: z.string() }).parse(row);
    return parsed.status === "gone" ? [parsed.session_id] : [];
  });

describe("devd worker snapshot", () => {
  test("lists every row not gone, changes nothing, and live still records the exit", async () => {
    const rig = scanRig([
      { card: "S-1", machine: "vm" },
      { card: "S-2", machine: "vm", status: ok("stopped") },
    ]);
    const first = rig.id("S-1");
    const second = rig.id("S-2");
    const home = rig.vmHome;
    expect(home).toBeDefined();
    const before = stateOf(home);

    const r = await rig.worker("snapshot", { lines: 20 });
    expect(r.code).toBe(0);
    const reply = JSON.parse(r.out);
    expect(reply.result).toBe("ok");
    expect(reply.sessions.map((s: { session_id: string }) => s.session_id)).toEqual([
      first,
      second,
    ]);
    expect(reply.sessions[0].status.result).toBe("running");
    expect(reply.sessions[0].pane.result).toBe("ok");
    expect(reply.sessions[1].status.result).toBe("stopped");
    expect(reply.sessions[1].pane).toBeUndefined();
    expect(typeof reply.cores).toBe("number");
    expect(reply.verify_live).toEqual([]);
    expect(stateOf(home)).toEqual(before);

    // The live verb on the same store records the confirmed exit and leaves the row out.
    const live = await rig.worker("live", {});
    expect(live.code).toBe(0);
    const listed = JSON.parse(live.out).sessions.map((s: { session_id: string }) => s.session_id);
    expect(listed).toEqual([first]);
    expect(goneIn(stateOf(home))).toEqual([second]);
  });

  test("a snapshot takes no sessions lock and runs only reads", async () => {
    const rig = scanRig([{ card: "S-1", machine: "vm" }]);
    await rig.worker("snapshot", { lines: 5 });
    expect(
      rig.vmRunner.reads.every((x) => ["status", "activity", "idle", "pane"].includes(x.verb)),
    ).toBe(true);
  });

  test("a bad request is refused as the other verbs refuse it", async () => {
    const rig = scanRig([]);
    for (const bad of ["{", { lines: 0 }, { lines: 201 }, {}, { lines: 5, extra: 1 }]) {
      const r = await rig.worker("snapshot", bad);
      expect(r.code).toBe(2);
    }
  });
});
