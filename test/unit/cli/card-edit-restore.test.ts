import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState, VALID_CARD_TEXT } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "DEVD_TEST_KEY",
  states: {
    ready: "Queued",
    in_progress: "Doing",
    in_review: "Checking",
    done: "Done",
    backlog: "Parked",
  },
};
const config: Config = {
  connections: { one: { ...connection } },
  projects: { p1: { repo: "/r/o/one", connection: "one" } },
};
const TEXT_ONE = VALID_CARD_TEXT.replace("Do it.", "Do it first.");
const TEXT_TWO = VALID_CARD_TEXT.replace("Do it.", "Do it second.");

function setup() {
  const fake = new FakeTracker([
    { id: "parked", name: "Parked", type: "backlog" },
    { id: "queued", name: "Queued" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", "Parked", "backlog one", "old text");
  fake.put("A-2", "Queued", "ready one", "old text");
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const body = join(home, "body.md");
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(5_000);
  const { factory } = fakeFactory({ one: fake });
  const env = { HOME: home, DEVD_TEST_KEY: "sekret" };
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env,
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
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main(["card", ...argv], deps);
    return { code, out, err };
  }
  const edit = (id: string, text: string) => {
    writeFileSync(body, text);
    return cli(["edit", id, "--body-file", body, "--project", "p1"]);
  };
  function withStore<T>(f: (s: Store) => T): T {
    const store = Store.open(dbPath, clock);
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return f(store.value);
    } finally {
      store.value.close();
    }
  }
  /** A spec verdict for the current stored text of the card, as a review leaves it. */
  const verdict = (id: string, v: "PASS" | "FAIL", text?: string) =>
    withStore((s) => seedSpecState(s, `w_${id}`, v, text));
  /** What the review command and the tick both call once a review has passed. */
  async function restore(id: string): Promise<boolean> {
    const open = openConnection(config, "p1", env, factory);
    if (!open.ok) throw new Error(open.error.kind);
    const mod = await import("../../../src/trackers/edit-restore.ts").catch(() => null);
    expect(mod?.restoreEditedCard).toBeDefined();
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      const done = await mod?.restoreEditedCard(
        { store: opened.value, clock },
        open.value,
        config,
        "p1",
        `w_${id}`,
      );
      return done?.moved ?? false;
    } finally {
      opened.value.close();
    }
  }
  /** An owner need holds the card, as a park does. */
  const hold = (id: string) =>
    withStore((s) =>
      addOwnerNeed(s, {
        card: `w_${id}`,
        what: "a key",
        env: null,
        machine: "hq",
        project: "p1",
        by: "eng",
      }),
    );
  const state = (id: string) => fake.cards.get(id)?.state.name;
  const stage = (id: string) => withStore((s) => s.cardStage(`w_${id}`));
  return { fake, cli, edit, verdict, restore, hold, state, stage };
}

describe("a card that an edit sent to Backlog", () => {
  test("is Todo again after a PASS of the stored text", async () => {
    const t = setup();
    expect((await t.edit("A-2", TEXT_ONE)).code).toBe(0);
    expect(t.state("A-2")).toBe("Parked");
    expect(t.stage("A-2")).toBe("backlog");
    expect(await t.restore("A-2")).toBe(false);
    expect(t.state("A-2")).toBe("Parked");
    t.verdict("A-2", "PASS");
    expect(await t.restore("A-2")).toBe(true);
    expect(t.state("A-2")).toBe("Queued");
    expect(t.stage("A-2")).toBe("todo");
  });

  test("stays in Backlog after a FAIL", async () => {
    const t = setup();
    await t.edit("A-2", TEXT_ONE);
    t.verdict("A-2", "FAIL");
    expect(await t.restore("A-2")).toBe(false);
    expect(t.state("A-2")).toBe("Parked");
  });

  test("a card that was in Backlog before the edit stays there after a PASS", async () => {
    const t = setup();
    await t.edit("A-1", TEXT_ONE);
    t.verdict("A-1", "PASS");
    expect(await t.restore("A-1")).toBe(false);
    expect(t.state("A-1")).toBe("Parked");
  });

  test("a park keeps it in Backlog after a PASS", async () => {
    const t = setup();
    await t.edit("A-2", TEXT_ONE);
    const parked = await t.cli(["park", "A-2", "--reason", "wait", "--project", "p1"]);
    expect(parked.code).toBe(0);
    t.verdict("A-2", "PASS");
    expect(await t.restore("A-2")).toBe(false);
    expect(t.state("A-2")).toBe("Parked");
  });

  test("a hold keeps it in Backlog after a PASS", async () => {
    const t = setup();
    await t.edit("A-2", TEXT_ONE);
    t.hold("A-2");
    t.verdict("A-2", "PASS");
    expect(await t.restore("A-2")).toBe(false);
    expect(t.state("A-2")).toBe("Parked");
    expect(t.stage("A-2")).toBe("backlog");
  });

  test("a later move to Backlog by a person voids the restore", async () => {
    const t = setup();
    await t.edit("A-2", TEXT_ONE);
    const moved = await t.cli(["move", "A-2", "backlog", "--project", "p1"]);
    expect(moved.code).toBe(0);
    t.verdict("A-2", "PASS");
    expect(await t.restore("A-2")).toBe(false);
    expect(t.state("A-2")).toBe("Parked");
  });

  test("a PASS of the text of an earlier edit does not restore it", async () => {
    const t = setup();
    await t.edit("A-2", TEXT_ONE);
    t.verdict("A-2", "PASS");
    await t.edit("A-2", TEXT_TWO);
    expect(await t.restore("A-2")).toBe(false);
    expect(t.state("A-2")).toBe("Parked");
    t.verdict("A-2", "PASS");
    expect(await t.restore("A-2")).toBe(true);
    expect(t.state("A-2")).toBe("Queued");
  });

  test("keeps its record when the stored text could not be read back", async () => {
    const t = setup();
    // Only the read right after the update fails; the move to Backlog reads the card again.
    const read = t.fake.card.bind(t.fake);
    let failNext = false;
    t.fake.card = async (id) => {
      if (!failNext) return read(id);
      failNext = false;
      return err({ kind: "request-failed", detail: "the fake tracker is down" });
    };
    t.fake.rewrite = (text) => {
      failNext = true;
      return text;
    };
    const res = await t.edit("A-2", TEXT_ONE);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("could not be read back");
    expect(t.state("A-2")).toBe("Parked");
    t.fake.rewrite = (text) => text;
    // The review saves the tracker text it reviews, as the refresh does, then passes it.
    t.verdict("A-2", "PASS", TEXT_ONE);
    expect(await t.restore("A-2")).toBe(true);
    expect(t.state("A-2")).toBe("Queued");
  });
});
