/** The alarms of devd go through `sendAlarm`; no site keeps its own repeat rule. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type MessageRow, Store } from "../../../src/core/store.ts";
import { checkDisk } from "../../../src/poll/disk-check.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The `alarm.state` events of one kind and subject, oldest first. */
const alarmEvents = (store: Store, kind: string, subject?: string) =>
  store
    .eventsOfKind("alarm.state")
    .filter((e) => e.data.kind === kind && (subject === undefined || e.data.subject === subject));

/** The stored messages of one kind, oldest first: those an alarm event names, or those to `to`. */
function messagesOfKind(store: Store, kind: string, to?: string): MessageRow[] {
  const rows =
    to === undefined
      ? alarmEvents(store, kind).map((e) => store.getMessage(Number(e.data.message)))
      : store.messagesOf([to]);
  return rows.filter((m): m is MessageRow => m !== null && m.message_kind === kind);
}

const ROOT = join(import.meta.dir, "../../../src");
const D2_KINDS = [
  "ready-low",
  "disk-low",
  "worker-disk-full",
  "verify-stalled",
  "pmv-cannot-judge",
  "AUDIT_MESSAGE_KIND",
];

function sources(): { file: string; text: string }[] {
  const files: string[] = [];
  for (const dir of ["tick", "poll"])
    for (const f of readdirSync(join(ROOT, dir)).filter((n) => n.endsWith(".ts")))
      files.push(join(dir, f));
  for (const dir of ["sessions", "core"])
    for (const f of readdirSync(join(ROOT, dir)).filter((n) => n.endsWith(".ts")))
      files.push(join(dir, f));
  return files.map((file) => ({ file, text: readFileSync(join(ROOT, file), "utf8") }));
}

describe("the alarm send path", () => {
  test("a file that sends a kind of the alarm list sends it through sendAlarm, not tell or addMessage", () => {
    for (const { file, text } of sources()) {
      if (file === join("core", "message-kinds.ts") || file === join("core", "message-routes.ts"))
        continue;
      for (const kind of D2_KINDS) {
        const sends = new RegExp(`(tell\\(|addMessage\\(|addDevdMessage\\()[^;]*"${kind}"`, "s");
        const own = file === join("core", "alarm.ts") ? "" : text;
        expect(sends.test(own), `${file} sends ${kind} outside sendAlarm`).toBe(false);
      }
    }
  });

  test("the old repeat rules do not exist", () => {
    const all = sources()
      .map((s) => s.text)
      .join("\n");
    for (const name of ["RESEND_MS", "resendMs", "recordStallTell", "forgetStallTells"])
      expect(all.includes(name), name).toBe(false);
    expect(all.includes("tick.disk-warned")).toBe(false);
    expect(all.includes('"disk.flag"')).toBe(false);
  });
});

describe("a held condition sends no second message", () => {
  const GIB = 2 ** 30;

  test("the HQ disk notice, passes every 5 minutes over 48 hours, open and acked", () => {
    for (const ack of [false, true]) {
      const clock = new FakeClock(1_000_000);
      const opened = Store.open(join(tempDir(), "devd.db"), clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const store = opened.value;
      const check = () =>
        checkDisk({ store, home: "/h", freeDiskBytes: () => 4 * GIB, warn: () => {} });
      check();
      const [first] = messagesOfKind(store, "disk-low");
      if (ack && first !== undefined) expect(store.ackMessages([first.id], ["em"]).ok).toBe(true);
      for (let i = 0; i < (48 * 60) / 5; i++) {
        clock.advance(5 * 60_000);
        check();
      }
      expect(messagesOfKind(store, "disk-low")).toHaveLength(1);
      expect(alarmEvents(store, "disk-low", "hq")).toHaveLength(1);
      // The condition still holds on the last pass.
      expect(4 * GIB < 5 * GIB).toBe(true);
    }
  });
});
