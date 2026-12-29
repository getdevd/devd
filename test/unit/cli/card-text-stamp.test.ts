import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { recordEngineerRead } from "../../../src/tick/card-rev.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
};

function setup() {
  const fake = new FakeTracker([
    { id: "queued", name: "Queued" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-4", "Doing", "busy one", "old text");
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: { one: connection },
      projects: { p1: { repo: "/r/o/one", connection: "one" } },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(5_000);
  const { factory } = fakeFactory({ one: fake });
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY: "sekret", ...env },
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
  function withStore<T>(f: (s: Store) => T): T {
    const store = Store.open(dbPath, clock);
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return f(store.value);
    } finally {
      store.value.close();
    }
  }
  async function edit(text: string) {
    const file = join(home, "body.md");
    writeFileSync(file, text);
    const res = await cli(["edit", "A-4", "--body-file", file, "--project", "p1"]);
    expect(res.code).toBe(0);
  }
  function engineer(id: string, card: string, status: "running" | "gone" = "running") {
    withStore((s) =>
      s.insertSession({
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p1",
        machine: "m",
        runtime: "claude",
        handle: id,
        cwd: "/w",
        status,
        started_at: 1,
      }),
    );
  }
  const stamps = () =>
    withStore((s) => s.eventsOfKind("card.text-rev").map((e) => Number(e.data.rev)));
  const reads = () =>
    withStore((s) => s.eventsOfKind("card.text-read").map((e) => Number(e.data.rev)));
  const show = (session: string, ...more: string[]) =>
    cli(["show", "A-4", "--project", "p1", ...more], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: session,
    });
  return { edit, engineer, stamps, reads, show, withStore };
}

describe("a card edit stores a text revision stamp", () => {
  test("a changed text raises the stamp; the same text does not", async () => {
    const t = setup();
    await t.edit("new text");
    expect(t.stamps()).toEqual([1]);
    await t.edit("new text");
    expect(t.stamps()).toEqual([1]);
    await t.edit("newer text");
    expect(t.stamps()).toEqual([1, 2]);
  });

  test("text equal to the tracker's text before any saved copy is no change", async () => {
    const t = setup();
    await t.edit("old text");
    expect(t.stamps()).toEqual([]);
  });
});

describe("an Engineer that shows its card has read the current stamp", () => {
  test("show --body by the card's Engineer records the stamp", async () => {
    const t = setup();
    t.engineer("s-a4", "w_A-4");
    await t.edit("new text");
    expect((await t.show("s-a4", "--body")).code).toBe(0);
    expect(t.reads()).toEqual([1]);
  });

  test("show without --body, or by another card's Engineer, records none", async () => {
    const t = setup();
    t.engineer("s-a4", "w_A-4");
    t.engineer("s-a5", "w_A-5");
    await t.edit("new text");
    await t.show("s-a4");
    await t.show("s-a5", "--body");
    expect(t.reads()).toEqual([]);
  });

  test("show --body by a gone Engineer of the card records none", async () => {
    const t = setup();
    t.engineer("s-old", "w_A-4", "gone");
    await t.edit("new text");
    await t.show("s-old", "--body");
    expect(t.reads()).toEqual([]);
  });
});

describe("devd card show --body by the Engineer feeds the ship check", () => {
  test("a re-read clears the stale-card refusal and a later edit brings it back", async () => {
    const ship = await import("../../../src/ship/ship.ts");
    expect(ship.staleRead).toBeDefined();
    const t = setup();
    t.engineer("s-a4", "w_A-4");
    const text = (description: string) => ({ title: "busy one", description });
    t.withStore((s) => recordEngineerRead(s, "w_A-4", text("old text")));
    await t.edit("new text");
    expect(t.withStore((s) => ship.staleRead(s, "w_A-4", text("new text")).ok)).toBe(false);
    expect((await t.show("s-a4", "--body")).code).toBe(0);
    expect(t.withStore((s) => ship.staleRead(s, "w_A-4", text("new text")).ok)).toBe(true);
    await t.edit("newest text");
    expect(t.withStore((s) => ship.staleRead(s, "w_A-4", text("newest text")).ok)).toBe(false);
  });

  test("a show without --body refreshes the card but leaves the read snapshot", async () => {
    const ship = await import("../../../src/ship/ship.ts");
    expect(ship.staleRead).toBeDefined();
    const t = setup();
    t.engineer("s-a4", "w_A-4");
    const text = (description: string) => ({ title: "busy one", description });
    t.withStore((s) => recordEngineerRead(s, "w_A-4", text("old text")));
    await t.edit("new text");
    expect((await t.show("s-a4")).code).toBe(0);
    expect((await t.show("s-a4", "--json")).code).toBe(0);
    expect(t.withStore((s) => ship.staleRead(s, "w_A-4", text("new text")).ok)).toBe(false);
    expect((await t.show("s-a4", "--body")).code).toBe(0);
    expect(t.withStore((s) => ship.staleRead(s, "w_A-4", text("new text")).ok)).toBe(true);
  });
});
