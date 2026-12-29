/** A free slot with no ready card for 30 unbroken minutes is an `idle-slot` message to the EM. */

import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { devdHome } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { messagesOfKind } from "../../helpers/alarm-messages.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const ENG = "00000000-0000-4000-8000-0000000000e1";
const EM = "00000000-0000-4000-8000-0000000000b1";

const reply = (stdout: string): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
const busyEngineer = {
  card_id: "A-9",
  machine: "hq",
  state: "running",
  idle_s: 10,
  tool_running: true,
  attention: "none",
  unread_count: 0,
};
const never = (what: string) => () => {
  throw new Error(`never reaches ${what}`);
};

/** A store under a temporary HOME, 3 slots, one Engineer, the EM and 4 parked cards. */
function world(withReady: boolean) {
  const home = tempDir();
  const dir = devdHome({ HOME: home });
  expect(dir).toBe(join(home, ".devd"));
  mkdirSync(dir, { recursive: true });
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const row = (id: string, role: "engineer" | "em", card: string | null) =>
    store.insertSession({
      session_id: id,
      name: role === "em" ? "em" : `eng:${card}`,
      role,
      card_id: card,
      project: role === "em" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: START,
    });
  row(ENG, "engineer", "A-9");
  row(EM, "em", null);
  const card = (n: number, state: string) =>
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(`A-${n}`),
      title: "t",
      state_id: "s",
      state_name: state,
      url: "u",
      refreshed_at: START,
    });
  const reasons = ["not approved", "not approved", "no criteria", "no criteria"];
  for (const [i, reason] of reasons.entries()) {
    card(i + 1, "Todo");
    store.appendEvent("card.parked", {
      card: `A-${i + 1}`,
      project: "p",
      reason,
      by: "tl",
      until: null,
    });
  }
  if (withReady) card(5, "Todo");
  let reads = 0;
  // A pane that changes at each read is progress: the tick keeps the Engineer.
  class Quiet extends StubRunner {
    override async pane() {
      reads += 1;
      return ok(`working ${reads}`);
    }
    override async idle() {
      return ok(0);
    }
  }
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new Quiet(),
    lockDir: join(home, "locks"),
    rolesDir: join(home, "roles"),
  };
  /** Each message the tick sends, as its tell command. */
  const told: string[] = [];
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => reply(JSON.stringify({ rows: [busyEngineer] })),
        raiseCap: async () => reply(""),
        spawn: async () => reply(""),
        worker: {
          live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
          stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
        },
        tell: async (argv) => {
          told.push(argv.join("\n"));
          return reply("");
        },
      },
    },
  };
  const config = { machines: { hq: { slots: 3 } }, projects: { p: { repo: "/r/p" } } };
  /** The `idle-slot` messages the tick sent, each with its address and text. */
  const messages = () =>
    messagesOfKind(store, "audit-idle-slot").map((m) => ({
      text: `tell\n${m.to_addr}\n${m.text}`,
    }));
  /** The idle-slot findings the last audit pass recorded in its `audit.pass` event. */
  const recorded = () => {
    const pass = store.eventsOfKind("audit.pass").at(-1);
    const queued = z.object({ queued: z.record(z.string(), z.number()) }).safeParse(pass?.data);
    return queued.success ? (queued.data.queued["idle-slot"] ?? 0) : 0;
  };
  return {
    store,
    messages,
    recorded,
    ready: (on: boolean) => card(5, on ? "Todo" : "Backlog"),
    /** Runs one real tick pass at this minute. */
    at: async (minute: number) => {
      clock.advance(START + minute * MIN - clock.now());
      await tickPass(deps, config, life, main);
    },
  };
}

describe("idle slot", () => {
  test("store A: flagged only after 30 unbroken minutes, with the reasons", async () => {
    const w = world(false);
    for (const m of [0, 29]) {
      await w.at(m);
      expect(w.messages()).toEqual([]);
      expect(w.recorded()).toBe(0);
    }
    await w.at(31);
    expect(w.recorded()).toBe(1);
    expect(w.store.auditSent("idle-slot")).not.toBeNull();
    const sent = w.messages();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text.startsWith("tell\nem\n")).toBe(true);
    expect(sent[0]?.text).toContain("2 free slots");
    expect(sent[0]?.text).toContain("not approved (2)");
    expect(sent[0]?.text).toContain("no criteria (2)");
  });

  test("store B: a ready card restarts the wait", async () => {
    const w = world(false);
    for (const m of [0, 20]) {
      await w.at(m);
      expect(w.recorded()).toBe(0);
    }
    w.ready(true);
    await w.at(25);
    expect(w.recorded()).toBe(0);
    w.ready(false);
    for (const m of [26, 45]) {
      await w.at(m);
      expect(w.messages()).toEqual([]);
      expect(w.recorded()).toBe(0);
    }
    await w.at(57);
    expect(w.recorded()).toBe(1);
    expect(w.store.auditSent("idle-slot")).not.toBeNull();
    expect(w.messages()).toHaveLength(1);
  });

  test("store C: a ready card means no finding", async () => {
    const w = world(true);
    for (const m of [0, 29, 31]) {
      await w.at(m);
      expect(w.recorded()).toBe(0);
    }
    expect(w.store.auditSent("idle-slot")).toBeNull();
    expect(w.messages()).toEqual([]);
  });
});
