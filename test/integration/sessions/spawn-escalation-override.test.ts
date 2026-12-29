import { describe, expect, test } from "bun:test";
import { engineerRepo } from "../../helpers/engineer-repo.ts";

type T = Awaited<ReturnType<typeof engineerRepo>>;

const SPAWN = ["spawn", "engineer", "--card", "A-1", "--project", "p1"];
const OVERRIDE = ["--override", "--reason", "wrongly placed runs"];

/** Three earlier runs of A-1 that ended by a stop: the card is at the escalation cap. */
function capped(t: T) {
  t.db((s) => {
    for (let i = 1; i <= 3; i++) {
      const id = `00000000-0000-4000-8000-0000000001${i}0`;
      s.insertSession({
        session_id: id,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p1",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/x",
        status: "running",
        started_at: 100 * i,
        launch_model: "claude-sonnet-5-5",
      });
      s.recordSessionExit(id, "stop");
    }
  });
}

async function setConfig(t: T, extra: Record<string, unknown>) {
  const path = `${t.repo.home}/.devd/config.json`;
  const raw = JSON.parse(await Bun.file(path).text());
  await Bun.write(path, JSON.stringify({ ...raw, ...extra }));
}

const runsOfA1 = (t: T) => t.db((s) => s.listSessions().filter((r) => r.card_id === "A-1"));

describe("the escalation cap and --override", () => {
  test("without --override the cap refuses and names the override", async () => {
    const t = await engineerRepo();
    capped(t);
    const res = await t.cli(SPAWN);
    expect(res.code).toBe(1);
    expect(res.err).toContain("escalation-cap");
    expect(res.err).toContain("--override --reason");
    expect(runsOfA1(t)).toHaveLength(3);
  });

  test("with --override the Engineer starts on the default model, and the event holds the reason", async () => {
    const t = await engineerRepo();
    capped(t);
    // The default is below the earlier runs' model, and the table picks a higher one for the card.
    await setConfig(t, {
      claude_model: "claude-haiku-5-5",
      models: { engineer: { default: "claude-haiku-5-5", feature: "claude-opus-5-5" } },
    });
    const res = await t.cli([...SPAWN, ...OVERRIDE]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    t.db((s) => {
      const fresh = s.listSessions().filter((r) => r.card_id === "A-1" && r.status !== "gone");
      expect(fresh).toHaveLength(1);
      expect(fresh[0]?.launch_model).toBe("claude-haiku-5-5");
      expect(s.eventsOfKind("engineer.escalated")).toHaveLength(0);
      expect(s.eventsOfKind("card.override").at(-1)?.data).toMatchObject({
        card: "A-1",
        action: "spawn",
        reason: "wrongly placed runs",
      });
    });
  });

  test("a stopped project is still refused", async () => {
    const t = await engineerRepo();
    capped(t);
    t.db((s) => {
      s.insertSession({
        session_id: "00000000-0000-4000-8000-000000000999",
        name: "tl:p1",
        role: "tl",
        card_id: null,
        project: "p1",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/x",
        status: "running",
        started_at: 1,
      });
      s.recordSessionExit("00000000-0000-4000-8000-000000000999", "stop");
    });
    const res = await t.cli([...SPAWN, ...OVERRIDE]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("is stopped");
    expect(runsOfA1(t)).toHaveLength(3);
  });

  test("a card with a live Engineer is still refused", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    const res = await t.cli([...SPAWN, ...OVERRIDE]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("refused");
    expect(runsOfA1(t)).toHaveLength(1);
  });

  test("a full machine is still refused", async () => {
    const t = await engineerRepo();
    await t.spawn("A-2");
    capped(t);
    await setConfig(t, { maxEngineers: 1 });
    const res = await t.cli([...SPAWN, ...OVERRIDE]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("engineer cap 1 reached");
    expect(runsOfA1(t)).toHaveLength(3);
  });

  test("an Engineer session cannot override the cap", async () => {
    const t = await engineerRepo();
    await t.spawn("A-2");
    capped(t);
    const sid = t.db((s) => s.listSessions().find((r) => r.card_id === "A-2")?.session_id) ?? "";
    const res = await t.cli([...SPAWN, ...OVERRIDE], t.repo.dir, {
      DEVD_SESSION_ID: sid,
      DEVD_SESSION_SECRET: "test-secret",
    });
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("an Engineer cannot override");
    expect(runsOfA1(t)).toHaveLength(3);
  });
});
