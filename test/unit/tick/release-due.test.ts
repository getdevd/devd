import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPO = "/r/devd";

type Release = typeof import("../../../src/tick/release.ts");

async function load(): Promise<Release> {
  const mod = await import("../../../src/tick/release.ts");
  expect(typeof mod.tellReleaseDue).toBe("function");
  return mod;
}

const unused = async (): Promise<never> => {
  throw new Error("not used by the release due rule");
};

async function world(connection: string | null = "c") {
  const { tellReleaseDue } = await load();
  const clock = new FakeClock(1_000);
  const store = (() => {
    const s = Store.open(join(tempDir(), "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  })();
  const told: string[][] = [];
  const state = { exit: 0 };
  // The commits that the tag of the release holds; null when the tag is absent.
  const tag: { held: Set<string> | null; asked: string[] } = { held: null, asked: [] };
  const ctx: Parameters<typeof tellReleaseDue>[0] = {
    config: {
      projects: { p: { repo: REPO, ...(connection === null ? {} : { connection }) } },
    },
    store,
    seams: {
      inTag: async (_repo: string, version: string, commits: readonly string[]) => {
        tag.asked.push(version);
        return tag.held === null ? null : commits.filter((c) => tag.held?.has(c));
      },
      worker: { live: unused, stopUnit: unused },
      scan: unused,
      raiseCap: unused,
      spawn: unused,
    },
    life: { clock },
    tally: newTally(),
    failed: false,
    tell: async (argv: readonly string[]) => {
      told.push([...argv]);
      return { exitCode: state.exit, stdout: "", stderr: "" };
    },
  };
  let at = 100;
  const card = (id: string, title: string, repo = REPO, merged = true, time?: number) => {
    store.upsertCard({
      card_id: CardId.parse(id),
      repo,
      card_class: null,
      spawn_time: null,
      merge_time: merged ? (time ?? at++) : null,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title,
      description: "",
      saved_at: 1,
    });
  };
  const pass = () => tellReleaseDue(ctx, "p");
  const land = (id: string, held: boolean) => {
    const sha = id.replace(/\D/g, "").padStart(40, "a");
    store.recordLanding(CardId.parse(id), sha);
    if (held) tag.held = new Set([...(tag.held ?? []), sha]);
    else tag.held ??= new Set();
  };
  return { store, told, card, pass, state, tag, land, ctx, clock };
}

describe("release due notice", () => {
  test("three merges write one tell naming the 3 ids, and a second pass none", async () => {
    const w = await world();
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) w.card(id, "Fix a thing");
    await w.pass();
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.[1]).toBe("tl:p");
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) expect(w.told[0]?.[2]).toContain(id);
    await w.pass();
    expect(w.told).toHaveLength(1);
  });

  test("two merges write no tell", async () => {
    const w = await world();
    w.card("MOX-1", "A");
    w.card("MOX-2", "B");
    await w.pass();
    expect(w.told).toHaveLength(0);
  });

  test("a release card is not counted and the count restarts after it", async () => {
    const w = await world();
    w.card("MOX-1", "A");
    w.card("MOX-2", "B");
    w.card("MOX-3", "Release 1.0.0");
    w.card("MOX-4", "C");
    w.card("MOX-5", "D");
    await w.pass();
    expect(w.told).toHaveLength(0);
    w.card("MOX-6", "E");
    await w.pass();
    expect(w.told).toHaveLength(1);
    for (const id of ["MOX-4", "MOX-5", "MOX-6"]) expect(w.told[0]?.[2]).toContain(id);
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) expect(w.told[0]?.[2]).not.toContain(id);
  });

  test("an open release card suppresses the tell", async () => {
    const w = await world();
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) w.card(id, "A");
    w.store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("MOX-9"),
      title: "Release 1.0.0",
      state_id: "s",
      state_name: "In Progress",
      url: "",
      refreshed_at: 1,
    });
    await w.pass();
    expect(w.told).toHaveLength(0);
  });

  test("four merges name 4 ids; a fifth permits one new tell naming 5", async () => {
    const w = await world();
    for (const id of ["MOX-1", "MOX-2", "MOX-3", "MOX-4"]) w.card(id, "A");
    await w.pass();
    await w.pass();
    expect(w.told).toHaveLength(1);
    for (const id of ["MOX-1", "MOX-2", "MOX-3", "MOX-4"]) expect(w.told[0]?.[2]).toContain(id);
    w.clock.advance(25 * 3_600_000);
    w.card("MOX-5", "A");
    await w.pass();
    await w.pass();
    expect(w.told).toHaveLength(2);
    for (const id of ["MOX-1", "MOX-2", "MOX-3", "MOX-4", "MOX-5"])
      expect(w.told[1]?.[2]).toContain(id);
  });

  test("merged cards of another repository are not counted", async () => {
    const w = await world();
    w.card("MOX-1", "A");
    w.card("MOX-2", "B");
    w.card("OTH-3", "C", "/r/other");
    await w.pass();
    expect(w.told).toHaveLength(0);
  });

  test("a failed tell is tried again on the next pass", async () => {
    const w = await world();
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) w.card(id, "A");
    w.state.exit = 1;
    await w.pass();
    expect(w.told).toHaveLength(1);
    w.state.exit = 0;
    await w.pass();
    expect(w.told).toHaveLength(2);
    await w.pass();
    expect(w.told).toHaveLength(2);
  });

  test("an open release card of another connection does not suppress the tell", async () => {
    const w = await world("c1");
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) w.card(id, "A");
    w.store.upsertTrackerCard({
      connection: "c2",
      linear_id: LinearId.parse("OTH-9"),
      title: "Release 1.0.0",
      state_id: "s",
      state_name: "Todo",
      url: "",
      refreshed_at: 1,
    });
    await w.pass();
    expect(w.told).toHaveLength(1);
  });

  test("a started release card of the repo suppresses the tell", async () => {
    const w = await world();
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) w.card(id, "A");
    w.card("MOX-8", "Release 1.0.0", REPO, false);
    await w.pass();
    expect(w.told).toHaveLength(0);
  });

  test("a canceled started release card does not suppress the tell", async () => {
    const w = await world();
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) w.card(id, "A");
    w.card("MOX-8", "Release 1.0.0", REPO, false);
    w.store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("MOX-8"),
      title: "Release 1.0.0",
      state_id: "s",
      state_name: "Canceled",
      url: "",
      refreshed_at: 1,
    });
    await w.pass();
    expect(w.told).toHaveLength(1);
  });

  test("a merge with the same time as the newest one permits a new tell", async () => {
    const w = await world();
    for (const id of ["MOX-2", "MOX-3", "MOX-4"]) w.card(id, "A");
    await w.pass();
    expect(w.told).toHaveLength(1);
    // Same merge time as MOX-4 and a smaller id: the newest card id does not change.
    w.clock.advance(25 * 3_600_000);
    w.card("MOX-1", "A");
    w.store.upsertCard({
      card_id: CardId.parse("MOX-1"),
      repo: REPO,
      card_class: null,
      spawn_time: null,
      merge_time: 102,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    await w.pass();
    expect(w.told).toHaveLength(2);
    expect(w.told[1]?.[2]).toContain("MOX-1");
  });

  test("a tracker release card of the repo's own connection suppresses the tell", async () => {
    const w = await world();
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) w.card(id, "A");
    w.store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("MOX-9"),
      title: "Release 1.0.0",
      state_id: "s",
      state_name: "Todo",
      url: "",
      refreshed_at: 1,
    });
    await w.pass();
    expect(w.told).toHaveLength(0);
  });

  describe("cards that the tag of the release holds", () => {
    // The card of Release 1.0.0 merges at 1010. MOX-1 and MOX-2 merge after it and are in the
    // tag. MOX-3 merges after the clone of the release but before the tag is published: not in it.
    const setup = async () => {
      const w = await world();
      w.card("MOX-9", "Release 1.0.0", REPO, true, 1010);
      w.card("MOX-1", "A", REPO, true, 1011);
      w.card("MOX-2", "B", REPO, true, 1012);
      w.card("MOX-3", "C", REPO, true, 1013);
      w.land("MOX-1", true);
      w.land("MOX-2", true);
      w.land("MOX-3", false);
      return w;
    };

    test("two cards in the tag are dropped and the one outside it counts", async () => {
      const w = await setup();
      const mod = await load();
      expect(typeof mod.releaseDue).toBe("function");
      expect(await mod.releaseDue(w.ctx, REPO)).toEqual({ count: 1, cards: ["MOX-3"] });
      expect(w.tag.asked).toEqual(["1.0.0"]);
    });

    test("a card before publication and one after it both count", async () => {
      const w = await setup();
      // MOX-3 merged after the clone and before publication; MOX-4 merged after publication.
      w.card("MOX-4", "D", REPO, true, 1015);
      w.land("MOX-4", false);
      const mod = await load();
      expect(typeof mod.releaseDue).toBe("function");
      expect(await mod.releaseDue(w.ctx, REPO)).toEqual({
        count: 2,
        cards: ["MOX-3", "MOX-4"],
      });
    });

    test("two cards outside the tag tell none, three tell", async () => {
      const w = await setup();
      w.card("MOX-4", "D", REPO, true, 1015);
      w.land("MOX-4", false);
      await w.pass();
      expect(w.told).toHaveLength(0);
      w.card("MOX-5", "E", REPO, true, 1016);
      w.land("MOX-5", false);
      await w.pass();
      expect(w.told).toHaveLength(1);
      expect(w.told[0]?.[2]).toContain("3 cards");
      expect(w.told[0]?.[2]).toEndWith("MOX-3, MOX-4, MOX-5");
    });

    test("with no tag every card after the release card counts", async () => {
      const w = await setup();
      w.tag.held = null;
      await w.pass();
      expect(w.told[0]?.[2]).toContain("3 cards");
    });

    test("a lookup that errors leaves the count as before", async () => {
      const w = await setup();
      const bad = {
        ...w.ctx,
        seams: {
          ...w.ctx.seams,
          inTag: async (): Promise<never> => {
            throw new Error("git failed");
          },
        },
      };
      const mod = await load();
      expect(typeof mod.releaseDue).toBe("function");
      expect((await mod.releaseDue(bad, REPO)).count).toBe(3);
    });

    test("a card with no landing commit counts", async () => {
      const w = await setup();
      w.card("MOX-4", "D", REPO, true, 1015);
      w.card("MOX-5", "E", REPO, true, 1016);
      await w.pass();
      expect(w.told[0]?.[2]).toContain("3 cards");
    });
  });

  describe("cards that landed and are not Done", () => {
    // The release card merges at 1010. The clock stands at the landing time of each card.
    const setup = async () => {
      const w = await world();
      w.card("MOX-9", "Release 1.0.0", REPO, true, 1010);
      return w;
    };
    const landed = (w: Awaited<ReturnType<typeof world>>, id: string, at: number) => {
      w.card(id, "A", REPO, false);
      w.clock.advance(at - w.clock.now());
      w.land(id, false);
    };

    test("a landed card that is not Done counts", async () => {
      const w = await setup();
      landed(w, "MOX-1", 1020);
      const mod = await load();
      expect(await mod.releaseDue(w.ctx, REPO)).toEqual({ count: 1, cards: ["MOX-1"] });
    });

    test("a release card and a card in the tag are not counted", async () => {
      const w = await setup();
      w.card("MOX-8", "Release 1.0.1", REPO, false);
      w.clock.advance(1020 - w.clock.now());
      w.land("MOX-8", false);
      landed(w, "MOX-1", 1030);
      w.card("MOX-2", "B", REPO, false);
      w.land("MOX-2", true);
      const mod = await load();
      expect(await mod.releaseDue(w.ctx, REPO)).toEqual({ count: 1, cards: ["MOX-1"] });
    });

    test("a landing before the release card is not counted", async () => {
      const w = await setup();
      w.card("MOX-1", "A", REPO, false);
      w.land("MOX-1", false);
      const mod = await load();
      expect((await mod.releaseDue(w.ctx, REPO)).count).toBe(0);
    });

    test("two landed cards and one merged card tell with count 3", async () => {
      const w = await setup();
      landed(w, "MOX-1", 1020);
      landed(w, "MOX-2", 1030);
      w.card("MOX-3", "C", REPO, true, 1040);
      await w.pass();
      expect(w.told).toHaveLength(1);
      expect(w.told[0]?.[2]).toContain("3 cards");
    });
  });

  describe("a card of several repositories", () => {
    const OTHER = "/r/other";
    const SHA = { a: "a".repeat(40), b: "b".repeat(40), c: "c".repeat(40) };
    /** Stores the landing of one repo of the card. */
    const landIn = (w: Awaited<ReturnType<typeof world>>, id: string, repo: string, sha: string) =>
      w.store.recordRepoLanding({
        card_id: id,
        repo_key: repo === REPO ? "devd" : "other",
        repo,
        commit_sha: sha,
        base_commit: SHA.c,
        head_tree: SHA.c,
        changed_files: 1,
        merged_at: null,
      });
    /** A tag per repo: the commits that the release tag of each repo holds. */
    const tags = (w: Awaited<ReturnType<typeof world>>, held: Record<string, string[]>) => {
      const asked: { repo: string; commits: string[] }[] = [];
      const inTag = async (repo: string, _version: string, commits: readonly string[]) => {
        asked.push({ repo, commits: [...commits] });
        return commits.filter((c) => held[repo]?.includes(c));
      };
      Object.assign(w.ctx.seams, { inTag });
      return asked;
    };

    test("a card that landed in two repos counts toward the release of each", async () => {
      const w = await world();
      const { releaseDue } = await load();
      w.card("MOX-8", "Release 1.0.0", REPO, true, 1010);
      w.card("MOX-9", "Release 2.0.0", OTHER, true, 1010);
      w.card("MOX-1", "A", REPO, true, 1011);
      landIn(w, "MOX-1", REPO, SHA.a);
      landIn(w, "MOX-1", OTHER, SHA.b);
      const asked = tags(w, {});
      expect(await releaseDue(w.ctx, REPO)).toEqual({ count: 1, cards: ["MOX-1"] });
      expect(await releaseDue(w.ctx, OTHER)).toEqual({ count: 1, cards: ["MOX-1"] });
      // Each tag is asked for the commit of its own repo.
      expect(asked).toEqual([
        { repo: REPO, commits: [SHA.a] },
        { repo: OTHER, commits: [SHA.b] },
      ]);
    });

    test("a change only in the second repo counts there, until the tag holds its commit", async () => {
      const w = await world();
      const { releaseDue } = await load();
      w.card("MOX-8", "Release 1.0.0", REPO, true, 1010);
      w.card("MOX-9", "Release 2.0.0", OTHER, true, 1010);
      w.card("MOX-1", "A", REPO, true, 1011);
      w.store.recordLanding(CardId.parse("MOX-1"), SHA.b);
      landIn(w, "MOX-1", OTHER, SHA.b);
      tags(w, {});
      expect(await releaseDue(w.ctx, REPO)).toEqual({ count: 0, cards: [] });
      expect(await releaseDue(w.ctx, OTHER)).toEqual({ count: 1, cards: ["MOX-1"] });
      tags(w, { [OTHER]: [SHA.b] });
      expect(await releaseDue(w.ctx, OTHER)).toEqual({ count: 0, cards: [] });
    });
  });

  test("a project with no connection gets no tell and no act", async () => {
    const w = await world(null);
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) w.card(id, "A");
    await w.pass();
    expect(w.told).toHaveLength(0);
    expect(w.store.eventsOfKind("tick.act")).toHaveLength(0);
  });

  const HOUR = 3_600_000;
  // Writes a release-due act `ageH` hours before the clock's now.
  const actAged = (w: Awaited<ReturnType<typeof world>>, key: string, ageH: number) => {
    const now = w.clock.now();
    w.clock.advance(-ageH * HOUR);
    w.store.appendEvent("tick.act", { key, card: "x", session: null, action: "release-due" });
    w.clock.advance(ageH * HOUR);
    expect(w.clock.now()).toBe(now);
  };
  const acts = (w: Awaited<ReturnType<typeof world>>) => w.store.eventsOfKind("tick.act");
  const four = (w: Awaited<ReturnType<typeof world>>) => {
    for (const id of ["C1", "C2", "C3", "C4"]) w.card(`MOX-${id.slice(1)}`, "A");
  };

  test("an act 2 hours old holds back the tell for a new merge", async () => {
    const w = await world();
    w.clock.advance(100 * HOUR);
    four(w);
    actAged(w, "release-due:p:MOX-3:3", 2);
    await w.pass();
    expect(w.told).toHaveLength(0);
    expect(acts(w)).toHaveLength(1);
  });

  test("an act 25 hours old lets the tell through with all 4 cards", async () => {
    const w = await world();
    w.clock.advance(100 * HOUR);
    four(w);
    actAged(w, "release-due:p:MOX-3:3", 25);
    await w.pass();
    expect(w.told).toHaveLength(1);
    for (const id of ["MOX-1", "MOX-2", "MOX-3", "MOX-4"]) expect(w.told[0]?.[2]).toContain(id);
    expect(acts(w)).toHaveLength(2);
  });

  test("a first tell is sent with no earlier act", async () => {
    const w = await world();
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) w.card(id, "A");
    await w.pass();
    expect(w.told).toHaveLength(1);
    expect(acts(w)).toHaveLength(1);
  });

  test("an act of another project whose name starts the same does not hold back", async () => {
    const w = await world();
    w.clock.advance(100 * HOUR);
    four(w);
    actAged(w, "release-due:p-gen:MOX-9:3", 2);
    await w.pass();
    expect(w.told).toHaveLength(1);
    expect(acts(w).some((a) => a.data.key === "release-due:p:MOX-4:4")).toBe(true);
  });

  test("a failed tell writes no act and the next pass tells again", async () => {
    const w = await world();
    for (const id of ["MOX-1", "MOX-2", "MOX-3"]) w.card(id, "A");
    w.state.exit = 1;
    await w.pass();
    expect(acts(w).filter((a) => a.data.action === "release-due")).toHaveLength(0);
    w.state.exit = 0;
    await w.pass();
    expect(w.told).toHaveLength(2);
    expect(acts(w).filter((a) => a.data.action === "release-due")).toHaveLength(1);
  });

  test("the act of the same key, 25 hours old, sends nothing", async () => {
    const w = await world();
    w.clock.advance(100 * HOUR);
    four(w);
    actAged(w, "release-due:p:MOX-4:4", 25);
    await w.pass();
    expect(w.told).toHaveLength(0);
    expect(acts(w)).toHaveLength(1);
  });

  test("the newest act by time counts, whichever was stored first", async () => {
    const old = "release-due:p:MOX-1:3";
    const recent = "release-due:p:MOX-3:3";
    for (const stored of [
      [
        [old, 30],
        [recent, 2],
      ],
      [
        [recent, 2],
        [old, 30],
      ],
    ]) {
      const w = await world();
      w.clock.advance(100 * HOUR);
      four(w);
      for (const [key, age] of stored) actAged(w, String(key), Number(age));
      await w.pass();
      expect(w.told).toHaveLength(0);
      expect(acts(w)).toHaveLength(2);
    }
  });
});
