import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { addOwnerNeed, meetOwnerNeed } from "../../../src/core/owner-need.ts";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { world } from "../../helpers/tl-wake-world.ts";

const CRITERIA = "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: Check it.\n";
const NAMED = "named to the lead: awaits spec review and promotion to ready";

/** The world of project p with two named repos, a and b. */
function twoRepos() {
  const w = world();
  w.config.tick = { ready_floor: 20 };
  const p = w.config.projects?.p;
  if (p !== undefined) p.repos = { a: { path: "/a" }, b: { path: "/b" } };
  const w1 = w.config.machines?.w1;
  if (w1 !== undefined) Object.assign(w1, { slots: 20, repos: { a: ["/w1/a"], b: ["/w1/b"] } });
  return w;
}

const Cards = z.array(z.object({ card: z.string(), disposition: z.string(), reason: z.string() }));
const lastCards = (w: ReturnType<typeof world>) =>
  Cards.parse(
    w.store.eventsWithKey("readylow.disposition", "readylow-disposition:p").at(-1)?.data.cards,
  );
const of = (w: ReturnType<typeof world>, card: string) => lastCards(w).find((c) => c.card === card);

describe("ready-low names the missing fields of a backlog card", () => {
  test("a card with no repo and no criteria is groom with both gaps in the message", async () => {
    const w = twoRepos();
    w.fake.put("A-1", "Backlog", "bare", "Do it.");
    await wakeReadyLow(w.ctx, "p");
    const card = of(w, "A-1");
    expect(card?.disposition).toBe("groom");
    expect(card?.reason).toContain("a, b");
    expect(card?.reason).toContain("no numbered acceptance criteria");
    const text = w.told[0]?.text ?? "";
    expect(text).toContain("A-1 (missing: repo:");
    expect(text).toContain("no numbered acceptance criteria");
    expect(text).toContain("devd owner-need add");
  });

  test("each other gap is reported alone", async () => {
    const w = twoRepos();
    w.fake.put("A-1", "Backlog", "t", "Repo: a\n\nDo it.");
    w.fake.put("A-2", "Backlog", "t", `Repo: c\n\n${CRITERIA}`);
    w.fake.put(
      "A-3",
      "Backlog",
      "t",
      "Repo: a\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: Check the start\n2a. Check the result\n",
    );
    w.fake.put("A-4", "Backlog", "t", `Repo: a\n\n## Decided\n\nnot an entry\n\n${CRITERIA}`);
    await wakeReadyLow(w.ctx, "p");
    expect(of(w, "A-1")?.reason).toBe("no numbered acceptance criteria");
    expect(of(w, "A-2")?.reason).toContain("no repository c");
    expect(of(w, "A-2")?.reason).not.toContain("criteria");
    expect(of(w, "A-3")?.reason).toContain("2a");
    expect(of(w, "A-3")?.reason).not.toContain("no numbered");
    expect(of(w, "A-4")?.reason).toContain("malformed Decided section");
  });

  test("a repo that resolves from stored membership or a prior session is no gap", async () => {
    const w = twoRepos();
    w.fake.put("A-1", "Backlog", "t", CRITERIA);
    w.fake.put("A-2", "Backlog", "t", `Repo: b\n\n${CRITERIA}`);
    for (const card of ["A-1", "A-2"])
      w.store.setCardRepos(card, [{ repo_key: "a", clone_root: "/a" }]);
    await wakeReadyLow(w.ctx, "p");
    expect(of(w, "A-1")).toEqual({ card: "A-1", disposition: "waiting", reason: NAMED });
    expect(of(w, "A-2")?.disposition).toBe("waiting");
  });

  test("a card without gaps is named as before", async () => {
    const w = twoRepos();
    w.fake.put("A-1", "Backlog", "t", `Repo: a\n\n${CRITERIA}`);
    await wakeReadyLow(w.ctx, "p");
    expect(of(w, "A-1")).toEqual({ card: "A-1", disposition: "waiting", reason: NAMED });
    expect(w.told[0]?.text).not.toContain("missing:");
  });
});

describe("an owner need holds a backlog card", () => {
  const need = (w: ReturnType<typeof world>, card: string) =>
    addOwnerNeed(w.store, {
      card,
      what: "which repo holds the fix",
      env: null,
      machine: "hq",
      project: "p",
      by: "tl-p-1",
    });

  test("the need holds the card, past the naming limit, until it is met", async () => {
    const w = twoRepos();
    w.config.tick = { ready_floor: 2 };
    w.fake.put("A-1", "Backlog", "t", "x");
    w.fake.put("A-2", "Backlog", "t", "x");
    w.fake.put("A-3", "Backlog", "t", "x");
    w.fake.put("A-4", "Backlog", "t", `Repo: a\n\n${CRITERIA}`);
    const id = need(w, "A-4");
    await wakeReadyLow(w.ctx, "p");
    expect(of(w, "A-1")?.disposition).toBe("groom");
    expect(of(w, "A-2")?.disposition).toBe("groom");
    expect(of(w, "A-3")).toBeUndefined();
    expect(of(w, "A-4")).toEqual({
      card: "A-4",
      disposition: "waiting",
      reason: `waiting on owner need ${id}: which repo holds the fix`,
    });
    expect(w.told[0]?.text).not.toContain("A-4");
    meetOwnerNeed(w.store, id, "owner");
    w.config.tick = { ready_floor: 20 };
    w.clock.advance(31 * 60_000);
    // The ready count is the state of the message: a new ready card makes a new message.
    w.fake.put("R-1", "Todo");
    await wakeReadyLow(w.ctx, "p");
    expect(of(w, "A-4")).toEqual({ card: "A-4", disposition: "waiting", reason: NAMED });
    expect(w.told.at(-1)?.text).toContain("A-4");
  });
});
