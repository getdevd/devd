import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { FinishCtx } from "../../../src/tick/done.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { applyStageProjections } from "../../../src/trackers/stage.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const KEY = "sentinel-linear-key";
const COMMIT = "a".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CRITERIA = (verdicts: readonly ("PASS" | "FAIL")[]) =>
  JSON.stringify(verdicts.map((verdict, i) => ({ n: i + 1, verdict, evidence: "e" })));

type KeyFile = "good" | "missing" | "empty" | "unset";
const BAD_KEY_FILES: readonly KeyFile[] = ["missing", "empty", "unset"];

function world(keyFile: KeyFile = "good", em?: Config["em"], tell?: FinishCtx["tell"]) {
  const dir = tempDir();
  const path = join(dir, "linear.key");
  if (keyFile === "good") writeFileSync(path, `${KEY}\n`);
  if (keyFile === "empty") writeFileSync(path, "\n");
  const config: Config = {
    em,
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    ...(keyFile === "unset" ? {} : { linear: { key_file: path } }),
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory, built } = fakeFactory({ c: fake });
  const ctx: FinishCtx = {
    ...(tell === undefined ? {} : { tell }),
    config,
    env: { HOME: dir },
    tracker: factory,
    store,
    failed: false,
    tally: newTally(),
  };
  const land = (card: string, verdicts: readonly ("PASS" | "FAIL")[] | null) => {
    store.appendEvent("card.landed", { card, connection: "c" });
    store.recordLanding(CardId.parse(card), COMMIT);
    if (verdicts === null) return;
    store.recordPmvVerdict(
      {
        card_id: CardId.parse(card),
        commit_sha: COMMIT,
        verdict: verdicts.every((v) => v === "PASS") ? "PASS" : "FAIL",
        criteria: CRITERIA(verdicts),
      },
      {
        input_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 0,
      },
    );
  };
  /** The poll's projection pass: sends the stage the tracker lacks. */
  const project = () =>
    applyStageProjections({
      store,
      clock,
      logger: { log: () => {} },
      config,
      env: { HOME: dir, K: "k" },
      factory,
    });
  const errors = () => store.eventsOfKind("tick.error").map((e) => String(e.data.error));
  // Loaded inside the test and asserted, so a base without the rule fails by assertion.
  const run = async () => {
    const mod = await import("../../../src/tick/done.ts").catch(() => null);
    expect(mod?.finishLanded).toBeDefined();
    await mod?.finishLanded(ctx, clock, "p");
  };
  return { fake, built, store, land, run, project, errors, clock };
}

const writes = (fake: FakeTracker) =>
  fake.calls.filter((c) => c.op === "setState" || c.op === "comment");

describe("finishLanded", () => {
  test("routes landed notices to the project TL or an eligible EM", async () => {
    async function route(projects: string[] | undefined, owner: boolean) {
      const recipients: string[] = [];
      const w = world("good", { projects }, async (args) => {
        recipients.push(args[1] ?? "");
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      try {
        if (owner)
          w.store.insertSession({
            session_id: "tl-1",
            name: "tl:p",
            role: "tl",
            card_id: null,
            project: "p",
            machine: "local",
            runtime: "claude",
            handle: "h",
            cwd: "/r",
            status: "running",
            started_at: NOW,
          });
        w.fake.put("A-1", "In Review");
        w.land("A-1", ["PASS"]);
        await w.run();
        await w.run();
        expect(w.store.eventsOfKind("card.finished")).toHaveLength(1);
        return recipients;
      } finally {
        w.store.close();
      }
    }

    expect(await route(["other"], false)).toEqual([]);
    expect(await route(["p"], true)).toEqual(["tl:p"]);
    expect(await route(["p"], false)).toEqual(["em"]);
    expect(await route(undefined, false)).toEqual(["em"]);
  });

  test("a landed card with a PASS check goes to Done with one closeout; a second run changes nothing", async () => {
    const w = world();
    w.fake.put("A-1", "In Review", "Add the thing", "## Goal\n\nMake the thing work.\n");
    w.land("A-1", ["PASS", "PASS"]);
    await w.run();
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Done");
    expect(w.fake.comments).toHaveLength(1);
    const body = w.fake.comments[0]?.body ?? "";
    for (const part of ["What:", "Why: Make the thing work.", "How:", "Next:"])
      expect(body).toContain(part);
    const before = w.fake.calls.length;
    await w.run();
    expect(w.fake.calls.length).toBe(before);
    expect(w.fake.comments).toHaveLength(1);
    expect(w.errors()).toEqual([]);
  });

  test("the Next of the closeout lists the card's follow-ups", async () => {
    const w = world();
    w.fake.put("A-1", "In Review", "Add the thing", "## Goal\n\nMake the thing work.\n");
    w.land("A-1", ["PASS"]);
    w.store.addFollowup("c", "A-1", "cover the retry path.");
    w.store.addFollowup("c", "A-1", "rename the flag");
    await w.run();
    expect(w.fake.comments[0]?.body).toContain("Next: cover the retry path; rename the flag.");
  });

  test("a landing older than the closeout notice limit is still finished", async () => {
    const w = world();
    w.fake.put("A-1", "In Review");
    w.land("A-1", ["PASS"]);
    w.clock.advance(30 * 86_400_000);
    await w.run();
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Done");
  });

  test("a closeout the Engineer already posted is not posted again", async () => {
    const w = world();
    w.fake.put("A-1", "Done");
    w.land("A-1", ["PASS"]);
    expect(w.store.claimCloseout("A-1", "c")).toBe("claimed");
    await w.run();
    expect(writes(w.fake)).toEqual([]);
  });

  test("a card that lands again gets a closeout for the new landing", async () => {
    const w = world();
    w.fake.put("A-1", "In Review");
    w.land("A-1", ["PASS"]);
    await w.run();
    const first = writes(w.fake).length;
    expect(first).toBeGreaterThan(0);
    w.land("A-1", ["PASS"]);
    await w.run();
    expect(w.store.claimCloseout("A-1", "c")).toBe("already");
    expect(w.fake.comments).toHaveLength(2);
  });

  test("the tick does not post again when the Engineer posted the closeout of the second landing", async () => {
    const w = world();
    w.fake.put("A-1", "In Review");
    w.land("A-1", ["PASS"]);
    await w.run();
    w.land("A-1", ["PASS"]);
    expect(w.store.claimCloseout("A-1", "c", "Engineer text")).toBe("claimed");
    w.fake.comments.push({ id: "A-1", body: "Engineer text" });
    w.store.markCloseoutPosted("A-1", "c");
    await w.run();
    expect(w.fake.comments).toHaveLength(2);
    expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
  });

  test("a failed, open or waived criterion", async () => {
    const w = world();
    w.fake.put("A-1", "In Review");
    w.fake.put("A-2", "In Review");
    w.fake.put("A-3", "In Review");
    w.land("A-1", ["PASS", "FAIL"]);
    w.land("A-2", null);
    w.land("A-3", ["FAIL"]);
    w.store.appendEvent("pmv.waived", {
      card: "A-3",
      commit: COMMIT,
      criterion: 1,
      reason: "no environment is configured for it",
      by: "tl",
    });
    await w.run();
    expect(w.fake.cards.get("A-1")?.state.name).toBe("In Review");
    expect(w.fake.cards.get("A-2")?.state.name).toBe("In Review");
    expect(w.fake.cards.get("A-3")?.state.name).toBe("Done");
    expect(w.fake.calls.some((c) => c.op === "setState" && c.id !== "A-3")).toBe(false);
    expect(w.fake.comments.map((c) => c.id)).toEqual(["A-3"]);
  });

  test("a card that never landed is left alone", async () => {
    const w = world();
    w.fake.put("A-1", "In Review");
    await w.run();
    expect(w.fake.calls).toEqual([]);
  });

  test("a failed move is recorded and tried again; the closeout is posted once", async () => {
    const w = world();
    w.fake.put("A-1", "In Review");
    w.land("A-1", ["PASS"]);
    w.fake.failOps.add("setState");
    await w.run();
    expect(w.errors()).toHaveLength(1);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("In Review");
    expect(w.fake.comments).toHaveLength(1);
    w.fake.failOps.clear();
    await w.run();
    await w.project();
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Done");
    expect(w.fake.comments).toHaveLength(1);
  });
});

describe("finishLanded key file", () => {
  test("the key comes from linear.key_file", async () => {
    const w = world();
    w.fake.put("A-1", "In Review");
    w.land("A-1", ["PASS"]);
    await w.run();
    expect(w.built.map((b) => b.apiKey)).toEqual([KEY]);
  });

  for (const kind of BAD_KEY_FILES) {
    test(`a ${kind} key file gives one clear error and no tracker call`, async () => {
      const w = world(kind);
      w.fake.put("A-1", "In Review");
      w.land("A-1", ["PASS"]);
      await w.run();
      expect(w.built).toEqual([]);
      expect(w.fake.calls).toEqual([]);
      const errors = w.errors();
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("linear.key_file");
      expect(errors.join("")).not.toContain(KEY);
    });
  }
});
