import { describe, expect, test } from "bun:test";
import { row } from "../../helpers/auto-resume.ts";
import {
  ago,
  pane,
  pollTells,
  type Role,
  resumed,
  say,
  scene,
  type T,
  TEXT,
  wakes,
} from "../../helpers/stalled-wake-scene.ts";

describe("acknowledgements after a wake resumes the session", () => {
  const woken: Role[] = ["tl", "em"];
  for (const role of woken) {
    test(`${role}: the woken message is acked and no unread tell follows`, async () => {
      const { t, id, name } = await scene(role);
      const message = say(t, name);
      ago(t, 300);
      pane(t, 300);
      await t.cli(["poll"]);
      expect(resumed(t)).toEqual([id]);
      expect(t.runner.resumes[0]?.spec.firstMessage).toContain(TEXT);
      expect(t.db((s) => s.getMessage(message)?.acked_at)).not.toBeNull();
      ago(t, 5000);
      await t.cli(["poll"]);
      await t.cli(["poll"]);
      expect(t.runner.resumes).toHaveLength(1);
      expect(pollTells(t, "em", "has not read")).toEqual([]);
      expect(pollTells(t, "tl:p1", "has not read")).toEqual([]);
      expect(pollTells(t, "em", "has not read")).toEqual([]);
    });
  }

  test("an Engineer wake leaves each message pending for its own acknowledgement", async () => {
    const { t, id, name } = await scene("engineer");
    const first = say(t, name, "first instruction");
    const second = say(t, name, "second instruction");
    ago(t, 300);
    pane(t, 300);
    await t.cli(["poll"]);
    expect(resumed(t)).toEqual([id]);
    expect(t.db((s) => s.pendingMessages([name]).map((m) => m.id))).toEqual([first, second]);
    const prompt = t.runner.resumes[0]?.spec.firstMessage;
    expect(prompt).toContain("first instruction");
    expect(prompt).toContain("second instruction");
    expect(prompt).toContain("act on that ID before running `devd ack <id>`");

    expect(t.db((s) => s.ackMessages([first], [name])).ok).toBe(true);
    await t.cli(["poll"]);
    expect(resumed(t)).toEqual([id]);
    expect(t.db((s) => s.pendingMessages([name]).map((m) => m.id))).toEqual([second]);
  });
});

describe("devd poll limits how often it wakes one session", () => {
  /** A session woken at T (the clock when this returns). Each wake acks its message, so a test sends a new one before each poll. */
  /** One poll, then a new message for the session: the wake just made acked the old one. */
  const again = async (t: T, name: string) => {
    await t.cli(["poll"]);
    say(t, name, "again");
  };
  async function wokenOnce(role: Role = "tl") {
    const s = await scene(role);
    say(s.t, s.name);
    ago(s.t, 300);
    pane(s.t, 300);
    await s.t.cli(["poll"]);
    expect(resumed(s.t)).toEqual([s.id]);
    say(s.t, s.name, "again");
    return s;
  }

  test("a second wake 899 s after the first is refused and one 900 s after is allowed", async () => {
    const { t, name } = await wokenOnce();
    ago(t, 899);
    await again(t, name);
    expect(t.runner.resumes).toHaveLength(1);
    ago(t, 1);
    await again(t, name);
    expect(t.runner.resumes).toHaveLength(2);
  });

  test("the 4th wake in an hour is refused with one tell to the parent, and no repeat", async () => {
    const { t, id, name } = await wokenOnce();
    for (let i = 0; i < 2; i++) {
      ago(t, 900);
      await again(t, name);
    }
    expect(wakes(t)).toHaveLength(3);
    // 2700 s after the first wake: three wakes are inside the last hour.
    ago(t, 900);
    await again(t, name);
    expect(wakes(t)).toHaveLength(3);
    const told = pollTells(t, "em", "woken 3 times in an hour and still has unread messages");
    expect(told).toHaveLength(1);
    expect(told[0]?.text).toContain("tl:p1");
    ago(t, 900);
    await again(t, name);
    await again(t, name);
    expect(wakes(t)).toHaveLength(3);
    expect(pollTells(t, "em", "woken 3 times")).toHaveLength(1);
    // The stall blocker of the card restarts the TL at its deadline; that is no wake.
    expect(row(t, id)).toBeDefined();
  });

  test("an Engineer is refused 899 s after a wake and woken 900 s after", async () => {
    const { t, name } = await wokenOnce("engineer");
    ago(t, 899);
    await again(t, name);
    expect(t.runner.resumes).toHaveLength(1);
    expect(t.runner.stops).toHaveLength(1);
    ago(t, 1);
    await again(t, name);
    expect(t.runner.resumes).toHaveLength(2);
    expect(t.runner.stops).toHaveLength(2);
  });

  test("an Engineer is woken no more after 3 wakes in an hour", async () => {
    const { t, name } = await wokenOnce("engineer");
    for (let i = 0; i < 2; i++) {
      ago(t, 900);
      await again(t, name);
    }
    expect(wakes(t)).toHaveLength(3);
    expect(t.runner.stops).toHaveLength(3);
    ago(t, 900);
    await again(t, name);
    expect(wakes(t)).toHaveLength(3);
    expect(t.runner.stops).toHaveLength(3);
    const told = pollTells(t, "em", "woken 3 times in an hour and still has unread messages");
    expect(told).toHaveLength(1);
    expect(told[0]?.text).toContain("eng:A-1");
  });

  test("an ack lifts the stop, but the hourly limit still holds until a wake leaves the hour", async () => {
    const { t, id, name } = await wokenOnce();
    for (let i = 0; i < 3; i++) {
      ago(t, 900);
      await again(t, name);
    }
    // Wakes at 0, 900 and 1800 s; at 2700 s the 4th is refused with the one tell.
    expect(wakes(t)).toHaveLength(3);
    expect(pollTells(t, "em", "woken 3 times")).toHaveLength(1);
    const pending = t.db((s) => s.pendingMessages([name])).map((m) => m.id);
    t.db((s) => s.ackMessages(pending, [name]));
    say(t, name, "a newer message");
    ago(t, 300);
    // 3000 s after the first wake: the ack lifted the mark, but three wakes are in the hour.
    await again(t, name);
    expect(wakes(t)).toHaveLength(3);
    expect(pollTells(t, "em", "woken 3 times")).toHaveLength(1);
    ago(t, 600);
    // 3600 s after the first wake: that wake is out of the hour, so the session is woken.
    await t.cli(["poll"]);
    expect(wakes(t)).toHaveLength(4);
    expect(wakes(t)[3]?.spec.firstMessage).toContain("a newer message");
    // The limit of 3 automatic resumes per session does not stop a wake.
    expect(row(t, id)?.auto_resumes).toBe(4);
  });
});
