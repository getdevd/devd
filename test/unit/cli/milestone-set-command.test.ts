import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { setup } from "../../helpers/followup-file.ts";

const EM = { DEVD_ROLE: "em", DEVD_SESSION_ID: "s1", DEVD_SESSION_SECRET: "x" };
const TL = { DEVD_ROLE: "tl", DEVD_SESSION_ID: "s2", DEVD_SESSION_SECRET: "x" };
const ENG = { DEVD_ROLE: "engineer", DEVD_SESSION_ID: "s3", DEVD_SESSION_SECRET: "x" };

function rig() {
  const t = setup();
  const as = (who: Record<string, string>) => ({
    env: { HOME: t.home, K1: "k1", K2: "k2", ...who },
  });
  const run = (who: Record<string, string>, ...argv: string[]) =>
    t.cli(["milestone", ...argv, "--project", "p1"], as(who));
  const events = () => {
    const db = new Database(join(t.home, ".devd", "devd.db"), { readonly: true });
    try {
      return db
        .query<{ kind: string }, []>(
          "SELECT kind FROM events WHERE kind LIKE 'milestone.%' ORDER BY id",
        )
        .all()
        .map((r) => r.kind);
    } finally {
      db.close();
    }
  };
  return { t, run, events };
}

describe("devd milestone", () => {
  test("the owner and an EM add, move and drop; each change is one event", async () => {
    const r = rig();
    expect((await r.run({}, "show")).out).toContain("every milestone is worked");
    expect((await r.run({}, "add", "M6.4")).code).toBe(0);
    expect((await r.run(EM, "add", "M6.5")).code).toBe(0);
    expect((await r.run(EM, "add", "M7")).code).toBe(0);
    expect((await r.run({}, "show")).out).toBe("1. M6.4\n2. M6.5\n3. M7\n");
    expect((await r.run(EM, "move", "M7", "1")).code).toBe(0);
    expect((await r.run({}, "show")).out).toBe("1. M7\n2. M6.4\n3. M6.5\n");
    expect((await r.run(EM, "drop", "M6.4")).code).toBe(0);
    expect((await r.run({}, "show")).out).toBe("1. M7\n2. M6.5\n");
    expect(r.events()).toEqual([
      "milestone.add",
      "milestone.add",
      "milestone.add",
      "milestone.move",
      "milestone.drop",
    ]);
  });

  test("a TL or an Engineer cannot change the list and no event is written", async () => {
    const r = rig();
    expect((await r.run({}, "add", "M6.4")).code).toBe(0);
    for (const who of [TL, ENG])
      for (const argv of [
        ["add", "M9"],
        ["drop", "M6.4"],
        ["move", "M6.4", "1"],
      ]) {
        const res = await r.run(who, ...argv);
        expect(res.code).toBe(1);
        expect(res.err).toContain("only the owner or an EM session");
      }
    expect((await r.run(TL, "show")).out).toBe("1. M6.4\n");
    expect(r.events()).toEqual(["milestone.add"]);
  });

  test("a bad name or position is refused and changes nothing", async () => {
    const r = rig();
    expect((await r.run({}, "add", "M1")).code).toBe(0);
    expect((await r.run({}, "add", "M1")).code).toBe(2);
    expect((await r.run({}, "drop", "Nope")).code).toBe(2);
    expect((await r.run({}, "move", "M1", "2")).code).toBe(2);
    expect(r.events()).toEqual(["milestone.add"]);
  });
});
