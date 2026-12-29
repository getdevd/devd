import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { checkDisk, LOW_DISK_GIB } from "../../../src/poll/disk-check.ts";
import { tempDir } from "../../helpers/tmp.ts";

const GIB = 2 ** 30;
const HOME = "/home/dev/.devd";

function world() {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const warnings: string[] = [];
  const reads: string[] = [];
  /** One poll's check with this reading; a function is called for it. */
  const check = (free: number | null | (() => number)) =>
    checkDisk({
      store,
      home: HOME,
      freeDiskBytes: (path) => {
        reads.push(path);
        return typeof free === "function" ? free() : free;
      },
      warn: (line) => warnings.push(line),
    });
  const messages = () => store.messagesOf(["em"]);
  /** The alarm events as `state` for a send and `cleared` for the end of the state. */
  const kinds = () =>
    store
      .eventsOfKind("alarm.state")
      .filter((e) => e.data.kind === "disk-low")
      .map((e) => (e.data.cleared === true ? "cleared" : String(e.data.state)));
  return { store, check, messages, kinds, warnings, reads };
}

describe("checkDisk", () => {
  test("a first low reading stores one BLOCKED owner message and one alarm.state event", () => {
    const w = world();
    w.check(4.9 * GIB);
    expect(w.reads).toEqual([HOME]);
    const [m, ...rest] = w.messages();
    expect(rest).toEqual([]);
    if (m === undefined) throw new Error("no owner message");
    expect(m.from_addr).toBe("poll");
    expect(m.text).toBe(
      "BLOCKED: devd disk is low: the filesystem of the devd home has 4.9 GiB free, under 5 GiB; free disk space on this machine",
    );
    expect(m.text.length).toBeLessThan(400);
    expect(w.store.pushRefusalOf(m)).toBeNull();
    const events = w.store.eventsOfKind("alarm.state");
    expect(events.map((e) => [e.data.kind, e.data.subject, e.data.state, e.data.message])).toEqual([
      ["disk-low", "hq", "low", m.id],
    ]);
    expect(w.warnings).toEqual([]);
  });

  test("a second low reading with the state set stores nothing", () => {
    const w = world();
    w.check(4.9 * GIB);
    w.check(1 * GIB);
    expect(w.messages()).toHaveLength(1);
    expect(w.kinds()).toEqual(["low"]);
  });

  test("the limit itself clears the state with no message; a later low reading tells again", () => {
    const w = world();
    w.check(4.9 * GIB);
    w.check(LOW_DISK_GIB * GIB);
    expect(w.messages()).toHaveLength(1);
    expect(w.kinds()).toEqual(["low", "cleared"]);
    w.check(LOW_DISK_GIB * GIB);
    expect(w.kinds()).toEqual(["low", "cleared"]);
    w.check(4.9 * GIB);
    expect(w.messages()).toHaveLength(2);
    expect(w.kinds()).toEqual(["low", "cleared", "low"]);
  });

  test("a healthy reading with no flag stores nothing", () => {
    const w = world();
    w.check(50 * GIB);
    expect(w.messages()).toEqual([]);
    expect(w.kinds()).toEqual([]);
    expect(w.warnings).toEqual([]);
  });

  const bad: [string, number | null | (() => number)][] = [
    ["null", null],
    ["NaN", Number.NaN],
    ["a negative number", -1],
    [
      "a throw",
      () => {
        throw new Error("statfs failed");
      },
    ],
  ];
  for (const [name, reading] of bad) {
    test(`${name} is one warning and changes nothing, flagged or not`, () => {
      const w = world();
      w.check(reading);
      expect(w.messages()).toEqual([]);
      expect(w.kinds()).toEqual([]);
      w.check(4.9 * GIB);
      w.check(reading);
      expect(w.messages()).toHaveLength(1);
      expect(w.kinds()).toEqual(["low"]);
      expect(w.warnings).toEqual(
        Array(2).fill(
          `disk check: the free space of the filesystem that holds ${HOME} could not be read`,
        ),
      );
    });
  }

  test("a whole number of GiB is shown with one decimal place", () => {
    const w = world();
    w.check(4 * GIB);
    expect(w.messages()[0]?.text).toContain(" has 4.0 GiB free, ");
  });

  test("a second poll that reads between the first one's state read and write stores nothing", () => {
    const path = join(tempDir(), "devd.db");
    const clock = new FakeClock(1_000_000);
    const a = Store.open(path, clock);
    const b = Store.open(path, clock, { busyTimeoutMs: 0 });
    if (!a.ok || !b.ok) throw new Error("open failed");
    const deps = { home: HOME, freeDiskBytes: () => 4.9 * GIB, warn: () => {} };
    const real = a.value.eventWhere.bind(a.value);
    let peer = "not run";
    a.value.eventWhere = (kinds, match, which) => {
      const read = real(kinds, match, which);
      try {
        checkDisk({ ...deps, store: b.value });
        peer = "stored";
      } catch {
        peer = "refused";
      }
      return read;
    };
    checkDisk({ ...deps, store: a.value });
    expect(peer).toBe("refused");
    expect(a.value.messagesOf(["em"])).toHaveLength(1);
    expect(a.value.eventsOfKind("alarm.state")).toHaveLength(1);
  });
});
