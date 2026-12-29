/** `devd gap resource merge|unmerge`: two names for one cause count as one in the gap step. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { currentBlockers } from "../../../src/core/gap.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gapStep } from "../../../src/tick/gap.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
/** 10:00 UTC: outside the default quiet hours. */
const T0 = Date.UTC(2026, 11, 8, 10, 0);
const KIND = "test-environment";

export function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const clock = new FakeClock(T0);
  const db = join(home, ".devd", "devd.db");
  const opened = Store.open(db, clock);
  if (!opened.ok) throw new Error("store");
  opened.value.insertSession({
    session_id: "eng1",
    name: "eng1",
    role: "engineer",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "eng1",
    cwd: "/w",
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret("s"),
  });
  opened.value.close();
  const { factory } = fakeFactory({ one: new FakeTracker([]) });
  const cli = async (argv: string[], env: Record<string, string> = {}) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out, err };
  };
  /** Runs `body` on a store opened on the same database. */
  const withStore = <T>(body: (s: Store) => T): T => {
    const o = Store.open(db, clock);
    if (!o.ok) throw new Error("store");
    try {
      return body(o.value);
    } finally {
      o.value.close();
    }
  };
  return { cli, clock, withStore };
}

const ENG = { DEVD_SESSION_ID: "eng1", DEVD_SESSION_SECRET: "s" };
const config: Config = { connections: {}, projects: {} };

async function listed(s: ReturnType<typeof setup>, kind: string, ...names: string[]) {
  for (const n of names) await s.cli(["gap", "resource", "add", kind, n]);
}

const need = (s: ReturnType<typeof setup>, card: string, resource: string, kind = KIND) =>
  s.cli([
    "owner-need",
    "add",
    card,
    `needs ${resource}`,
    "--env",
    "GAP_MERGE_KEY",
    "--kind",
    kind,
    "--resource",
    resource,
  ]);

describe("a merge of two names for one cause", () => {
  test("makes one gap of the cards filed under either name, and keeps the filed names", async () => {
    const s = setup();
    await listed(s, KIND, "proof-host", "staging-proof-host");
    expect((await need(s, "A-1", "proof-host")).code).toBe(0);
    expect((await need(s, "B-1", "staging-proof-host")).code).toBe(0);
    s.withStore((st) => gapStep(st, config, s.clock.now()));
    expect(s.withStore((st) => st.listGaps())).toEqual([]);

    const merged = await s.cli([
      "gap",
      "resource",
      "merge",
      KIND,
      "staging-proof-host",
      "proof-host",
    ]);
    expect(merged.code).toBe(0);
    s.clock.advance(HOUR);
    s.withStore((st) => gapStep(st, config, s.clock.now()));
    const gaps = s.withStore((st) => st.listGaps());
    expect(gaps.map((g) => [g.resource, [...g.cards].sort()])).toEqual([
      ["proof-host", ["A-1", "B-1"]],
    ]);
    const sent = s.withStore((st) => st.messagesOf(["em"]).filter((m) => m.from_addr === "tick"));
    expect(sent).toHaveLength(1);
    const filed = s.withStore((st) =>
      st.eventsOfKind("owner_need.added").map((e) => e.data.resource),
    );
    expect(filed).toEqual(["proof-host", "staging-proof-host"]);
  });
});

describe("refused merges and an unmerge", () => {
  test("each refusal exits non-zero and stores nothing", async () => {
    const s = setup();
    await listed(s, KIND, "proof-host", "staging-proof-host", "other-host", "third-host");
    await listed(s, "credential", "proof-key");
    const events = () => s.withStore((st) => st.eventsOfKind("gap.resource-merged").length);
    expect((await s.cli(["gap", "resource", "merge", KIND, "third-host", "other-host"])).code).toBe(
      0,
    );
    const refused: string[][] = [
      ["merge", KIND, "unlisted-host", "proof-host"],
      ["merge", KIND, "staging-proof-host", "third-host"],
      ["merge", "credential", "proof-key", "proof-host"],
      ["merge", KIND, "proof-host", "proof-host"],
      ["merge", KIND, "other-host", "proof-host"],
      ["merge", KIND, "third-host", "proof-host"],
    ];
    const before = events();
    for (const argv of refused) {
      const r = await s.cli(["gap", "resource", ...argv]);
      expect([argv, r.code]).toEqual([argv, 1]);
    }
    expect(events()).toBe(before);

    // A name with a reported gap row is refused.
    await need(s, "A-1", "proof-host");
    await need(s, "B-1", "proof-host");
    s.withStore((st) => gapStep(st, config, s.clock.now()));
    expect(s.withStore((st) => st.listGaps().map((g) => g.state))).toEqual(["reported"]);
    const live = await s.cli([
      "gap",
      "resource",
      "merge",
      KIND,
      "proof-host",
      "staging-proof-host",
    ]);
    expect(live.code).toBe(1);
    expect(events()).toBe(before);
  });

  test("an unmerge restores two keys and names who made it", async () => {
    const s = setup();
    await listed(s, KIND, "proof-host", "staging-proof-host");
    await need(s, "A-1", "proof-host");
    await need(s, "B-1", "staging-proof-host");
    await s.cli(["gap", "resource", "merge", KIND, "staging-proof-host", "proof-host"], ENG);
    expect(s.withStore((st) => [...currentBlockers(st).keys()])).toHaveLength(1);
    const r = await s.cli(["gap", "resource", "unmerge", KIND, "staging-proof-host"], ENG);
    expect(r.code).toBe(0);
    const keys = s.withStore((st) => currentBlockers(st));
    expect([...keys.values()].map((b) => b.map((x) => x.card))).toEqual([["A-1"], ["B-1"]]);
    const ev = s.withStore((st) => st.eventsOfKind("gap.resource-unmerged"));
    expect(ev.map((e) => e.data.by)).toEqual(["eng1"]);
    expect((await s.cli(["gap", "resource", "unmerge", KIND, "staging-proof-host"])).code).toBe(1);
  });
});

describe("a session named retro:*", () => {
  const RETRO = { DEVD_SESSION_ID: "retro1", DEVD_SESSION_SECRET: "s" };

  async function retroWorld() {
    const s = setup();
    s.withStore((st) =>
      st.insertSession({
        session_id: "retro1",
        // The gate reads the name only; the role column plays no part in it.
        name: "retro:2026-W50",
        role: "engineer",
        card_id: null,
        project: null,
        machine: "hq",
        runtime: "fake",
        handle: "retro1",
        cwd: "/w",
        status: "running",
        started_at: 1,
        secret_hash: hashSessionSecret("s"),
      }),
    );
    await listed(s, KIND, "proof-host", "staging-proof-host");
    return s;
  }
  const count = (s: ReturnType<typeof setup>) =>
    s.withStore((st) => [
      st.messagesOf(["em"]).length,
      st.eventsOfKind("gap.resource-added").length,
    ]);

  test("may merge, unmerge and list, and is refused any other command", async () => {
    const s = await retroWorld();
    const merge = await s.cli(
      ["gap", "resource", "merge", KIND, "staging-proof-host", "proof-host", "--reason", "same"],
      RETRO,
    );
    expect(merge.code).toBe(0);
    expect((await s.cli(["gap", "list"], RETRO)).code).toBe(0);
    const unmerge = await s.cli(["gap", "resource", "unmerge", KIND, "staging-proof-host"], RETRO);
    expect(unmerge.code).toBe(0);
    const events = s.withStore((st) => st.eventsOfKind("gap.resource-unmerged"));
    expect(events).toHaveLength(1);
    expect(events[0]?.data.by).toBe("retro1");

    const before = count(s);
    for (const argv of [
      ["tell", "owner", "hello"],
      ["card", "park", "A-1", "--reason", "x"],
      ["gap", "resource", "add", KIND, "x-host"],
    ]) {
      const r = await s.cli(argv, RETRO);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("a retro session runs only");
    }
    expect(count(s)).toEqual(before);
  });

  test("leaves `devd gap list` open to a session that is not retro", async () => {
    const s = await retroWorld();
    expect((await s.cli(["gap", "list"], ENG)).code).toBe(0);
  });
});
