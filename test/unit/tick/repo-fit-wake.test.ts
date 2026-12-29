import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { GROOMED, world } from "../../helpers/tl-wake-world.ts";

const text = (...keys: string[]) => `${keys.map((k) => `Repo: ${k}`).join("\n")}\n\n${GROOMED}`;

/** Project p lists the repos alpha and acmeco-main. */
function alpha(floor = 20) {
  const w = world();
  w.config.tick = { ready_floor: floor };
  const p = w.config.projects?.p;
  if (p !== undefined) p.repos = { alpha: { path: "/v" }, "acmeco-main": { path: "/f" } };
  const w1 = w.config.machines?.w1;
  if (w1 !== undefined)
    Object.assign(w1, { slots: 20, repos: { alpha: ["/w1/v"], "acmeco-main": ["/w1/f"] } });
  return w;
}
const wakes = (w: ReturnType<typeof world>) =>
  w.store.eventsOfKind("tick.act").filter((e) => e.data.action === "tlwake");
const dispositions = (w: ReturnType<typeof world>) =>
  w.store.eventsWithKey("readylow.disposition", "readylow-disposition:p");
const Cards = z.array(z.object({ card: z.string(), disposition: z.string(), reason: z.string() }));
const cardOf = (w: ReturnType<typeof world>, card: string) =>
  Cards.parse(dispositions(w).at(-1)?.data.cards ?? []).find((c) => c.card === card);

describe("a card goes only to a project that holds its repos", () => {
  test("a reviewed ready card with a foreign repo is not woken and is recorded", async () => {
    const w = alpha();
    w.fake.put("A-1", "Todo", "t", text("image-acmeco"));
    expect(await w.pass(1)).toBeNull();
    expect(wakes(w)).toHaveLength(0);
    await wakeReadyLow(w.ctx, "p");
    expect(w.told.some((t) => t.text.includes("A-1"))).toBe(false);
    expect(cardOf(w, "A-1")).toEqual({
      card: "A-1",
      disposition: "groom",
      reason: "repo: no repository image-acmeco in project p",
    });
  });

  test("every missing key is named in line order", async () => {
    const w = alpha();
    w.fake.put("A-1", "Todo", "t", text("alpha", "image-acmeco", "image-extra"));
    await wakeReadyLow(w.ctx, "p");
    expect(cardOf(w, "A-1")?.reason).toBe(
      "repo: no repository image-acmeco in project p; repo: no repository image-extra in project p",
    );
  });

  test("a card whose keys all fit is woken once", async () => {
    const w = alpha();
    w.fake.put("A-1", "Todo", "t", text("alpha", "acmeco-main"));
    expect(await w.pass(1)).toBe("A-1");
    expect(wakes(w)).toHaveLength(1);
  });

  test("ready-low skips the incompatible cards, names the control and stays silent on repeat", async () => {
    const w = alpha(3);
    w.fake.put("A-1", "Backlog", "t", text("alpha"));
    w.fake.put("A-2", "Todo", "t", text("image-acmeco"));
    w.fake.put("A-3", "Backlog", "t", text("image-acmeco"));
    w.store.addSpecReview({
      card_id: "A-2",
      round: 2,
      verdict: "FAIL",
      reply: "x",
      draft_sha256: "y",
      draft: null,
    });
    seedSpecState(w.store, "A-2", "FAIL");
    await wakeReadyLow(w.ctx, "p");
    const sent = w.told.map((t) => t.text).join("\n");
    expect(sent).toContain("A-1");
    expect(sent).not.toContain("A-3");
    expect(cardOf(w, "A-3")?.reason).toBe("repo: no repository image-acmeco in project p");
    const before = dispositions(w).length;
    await wakeReadyLow(w.ctx, "p");
    expect(dispositions(w)).toHaveLength(before);
  });

  test("a project of one repo and no repos never filters", async () => {
    const w = world();
    w.fake.put("A-1", "Todo", "t", text("other"));
    expect(await w.pass(1)).toBe("A-1");
  });
});

describe("a card left out is recorded when the floor is met", () => {
  test("the disposition names the card even when no message goes out", async () => {
    const w = alpha(1);
    w.fake.put("A-1", "Todo", "t", text("alpha"));
    w.fake.put("A-2", "Todo", "t", text("image-acmeco"));
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(0);
    expect(cardOf(w, "A-2")?.reason).toBe("repo: no repository image-acmeco in project p");
    const before = dispositions(w).length;
    await wakeReadyLow(w.ctx, "p");
    expect(dispositions(w)).toHaveLength(before);
  });
});

describe("a floor of 0", () => {
  test("sends nothing and still records the card left out", async () => {
    const w = alpha(0);
    w.fake.put("A-1", "Todo", "t", text("image-acmeco"));
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(0);
    expect(cardOf(w, "A-1")?.reason).toBe("repo: no repository image-acmeco in project p");
  });
});
