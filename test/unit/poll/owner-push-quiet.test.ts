import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIN = 60_000;
const at = (h: number, m = 0, day = 1) => day * DAY + h * HOUR + m * MIN;

function world(em: boolean, config: Pick<Config, "em"> = {}) {
  const clock = new FakeClock(at(12));
  const dir = tempDir();
  const file = join(dir, "push.json");
  writeFileSync(file, JSON.stringify({ token: "t", chat_id: "c" }));
  mkdirSync(join(dir, "locks"));
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  if (em)
    store.insertSession({
      session_id: "em1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  const sent: string[] = [];
  const call = async (time: number) => {
    clock.advance(time - clock.now());
    await pushOwnerMessages({
      store,
      clock,
      config: { owner_push: { transport_url: "http://owner.test" }, ...config },
      env: {},
      transport: sendOnly(async ({ text }) => {
        sent.push(text);
        return ok(1);
      }),
      lockDir: join(dir, "locks"),
      warn: () => {},
    });
  };
  const tell = (time: number, text: string, cls: string, from = "em1", clear?: boolean) => {
    clock.advance(time - clock.now());
    return store.addMessage({
      kind: "session-tell",
      type: "message",
      from,
      to: "owner",
      text,
      class: cls,
      ...(clear === undefined ? {} : { owner_must_clear: clear }),
    });
  };
  const pushed = (id: number) =>
    store.eventsOfKind("owner.push").filter((e) => e.data.message === id).length;
  return { store, call, tell, sent, pushed };
}

describe("owner push in quiet hours", () => {
  test("a SUMMARY is held until 08:00 and then sent once", async () => {
    const w = world(true);
    await w.call(at(12));
    const id = w.tell(at(22), "Night note", "SUMMARY");
    await w.call(at(22));
    expect(w.sent).toEqual([]);
    expect(w.pushed(id)).toBe(0);
    await w.call(at(7, 59, 2));
    expect(w.sent).toEqual([]);
    await w.call(at(8, 0, 2));
    expect(w.sent).toEqual(["Night note"]);
    await w.call(at(8, 1, 2));
    expect(w.sent).toEqual(["Night note"]);
  });

  test("a RELEASE is held the same way", async () => {
    const w = world(true);
    await w.call(at(12));
    w.tell(at(23), "RELEASE: v1", "RELEASE");
    await w.call(at(23));
    expect(w.sent).toEqual([]);
    await w.call(at(8, 0, 2));
    expect(w.sent).toEqual(["RELEASE: v1"]);
  });

  test("Asia/Kolkata and a custom window move the hold", async () => {
    const k = world(true, { em: { timezone: "Asia/Kolkata" } });
    await k.call(at(12));
    k.tell(at(17), "Night note", "SUMMARY");
    await k.call(at(17));
    expect(k.sent).toEqual([]);
    await k.call(at(2, 30, 2));
    expect(k.sent).toEqual(["Night note"]);
    const c = world(true, { em: { quiet_start: "09:00", quiet_end: "17:00" } });
    await c.call(at(8));
    c.tell(at(12), "Night note", "SUMMARY");
    await c.call(at(12));
    expect(c.sent).toEqual([]);
    await c.call(at(17));
    expect(c.sent).toEqual(["Night note"]);
  });

  test("URGENT goes at once; others wait and go in order at 08:00", async () => {
    const w = world(true);
    await w.call(at(12));
    w.tell(at(23), "M3 is stopped and I cannot fix it", "URGENT");
    w.tell(at(23), "x", "URGENT");
    w.tell(at(23), "y", "SUMMARY");
    w.tell(at(23), "z", "BLOCKED", "poll", true);
    w.tell(at(23), "NO_REPLY", "SUMMARY");
    await w.call(at(23));
    expect(w.sent).toEqual(["M3 is stopped and I cannot fix it", "x"]);
    await w.call(at(8, 0, 2));
    expect(w.sent.slice(2)).toEqual(["y", "z"]);
  });

  test("held messages take no place of the limit of 5", async () => {
    const w = world(true);
    await w.call(at(12));
    for (let i = 1; i <= 6; i++) w.tell(at(23), `h${i}`, "SUMMARY");
    w.tell(at(23), "now", "URGENT");
    await w.call(at(23));
    expect(w.sent).toEqual(["now"]);
    await w.call(at(8, 0, 2));
    expect(w.sent.slice(1)).toEqual(["h1", "h2", "h3", "h4", "h5"]);
    await w.call(at(8, 1, 2));
    expect(w.sent.slice(6)).toEqual(["h6"]);
    await w.call(at(8, 2, 2));
    expect(w.sent).toHaveLength(7);
  });

  test("the class decides, not the text; blank text is acked and never sent", async () => {
    const w = world(true);
    await w.call(at(12));
    w.tell(at(23), "Urgent: all stopped", "SUMMARY");
    const blank = w.tell(at(23), "  ", "SUMMARY");
    await w.call(at(23));
    expect(w.sent).toEqual([]);
    expect(w.store.getMessage(blank)?.acked_at).not.toBeNull();
    await w.call(at(8, 0, 2));
    expect(w.sent).toEqual(["Urgent: all stopped"]);
  });

  test("with no EM session quiet hours change nothing", async () => {
    const w = world(false);
    await w.call(at(12));
    w.tell(at(23), "z", "BLOCKED", "poll", true);
    await w.call(at(23));
    expect(w.sent).toEqual(["z"]);
  });
});
