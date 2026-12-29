import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { openTlConnection } from "../../../src/trackers/cards.ts";
import { trackerByKind } from "../../../src/trackers/file.ts";
import { trackerKey } from "../../../src/trackers/key.ts";
import { linearTrackerLogging } from "../../../src/trackers/linear.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NAME = "STALE_TEST_KEY";
const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: NAME,
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const config = {
  connections: { c: connection },
  projects: { p: { repo: "o/p", connection: "c" } },
} satisfies Config;
const AUTH = new Error("Authentication required, not authenticated");
const STATES = { teams: { nodes: [{ states: { nodes: [] } }] } };

describe("trackerKey reads the file first", () => {
  test("the file's key wins for a TL; the environment fills in when it has no line", () => {
    const home = tempDir();
    writeFileSync(join(home, "poll.env"), `${NAME}=new\n`);
    const env = { DEVD_ROLE: "tl", [NAME]: "old" };
    expect(trackerKey({}, NAME, { kind: "env-or-poll", env, home })).toEqual({
      ok: true,
      value: { value: "new", from: "poll" },
    });
    writeFileSync(join(home, "poll.env"), "OTHER=1\n");
    expect(trackerKey({}, NAME, { kind: "env-or-poll", env, home })).toEqual({
      ok: true,
      value: { value: "old", from: "env" },
    });
  });

  test("a non-TL role never reads the file; a worker refuses first", () => {
    const home = tempDir();
    const reads: string[] = [];
    const readFile = (p: string) => {
      reads.push(p);
      return "";
    };
    const env = { DEVD_ROLE: "engineer", [NAME]: "old" };
    expect(trackerKey({}, NAME, { kind: "env-or-poll", env, home }, readFile)).toEqual({
      ok: true,
      value: { value: "old", from: "env" },
    });
    const worker = { hq: { host: "h", user: "u", key: "k" } };
    const tl = { DEVD_ROLE: "tl", [NAME]: "old" };
    expect(trackerKey(worker, NAME, { kind: "env-or-poll", env: tl, home }, readFile)).toEqual({
      ok: false,
      error: { kind: "on-worker" },
    });
    expect(reads).toEqual([]);
  });
});

function rig(home: string, onRequest: (n: number) => unknown) {
  const keys: string[] = [];
  const clock = new FakeClock(1000);
  const logger = new MemoryLogger(clock);
  const rawSend = async (key: string) => {
    keys.push(key);
    const a = await onRequest(keys.length);
    if (a instanceof Error) throw a;
    return a;
  };
  const factory = trackerByKind(linearTrackerLogging(logger, clock, rawSend), clock);
  const env = { DEVD_ROLE: "tl", [NAME]: "synthetic-old" };
  const open = openTlConnection(config, "p", env, home, factory);
  if (!open.ok) throw new Error("no connection");
  return { keys, logger, tracker: open.value.tracker };
}

describe("one retry after an authentication failure", () => {
  test("a key rewritten during the call is used by the retry", async () => {
    const home = tempDir();
    writeFileSync(join(home, "poll.env"), `${NAME}=first\n`);
    const t = rig(home, (n) => {
      if (n === 1) {
        writeFileSync(join(home, "poll.env"), `${NAME}=second\n`);
        return AUTH;
      }
      return STATES;
    });
    const res = await t.tracker.states();
    expect(res.ok).toBe(true);
    expect(t.keys).toEqual(["first", "second"]);
    const sources = t.logger.lines.flatMap((l) =>
      l.kind === "tracker_call" ? [l.key_source] : [],
    );
    expect(sources).toEqual(["poll"]);
  });

  test("the same key again: no second request", async () => {
    const home = tempDir();
    writeFileSync(join(home, "poll.env"), `${NAME}=first\n`);
    const t = rig(home, () => AUTH);
    const res = await t.tracker.states();
    expect(t.keys).toEqual(["first"]);
    expect(!res.ok && res.error.kind).toBe("request-failed");
  });

  test("a second failure after the retry is returned; no third request", async () => {
    const home = tempDir();
    writeFileSync(join(home, "poll.env"), `${NAME}=first\n`);
    const t = rig(home, (n) => {
      writeFileSync(join(home, "poll.env"), `${NAME}=key${n}\n`);
      return AUTH;
    });
    const res = await t.tracker.states();
    expect(t.keys).toEqual(["first", "key1"]);
    expect(!res.ok && res.error.kind).toBe("request-failed");
  });
});

describe("concurrent calls", () => {
  test("each failed call compares the new key with the key it sent", async () => {
    const home = tempDir();
    writeFileSync(join(home, "poll.env"), `${NAME}=first\n`);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const t = rig(home, (n) => {
      if (n === 2) {
        writeFileSync(join(home, "poll.env"), `${NAME}=second\n`);
        release();
      }
      return n <= 2 ? gate.then(() => AUTH) : STATES;
    });
    const calls = [t.tracker.states(), t.tracker.states()];
    const results = await Promise.all(calls);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(t.keys.slice(2)).toEqual(["second", "second"]);
  });
});

describe("trackerByKind", () => {
  test("a Linear connection gets the key origin the caller passed", () => {
    const seen: unknown[] = [];
    const inner: TrackerFactory = (_n, _c, _k, origin) => {
      seen.push(origin);
      throw new Error("stop");
    };
    const origin: Parameters<TrackerFactory>[3] = { from: "poll", reread: () => "x" };
    expect(() => trackerByKind(inner)("c", connection, "k", origin)).toThrow("stop");
    expect(seen).toEqual([origin]);
  });
});
