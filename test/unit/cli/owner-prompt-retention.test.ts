import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SEC = 1_000;
const HOUR = 3_600 * SEC;
const DAY = 24 * HOUR;
const T0 = 1_800_000_000_000;
const STORED = () => ({ capture: true, retention_days: 90 });

const MODEL = "claude-opus-5-5";

function world(days = 1) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const configPath = join(home, ".devd", "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({ claude_model: MODEL, owner_prompt_retention_days: days }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(T0);
  const at = <R>(time: number, body: (s: Store) => R): R => {
    const s = Store.open(dbPath, new FakeClock(time));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  const prompt = (uid: string, time: number) =>
    at(time, (s) =>
      s.recordOwnerPrompt(
        { uid, session_id: "s", role: "tl", project: "P", card_id: null, text: uid },
        STORED,
      ),
    );
  const uid = (u: string, time: number) =>
    at(time, (s) =>
      s.ingestEngineerPrompt(
        { uid: u, session_id: "s", project: "P", card_id: "A-1", text: "t" },
        () => ({ capture: false, retention_days: 90 }),
      ),
    );
  const prompts = () => at(clock.now(), (s) => s.listOwnerPrompts().map((r) => r.uid));
  const uids = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db
        .query("SELECT uid FROM ingested_uids ORDER BY uid")
        .all()
        .map((r) => z.strictObject({ uid: z.string() }).parse(r).uid);
    } finally {
      db.close();
    }
  };
  let jobCalls = 0;
  const { factory } = fakeFactory({});
  const runner = new StubRunner();
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      store: (store) =>
        new Proxy(store, {
          get(target, prop) {
            const value = Reflect.get(target, prop);
            if (typeof value !== "function") return value;
            if (prop === "expireRetention") {
              return (...args: Parameters<Store["expireRetention"]>) => {
                jobCalls++;
                return target.expireRetention(...args);
              };
            }
            return value.bind(target);
          },
        }),
    },
  };
  /** Moves the fake clock to `time` and runs one tick pass. */
  const tickAt = async (time: number) => {
    clock.advance(time - clock.now());
    await main(["tick"], deps);
  };
  return { configPath, at, prompt, uid, prompts, uids, tickAt, jobs: () => jobCalls, clock };
}

// The service is the repeated tick pass of the oneshot `devd-poll` timer: no process lives
// between two passes, so each test runs `devd tick` at each time on the fake clock, in this
// one process, and the marker file in the devd home is the only state between passes.
describe("the daily owner prompt retention job", () => {
  test("runs at the start tick and every 24 hours, and deletes by the cutoffs", async () => {
    const w = world();
    w.prompt("A", T0 - 2 * DAY);
    await w.tickAt(T0);
    expect(w.jobs()).toBe(1);
    expect(w.prompts()).toEqual([]);
    await w.tickAt(T0 + HOUR);
    w.prompt("B", T0 + HOUR);
    w.uid("U", T0 + HOUR);
    await w.tickAt(T0 + 2 * HOUR);
    expect(w.prompts()).toEqual(["B"]);
    await w.tickAt(T0 + 24 * HOUR - 60 * SEC);
    expect(w.jobs()).toBe(1);
    expect(w.prompts()).toEqual(["B"]);
    await w.tickAt(T0 + 24 * HOUR);
    expect(w.jobs()).toBe(2);
    expect(w.prompts()).toEqual(["B"]);
    await w.tickAt(T0 + 47 * HOUR);
    expect(w.jobs()).toBe(2);
    await w.tickAt(T0 + 48 * HOUR);
    expect(w.jobs()).toBe(3);
    expect(w.prompts()).toEqual([]);
    expect(w.uids()).toEqual(["U"]);
    await w.tickAt(T0 + 72 * HOUR);
    await w.tickAt(T0 + 8 * DAY);
    expect(w.uids()).toEqual([]);
  });

  test("keeps a row exactly at the limit and deletes one 1 second older", async () => {
    const w = world();
    w.prompt("EDGE", T0 - DAY);
    w.prompt("OLD", T0 - DAY - SEC);
    w.uid("U1", T0 - 7 * DAY);
    w.uid("U2", T0 - 7 * DAY - SEC);
    await w.tickAt(T0);
    expect(w.prompts()).toEqual(["EDGE"]);
    expect(w.uids()).toEqual(["U1"]);
  });

  test("takes a changed retention at the next run", async () => {
    const w = world();
    w.prompt("C", T0 - 36 * HOUR);
    await w.tickAt(T0 - 30 * DAY);
    expect(w.jobs()).toBe(1);
    writeFileSync(
      w.configPath,
      JSON.stringify({ claude_model: MODEL, owner_prompt_retention_days: 2 }),
    );
    await w.tickAt(T0);
    expect(w.prompts()).toEqual(["C"]);
    await w.tickAt(T0 + 24 * HOUR);
    expect(w.prompts()).toEqual([]);
  });

  test("deletes nothing from events or messages", async () => {
    const w = world();
    w.prompt("A", T0 - 2 * DAY);
    w.uid("U3", T0 - 20 * DAY);
    for (const age of [30 * DAY, 20 * DAY, 2 * DAY]) {
      w.at(T0 - age, (s) => {
        s.appendEvent("probe.old", { age });
        s.addMessage({
          kind: "session-tell",
          type: "message",
          from: "tl:P",
          to: "em",
          text: `m${age}`,
          acked: true,
        });
      });
    }
    const seeded = w.at(T0, (s) => ({
      events: s.listEvents(),
      messages: s.messagesOf(["tl:P", "em"]),
    }));
    expect(seeded.messages).toHaveLength(3);
    await w.tickAt(T0);
    expect(w.jobs()).toBe(1);
    expect(w.prompts()).toEqual([]);
    const after = w.at(T0, (s) => ({
      events: s.listEvents(),
      messages: s.messagesOf(["tl:P", "em"]),
    }));
    expect(after.messages).toEqual(seeded.messages);
    expect(after.events.slice(0, seeded.events.length)).toEqual(seeded.events);
  });
});
