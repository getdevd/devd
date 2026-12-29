import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { groomPass } from "../../../src/tick/groom.ts";
import {
  editRefusal,
  GROOM_MAX_AGE_MS,
  type GroomReview,
  type GroomSeams,
  groomCardBudget,
  readGroom,
  sha256,
  type WriterInput,
  writeGroom,
} from "../../../src/tick/groom-state.ts";
import { runGroomUnit } from "../../../src/tick/groom-unit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeUnits, quiet } from "../../helpers/groom-units.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { seedSpecState, specPass } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
/** One tick's worth of groom work; see `quiet`. */
const settle = (ctx: SlotCtx, project: string): Promise<number> =>
  quiet(ctx, () => groomPass(ctx, project), project);

const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];

const CARD = [
  "## What",
  "",
  "Do the thing.",
  "",
  "## Decided",
  "",
  "D1 | scope: src | topic: when | reason: it runs on a tick.",
  "",
  "## Open decisions",
  "",
  "none",
  "",
  "## Acceptance criteria",
  "",
  "C1 | kind: unit | assert: The thing is done.",
  "C2 | kind: unit | assert: The other thing is done.",
  "",
].join("\n");

type Calls = { review: string[]; classify: string[]; write: WriterInput[] };

type Script = {
  reviews: GroomReview[] | ((card: string, text: string) => GroomReview | Promise<GroomReview>);
  classify?: { twoGoals: boolean; goalQuestion: boolean } | "error";
  write?: (input: WriterInput, n: number) => { title: string; text: string } | "error";
  files?: Record<string, string>;
  /** Runs when a review is asked for, before it answers. */
  onReview?: (card: string) => void;
  /** False: a PASS leaves no stored pass, as a review stored under another key does. */
  storePass?: boolean;
};

function world(opts: { floor?: number; withLead?: boolean } = {}) {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" }, q: { repo: "/q", connection: "c" } },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 6, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/r"] } },
    },
    tick: { ready_floor: opts.floor ?? 2 },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  if (opts.withLead !== false) {
    for (const project of ["p", "q"])
      store.insertSession({
        session_id: `id-${project}`,
        name: `tl:${project}`,
        role: "tl",
        card_id: null,
        project,
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/r",
        status: "running",
        started_at: 1,
      });
  }
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  const told: string[][] = [];
  const calls: Calls = { review: [], classify: [], write: [] };
  const script: Script = { reviews: [] };
  let n = 0;
  const seams: GroomSeams = {
    review: async (card) => {
      calls.review.push(card);
      script.onReview?.(card);
      const text = fake.descriptions.get(card) ?? "";
      const result = await (async (): Promise<GroomReview> => {
        if (typeof script.reviews === "function") return await script.reviews(card, text);
        const next = script.reviews.shift();
        if (next === undefined) throw new Error("no review scripted");
        return next.kind === "PASS" || next.kind === "FAIL"
          ? { ...next, sha: next.sha === "" ? sha256(text) : next.sha }
          : next;
      })();
      // The real review stores its PASS on the text it read, which admission reads.
      if (result.kind === "PASS" && script.storePass !== false) specPass(store, card, text);
      return result;
    },
    classify: async (findings) => {
      calls.classify.push(findings);
      const c = script.classify ?? { twoGoals: false, goalQuestion: false };
      return c === "error" ? { ok: false, reason: "classifier down" } : { ok: true, ...c };
    },
    write: async (input) => {
      calls.write.push(input);
      const out = script.write?.(input, ++n) ?? "error";
      return out === "error"
        ? { ok: false, reason: "writer down" }
        : { ok: true, title: out.title, text: out.text };
    },
    readFile: async (_p, path) => script.files?.[path] ?? null,
  };
  const units = fakeUnits((dir) => runGroomUnit(dir, seams));
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    groom: seams,
    groomUnits: units,
    tell: async (argv: readonly string[]) => {
      told.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const put = (
    id: string,
    state: string,
    text = CARD,
    extra: Parameters<FakeTracker["put"]>[4] = {},
  ) =>
    fake.put(id, state, `card ${id}`, text, {
      projectId: "P1",
      milestone: "M1",
      milestoneOrder: 1,
      rank: 1,
      ...extra,
    });
  return { ctx, store, fake, told, clock, calls, script, put, seams, config, units };
}

/** Changes the stored text of a card, as an edit by someone else does. */
const setText = async (fake: FakeTracker, card: string, text: string) => {
  await fake.updateCard(LinearId.parse(card), { description: text });
};

const PASS: GroomReview = { kind: "PASS", round: 1, findings: "VERDICT: PASS", sha: "" };
const FAIL = (findings: string): GroomReview => ({ kind: "FAIL", round: 1, findings, sha: "" });
const exits = (store: Store) => store.eventsOfKind("groom.exit");

describe("which card the groom picks", () => {
  test("a long backlog does not use the read quota: only the cards up to the first eligible one are read", async () => {
    const w = world();
    for (let i = 1; i <= 40; i++) w.put(`A-${i}`, "Backlog", CARD, { priority: 2, createdAt: i });
    w.script.reviews = [PASS];
    const before = w.fake.calls.filter((c) => c.op === "card").length;
    await settle(w.ctx, "p");
    const reads = w.fake.calls.filter((c) => c.op === "card").length - before;
    expect(w.calls.review).toEqual(["A-1"]);
    expect(reads).toBeLessThan(10);
  });

  test("it picks the first eligible card of the current milestone in the order of rank.keys", async () => {
    const w = world();
    w.put("A-1", "Backlog", CARD, { priority: 4, createdAt: 1 });
    w.put("A-2", "Backlog", CARD, { priority: 2, createdAt: 2 });
    w.put("A-3", "Backlog", CARD, { priority: 1, createdAt: 3, blockedByCards: ["A-50"] });
    w.put("A-50", "Backlog", CARD, { priority: 3 });
    w.put("A-4", "Backlog", CARD, {
      priority: 1,
      createdAt: 4,
      milestone: "M2",
      milestoneOrder: 2,
    });
    w.put("A-5", "Backlog", `# Hold\n\n${CARD}`.replace("# Hold", "## Hold"), {
      priority: 1,
      createdAt: 5,
    });
    w.put("A-6", "Backlog", CARD, { priority: 1, createdAt: 6 });
    w.store.appendEvent("card.parked", {
      card: "A-6",
      project: "p",
      reason: "wait",
      by: "tl",
      until: null,
    });
    w.script.reviews = [PASS];
    await settle(w.ctx, "p");
    // A-3 waits on A-50, A-4 is a later milestone, A-5 holds, A-6 is parked: A-2 outranks A-1.
    // A-50 has priority 3 and is eligible, but A-2 has priority 2.
    expect(w.calls.review).toEqual(["A-2"]);
  });

  test("a Hold heading is skipped; a failed review of the current text is corrected first", async () => {
    const w = world();
    w.put("A-1", "Backlog", CARD, { priority: 1 });
    w.put("A-2", "Backlog", `## Hold\n\n${CARD}`, { priority: 1 });
    w.put("A-3", "Backlog", CARD, { priority: 3 });
    w.store.addSpecReview({
      card_id: "A-1",
      round: 1,
      verdict: "FAIL",
      reply: "x",
      draft_sha256: sha256(CARD),
      draft: null,
    });
    seedSpecState(w.store, "A-1", "FAIL", CARD, "card A-1");
    w.script.reviews = [PASS];
    await settle(w.ctx, "p");
    expect(w.calls.write.map((c) => c.title)).toEqual(["card A-1"]);
  });

  test("a card the lead was named an hour ago is picked when it ranks first", async () => {
    const w = world();
    w.put("A-1", "Backlog", CARD, { priority: 1 });
    w.put("A-2", "Backlog", CARD, { priority: 3 });
    w.store.appendEvent("tick.act", {
      key: "readylow:p",
      action: "tlwake",
      batch: "A-1",
      attempt: 1,
      at: NOW - 60 * 60_000,
    });
    w.script.reviews = [PASS];
    await settle(w.ctx, "p");
    expect(w.calls.review).toEqual(["A-1"]);
  });

  test("a different rank.keys changes the pick", async () => {
    const w = world();
    w.ctx.config.rank = { keys: ["age"] };
    w.put("A-1", "Backlog", CARD, { priority: 4, createdAt: 1 });
    w.put("A-2", "Backlog", CARD, { priority: 1, createdAt: 2 });
    w.script.reviews = [PASS];
    await settle(w.ctx, "p");
    expect(w.calls.review).toEqual(["A-1"]);
  });
});

describe("when the groom runs", () => {
  test("it runs below the floor with no lead, no messaging function and zero slots", async () => {
    const w = world({ withLead: false });
    const ctx: SlotCtx = {
      ...w.ctx,
      tell: async () => {
        throw new Error("the groom sends no message through the tell function");
      },
      config: { ...w.ctx.config, machines: { hq: { slots: 0 } } },
    };
    w.put("A-1", "Backlog");
    w.script.reviews = [PASS];
    await settle(ctx, "p");
    expect(w.calls.review).toEqual(["A-1"]);
  });

  test("it does nothing at the floor, with floor 0, or while a groom runs", async () => {
    const at = world({ floor: 1 });
    at.put("R-1", "Todo");
    at.put("A-1", "Backlog");
    await settle(at.ctx, "p");
    expect(at.calls.review).toEqual([]);

    const zero = world({ floor: 0 });
    zero.put("A-1", "Backlog");
    await settle(zero.ctx, "p");
    expect(zero.calls.review).toEqual([]);
  });

  test("two projects groom independently; one project never runs two at once", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [{ kind: "error", reason: "down" }];
    await settle(w.ctx, "p");
    expect(readGroom(w.store, "p")?.status).toBe("open");
    // A later tick resumes the stored groom; no second card starts.
    w.put("A-2", "Backlog", CARD, { priority: 1 });
    w.script.reviews = [PASS];
    await settle(w.ctx, "p");
    expect(w.calls.review).toEqual(["A-1", "A-1"]);
    expect(readGroom(w.store, "q")).toBeNull();
  });

  test("no ready-low wake is sent while a groom is stored or after its exit record", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [{ kind: "error", reason: "down" }];
    await settle(w.ctx, "p");
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toEqual([]);
    w.script.reviews = [FAIL("- [high] the card has two goals")];
    w.script.classify = { twoGoals: true, goalQuestion: false };
    await settle(w.ctx, "p");
    expect(exits(w.store)).toHaveLength(1);
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toEqual([]);
  });
});

describe("a PASS", () => {
  test("moves the card to Todo with no writer call", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [PASS];
    await settle(w.ctx, "p");
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Todo");
    expect(w.calls.write).toEqual([]);
    expect(w.store.eventsOfKind("groom.spend")).toHaveLength(1);
  });

  test("a text change between the check and the move stops the move; the card is reviewed again", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    let first = true;
    w.script.reviews = async (card, text) => {
      if (first) {
        first = false;
        // The text changes after the review, before the move.
        await setText(
          w.fake,
          card,
          `${text}
## Notes

More.
`,
        );
      }
      return { ...PASS, sha: sha256(text) };
    };
    await settle(w.ctx, "p");
    expect(w.calls.review).toEqual(["A-1", "A-1"]);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Todo");
  });
});

describe("the move is conditional on the reviewed text", () => {
  test("an edit during the status write puts the card back and it is reviewed again", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    const real = w.fake.setState.bind(w.fake);
    let edits = 0;
    w.fake.setState = async (id, stateId) => {
      if (edits++ === 0)
        await setText(w.fake, id, `${CARD}\nC3 | kind: unit | assert: Edited meanwhile.\n`);
      return real(id, stateId);
    };
    w.script.reviews = (_c, text) => ({ ...PASS, sha: sha256(text) });
    await settle(w.ctx, "p");
    expect(w.calls.review).toEqual(["A-1", "A-1"]);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Todo");
  });
});

describe("the move is conditional on the stage of the card", () => {
  test("a card started after the guard read stays where it is and the groom closes quietly", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = (_c, text) => ({ ...PASS, sha: sha256(text) });
    const read = w.fake.card.bind(w.fake);
    let reads = 0;
    let reviewed = false;
    w.script.onReview = () => {
      reviewed = true;
    };
    w.fake.card = async (id) => {
      const got = await read(id);
      // After the review: read 1 is the promote read, read 2 is the guard's read.
      if (reviewed && ++reads === 2)
        w.store.setCardStage("A-1", w.store.cardStage("A-1"), "in_progress", "engineer", {
          connection: "c",
        });
      return got;
    };
    await settle(w.ctx, "p");
    expect(w.store.cardStage("A-1")).toBe("in_progress");
    expect(w.store.eventsOfKind("card.moved").filter((e) => e.data.cause === "groom")).toEqual([]);
    const g = readGroom(w.store, "p");
    expect(g?.status).toBe("closed");
    expect(g?.failures).toBe(0);
    expect(g?.changes).toBe(0);
    expect(w.store.messagesSince(0)).toEqual([]);
  });

  test("a card still in Backlog moves to Todo once", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = (_c, text) => ({ ...PASS, sha: sha256(text) });
    await settle(w.ctx, "p");
    await settle(w.ctx, "p");
    expect(w.store.cardStage("A-1")).toBe("todo");
    expect(w.store.eventsOfKind("card.moved").filter((e) => e.data.cause === "groom")).toHaveLength(
      1,
    );
  });
});

describe("a FAIL", () => {
  test("calls the writer once with exactly the card text, the findings and the cited files", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    const findings = "- [high] `src/a.ts` has no such function";
    w.script.files = { "src/a.ts": "export const a = 1;\n" };
    w.script.reviews = [FAIL(findings), PASS];
    w.script.write = (input) => ({
      title: input.title,
      text: `${input.text}\nC3 | kind: unit | assert: Third.\n`,
    });
    await settle(w.ctx, "p");
    expect(w.calls.write).toEqual([
      {
        title: "card A-1",
        text: CARD,
        findings,
        files: [{ path: "src/a.ts", text: "export const a = 1;\n" }],
      },
    ]);
    expect(w.fake.descriptions.get("A-1")).toContain("C3 | kind: unit | assert: Third.");
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Todo");
    expect(w.calls.review).toHaveLength(2);
  });

  test("a card with its goal under ## Goal is rewritten, saved, reviewed again and moved", async () => {
    const w = world();
    const goalCard = CARD.replace("## What", "## Goal");
    w.put("A-1", "Backlog", goalCard);
    w.script.reviews = [FAIL("- [high] criterion 2 has no proof class tag"), PASS];
    w.script.write = (input) => ({
      title: input.title,
      text: input.text.replace(
        "C2 | kind: unit | assert: The other thing",
        "C2 | kind: unit | assert: The other thing, checked,",
      ),
    });
    await settle(w.ctx, "p");
    expect(w.calls.write).toHaveLength(1);
    expect(w.fake.descriptions.get("A-1")).toContain("The other thing, checked,");
    expect(w.fake.descriptions.get("A-1")).toContain("## Goal");
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Todo");
    expect(exits(w.store)).toHaveLength(0);
  });
});

describe("output checks", () => {
  const before = { title: "Old title", text: CARD };
  const edit = (text: string, title = "Old title") => ({ title, text });

  test("a card whose goal is under ## Goal is a card text; its goal is protected the same way", () => {
    const goalCard = CARD.replace("## What", "## Goal");
    const b = { title: "Old title", text: goalCard };
    const fixed = goalCard.replace("The other thing is done.", "The other thing is done exactly.");
    expect(editRefusal(b, edit(fixed), "criterion 2 is vague")).toBeNull();
    const regoal = goalCard.replace("Do the thing.", "Do another.");
    expect(editRefusal(b, edit(regoal), "x")).toContain("goal");
    expect(editRefusal(b, edit(regoal), "the goal `Do the thing.` is vague")).toBeNull();
    expect(editRefusal(b, edit(goalCard.replace("## Goal", "## Intro")), "x")).toContain(
      "not a card text",
    );
  });

  test("a changed title, goal, D line or removed criterion is discarded unless a finding names it", () => {
    expect(editRefusal(before, edit(CARD, "New title"), "x")).toContain("title");
    expect(
      editRefusal(before, edit(CARD, "New title"), "the title `Old title` is wrong"),
    ).toBeNull();
    expect(editRefusal(before, edit(CARD.replace("Do the thing.", "Do another.")), "x")).toContain(
      "goal",
    );
    expect(
      editRefusal(
        before,
        edit(CARD.replace("Do the thing.", "Do another.")),
        "the goal `Do the thing.` is vague",
      ),
    ).toBeNull();
    expect(editRefusal(before, edit(CARD.replace("it runs on a tick", "it runs")), "x")).toContain(
      "D1",
    );
    expect(
      editRefusal(before, edit(CARD.replace("it runs on a tick", "it runs")), "D1 is wrong"),
    ).toBeNull();
    const removed = CARD.replace("C2 | kind: unit | assert: The other thing is done.\n", "");
    expect(editRefusal(before, edit(removed), "x")).toContain("criterion");
    expect(editRefusal(before, edit(removed), "criterion 2 is wrong")).toBeNull();
  });

  test("a replaced criterion needs a finding too; the word goal alone excuses nothing; a quoted D line is allowed", () => {
    const swapped = CARD.replace(
      "C2 | kind: unit | assert: The other thing is done.",
      "C2 | kind: unit | assert: Something unrelated.",
    );
    expect(editRefusal(before, edit(swapped), "criterion 1 is vague")).toContain("criterion 2");
    expect(editRefusal(before, edit(swapped), "criterion 2 is vague")).toBeNull();
    const regoal = CARD.replace("Do the thing.", "Do another.");
    expect(editRefusal(before, edit(regoal), "the goal of the card is unclear")).toContain("goal");
    expect(editRefusal(before, edit(regoal), "the goal `Do the thing.` is unclear")).toBeNull();
    const reD = CARD.replace("it runs on a tick", "it runs");
    expect(
      editRefusal(before, edit(reD), "the line `D1 | scope: src | topic: when` is wrong"),
    ).toBeNull();
  });

  test("text over the budget and output that is not a card are discarded", () => {
    const big = `${CARD}\n## Notes\n\n${"x".repeat(groomCardBudget(CARD.length))}`;
    expect(editRefusal(before, edit(big), "the goal `Do the thing.` is wrong")).toContain("size");
    expect(editRefusal(before, edit("no card here"), "x")).toContain("not a card");
    expect(editRefusal(before, edit(""), "x")).toContain("empty");
  });

  test("three discarded edits leave the text unchanged and end in exit (c)", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [FAIL("- [high] vague")];
    w.script.write = () => ({ title: "card A-1", text: "not a card" });
    await settle(w.ctx, "p");
    expect(w.calls.write).toHaveLength(3);
    expect(w.fake.descriptions.get("A-1")).toBe(CARD);
    expect(exits(w.store)).toHaveLength(1);
    expect(exits(w.store)[0]?.data.exit).toBe("spec-cap");
  });
});

describe("exits and failures", () => {
  test("three writer rounds that fail review give one record to the TL and nothing on later ticks", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = (_c, text) => ({ ...FAIL("- [high] still vague"), sha: sha256(text) });
    w.script.write = (input, n) => ({
      title: input.title,
      text: `${input.text}\nC3 | kind: unit | assert: Round ${n}.\n`,
    });
    await settle(w.ctx, "p");
    expect(w.calls.write).toHaveLength(3);
    expect(exits(w.store)).toHaveLength(1);
    const reviews = w.calls.review.length;
    await settle(w.ctx, "p");
    await settle(w.ctx, "p");
    expect(exits(w.store)).toHaveLength(1);
    expect(w.calls.review).toHaveLength(reviews);
    expect(w.calls.write).toHaveLength(3);
  });

  test("a capped review is exit (c) at once", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [{ kind: "capped" }];
    await settle(w.ctx, "p");
    expect(exits(w.store)).toHaveLength(1);
    expect(w.calls.write).toEqual([]);
  });

  test("two goals gives one record to the TL and no writer call", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [FAIL("- [high] two goals")];
    w.script.classify = { twoGoals: true, goalQuestion: false };
    await settle(w.ctx, "p");
    expect(w.calls.write).toEqual([]);
    expect(exits(w.store)).toHaveLength(1);
    const msg = w.store.getMessage(Number(exits(w.store)[0]?.data.message));
    expect(msg?.to_addr).toBe("tl:p");
  });

  test("a question about the goal gives one record to the TL, and a second tick makes none", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [FAIL("- [high] what is the goal?")];
    w.script.classify = { twoGoals: false, goalQuestion: true };
    await settle(w.ctx, "p");
    await settle(w.ctx, "p");
    expect(w.calls.write).toEqual([]);
    expect(exits(w.store)).toHaveLength(1);
    expect(w.store.getMessage(Number(exits(w.store)[0]?.data.message))?.to_addr).toBe("tl:p");
  });

  test("after an exit the card is picked again only when its text changed", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [FAIL("- [high] two goals")];
    w.script.classify = { twoGoals: true, goalQuestion: false };
    await settle(w.ctx, "p");
    w.script.reviews = [PASS];
    await settle(w.ctx, "p");
    expect(w.calls.review).toEqual(["A-1"]);
    await setText(
      w.fake,
      "A-1",
      `${CARD}
3. [unit] Edited by the TL.
`,
    );
    await settle(w.ctx, "p");
    expect(w.calls.review).toEqual(["A-1", "A-1"]);
  });

  test("a writer error resumes on the next tick; the third failure is exit (c)", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [FAIL("- [high] vague")];
    w.script.write = () => "error";
    await settle(w.ctx, "p");
    expect(exits(w.store)).toHaveLength(0);
    expect(readGroom(w.store, "p")?.status).toBe("open");
    await settle(w.ctx, "p");
    expect(exits(w.store)).toHaveLength(0);
    await settle(w.ctx, "p");
    expect(exits(w.store)).toHaveLength(1);
    // The review ran once: a resume works from the stored findings.
    expect(w.calls.review).toEqual(["A-1"]);
  });

  test("a resumed write phase makes no fourth writer call", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [FAIL("- [high] vague")];
    w.script.write = () => "error";
    await settle(w.ctx, "p");
    const state = readGroom(w.store, "p");
    if (state === null) throw new Error("no groom");
    writeGroom(w.store, { ...state, writer_rounds: 3, failures: 0 });
    await settle(w.ctx, "p");
    expect(w.calls.write).toHaveLength(1);
    expect(exits(w.store)).toHaveLength(1);
  });

  test("a reviewer error retries by resuming the stored groom; the third is exit (c)", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = () => ({ kind: "error", reason: "down" });
    await settle(w.ctx, "p");
    await settle(w.ctx, "p");
    expect(exits(w.store)).toHaveLength(0);
    await settle(w.ctx, "p");
    expect(exits(w.store)).toHaveLength(1);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Backlog");
  });

  test("two text changes between a review and its move give exit (c)", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    let n = 0;
    // Someone edits the card while the status write is in flight, so each PASS is dropped.
    const move = w.fake.setState.bind(w.fake);
    w.fake.setState = async (id, stateId) => {
      const text = w.fake.descriptions.get(id) ?? "";
      await setText(w.fake, id, text.replace(/Do the thing[^\n]*/, `Do the thing ${++n}.`));
      return move(id, stateId);
    };
    w.script.reviews = (_card, text) => ({ ...PASS, sha: sha256(text) });
    await settle(w.ctx, "p");
    expect(exits(w.store)).toHaveLength(1);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Backlog");
  });

  test("a stored groom older than one hour is exit (c)", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [{ kind: "error", reason: "down" }];
    await settle(w.ctx, "p");
    w.clock.advance(GROOM_MAX_AGE_MS + 1);
    await settle(w.ctx, "p");
    expect(exits(w.store)).toHaveLength(1);
  });

  test("the spend of a groom is one event per card with the call counts", async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [FAIL("- [high] vague"), PASS];
    w.script.write = (input) => ({
      title: input.title,
      text: `${input.text}\nC3 | kind: unit | assert: Third.\n`,
    });
    await settle(w.ctx, "p");
    const spend = w.store.eventsOfKind("groom.spend");
    expect(spend).toHaveLength(1);
    expect(spend[0]?.data).toMatchObject({ card: "A-1", reviews: 2, writers: 1, classifies: 1 });
  });
});

describe("the groom asks admission before a move to Todo", () => {
  /** A Backlog card whose PASS is stored under no key that admission reads. */
  const refused = async () => {
    const w = world();
    w.put("A-1", "Backlog");
    w.script.reviews = [PASS];
    w.script.storePass = false;
    await settle(w.ctx, "p");
    return w;
  };

  test("a PASS that admission refuses leaves the card in Backlog with one exit and one message", async () => {
    const w = await refused();
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Backlog");
    const [exit, ...more] = exits(w.store);
    expect(more).toHaveLength(0);
    expect(exit?.data.exit).toBe("refused");
    expect(w.store.getMessage(Number(exit?.data.message))?.to_addr).toBe("tl:p");
    // The next passes on the same text and state pick no card and launch no unit.
    const launches = w.units.launches.length;
    for (let i = 0; i < 3; i++) await settle(w.ctx, "p");
    expect(w.calls.review).toHaveLength(1);
    expect(w.units.launches).toHaveLength(launches);
    expect(exits(w.store)).toHaveLength(1);
  });

  test("an edit of the text makes the card eligible again", async () => {
    const w = await refused();
    await setText(w.fake, "A-1", `${CARD}\nC3 | kind: unit | assert: A third thing.\n`);
    w.script.reviews = [PASS];
    await settle(w.ctx, "p");
    expect(w.calls.review).toHaveLength(2);
  });

  test("a change of the stored state with the same text makes the card eligible again", async () => {
    const w = await refused();
    const before = w.store.cardState("A-1")?.seq;
    // A review by the TL stores its PASS under the key: the state number moves, the text does not.
    seedSpecState(w.store, "A-1", "PASS");
    expect(w.store.cardState("A-1")?.seq).not.toBe(before);
    w.script.reviews = [PASS];
    await settle(w.ctx, "p");
    expect(w.calls.review).toHaveLength(2);
  });
});

describe("the groom and the refuse-todo step read one pass", () => {
  test("a stored pass moves the card once, and ten more passes of both steps add no move", async () => {
    const { groomRig } = await import("../../helpers/groom-rig.ts");
    const rig = await groomRig();
    await rig.pass();
    await rig.pass();
    for (let i = 0; i < 10; i++) await rig.pass();
    expect(rig.fakes.get("p")?.cards.get("P-1")?.state.name).toBe("Todo");
    const moves = rig.store.eventsOfKind("card.moved");
    expect(moves.filter((e) => e.data.cause === "admission")).toHaveLength(0);
    expect(rig.steps().filter((x) => x === "move")).toHaveLength(1);
    // The move event holds the card key and the stored state number that the HQ check reads.
    const moved = rig.store.eventsOfKind("groom.step").find((e) => e.data.step === "move");
    expect(moved?.data.key).toBe("P-1");
    expect(typeof moved?.data.state).toBe("number");
  });
});

describe("the review of the groom is stored under the card key", () => {
  test("realGroomSeams(...).review stores its row under the key and none under the bare id", async () => {
    const { realGroomSeams } = await import("../../../src/tick/groom-seams.ts");
    const { Config } = await import("../../../src/core/config.ts");
    const { setBareIdCompat } = await import("../../../src/core/card-namespaces.ts");
    const { ok } = await import("../../../src/core/result.ts");
    const { storedVerifyResults } = await import("../../../src/gates/review/verify-results.ts");
    const { gitRunner } = await import("../../../src/vcs/git.ts");
    const { FakeSpecReviewer } = await import("../../helpers/fake-reviewer.ts");
    const { writeFileSync } = await import("node:fs");
    setBareIdCompat(false);
    try {
      const home = tempDir();
      const clock = new FakeClock(1000);
      mkdirSync(join(home, ".devd"));
      const raw = {
        connections: {
          one: {
            kind: "linear",
            workspace: "lower-workspace",
            team: "SBY",
            api_key_env: "TEST_KEY",
            states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
          },
        },
        projects: { p: { repo: "/r/o/r", connection: "one" } },
      };
      writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(raw));
      const config = Config.parse(raw);
      const tracker = new FakeTracker([
        { id: "todo", name: "Todo" },
        { id: "backlog", name: "Backlog", type: "backlog" },
      ]);
      tracker.put("SBY-1", "Backlog", "Card", CARD);
      const { factory } = fakeFactory({ one: tracker });
      const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS", usage: null }));
      const opened = Store.open(join(home, ".devd", "devd.db"), clock);
      if (!opened.ok) throw new Error("cannot open test store");
      const deps = {
        clock,
        env: { HOME: home, TEST_KEY: "test" },
        cwd: home,
        out: () => {},
        err: () => {},
        which: () => null,
        tracker: factory,
        reviewer: reviewer.factory(),
        verifyResults: storedVerifyResults,
        git: gitRunner,
        runner: () => {
          throw new Error("no session launch");
        },
        codeHost: () => {
          throw new Error("no shipping");
        },
        readStdin: async () => "",
      };
      const seams = realGroomSeams(deps, config, join(home, ".devd"), opened.value);
      const result = await seams.review("lower-workspace_SBY-1", "p");
      expect(result.kind).toBe("PASS");
      expect(opened.value.specReviewsForCard("lower-workspace_SBY-1")).toHaveLength(1);
      expect(opened.value.specReviewsForCard("SBY-1")).toHaveLength(0);
    } finally {
      setBareIdCompat(true);
    }
  });
});
