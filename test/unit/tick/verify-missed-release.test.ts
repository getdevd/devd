/** A card that the release before recorded and that has no verdict joins the installed release. */
import { describe, expect, test } from "bun:test";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live on HQ.\n";
const TAGS: Record<string, string[]> = { "1.0.0": [C1, C2], "1.0.1": [C1, C2] };

function rig() {
  const git: GitRunner = async ({ args }) =>
    ok({
      exitCode: 0,
      stdout:
        args[0] === "tag"
          ? Object.keys(TAGS)
              .map((v) => `v${v}\n`)
              .join("")
          : "",
      stderr: "",
    });
  const w = world(null, { name: "hq", installed: true }, git, undefined, {
    version: "1.0.1",
    inTag: async (_repo, v, commits) => {
      const held = TAGS[v];
      return held === undefined ? null : commits.filter((c) => held.includes(c));
    },
  });
  const land = (id: string, commit: string) => {
    w.store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "T",
      description: TEXT,
      saved_at: 1,
    });
    const session = crypto.randomUUID();
    w.store.insertSession({
      session_id: session,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: session,
      cwd: "/r",
      status: "gone",
      started_at: 1_000,
    });
    const card = CardId.parse(id);
    w.store.recordMerge({
      card_id: card,
      repo: Object.values(w.ctx.config.projects ?? {})[0]?.repo ?? "",
      merge_time: 1,
      card_class: "1-3",
    });
    w.clock.advance(60_000);
    w.store.appendEvent("card.landed", { card: id, connection: "c", seq: 1, commit, repos: [] });
    w.store.recordLanding(card, commit);
  };
  /** A verify.batch of release 1.0.0 that names `card` with `commit`. */
  const plant = (card: string, commit: string) =>
    w.store.appendEvent("verify.batch", {
      session: "old-session",
      release: "1.0.0",
      cards: [{ card, commit, seq: 1 }],
    });
  const deferred = () => w.store.eventsOfKind("tick.deferral").filter((e) => e.data.card === "M-1");
  return { w, land, plant, deferred };
}

const batchCards = (w: ReturnType<typeof rig>["w"]) =>
  w.store
    .eventsOfKind("verify.batch")
    .filter((e) => e.data.release === "1.0.1")
    .flatMap((e) => (Array.isArray(e.data.cards) ? e.data.cards : []))
    .flatMap((c) =>
      typeof c === "object" && c !== null && !Array.isArray(c)
        ? [{ card: String(c.card), commit: String(c.commit) }]
        : [],
    );

describe("a card that the release before may not hold", () => {
  test("C1: a card with no record joins the installed release", async () => {
    const t = rig();
    t.land("M-1", C1);
    await t.w.run();
    expect(t.w.spawned).toHaveLength(1);
    expect(batchCards(t.w).map((c) => [c.card, c.commit])).toEqual([["M-1", C1]]);
    expect(
      t.deferred().filter((e) => String(e.data.error).includes("which has its session")),
    ).toHaveLength(0);
  });

  test("C2: a card that the release before records, with no verdict, joins the installed release", async () => {
    const t = rig();
    t.land("M-1", C1);
    t.plant("M-1", C1);
    await t.w.run();
    expect(t.w.spawned).toHaveLength(1);
    expect(batchCards(t.w).map((c) => c.card)).toEqual(["M-1"]);
    expect(t.deferred().some((e) => String(e.data.error).includes("which has its session"))).toBe(
      false,
    );
  });

  test("C2: a record of an older commit does not skip a card that landed again", async () => {
    const t = rig();
    t.land("M-1", C1);
    t.plant("M-1", C2);
    await t.w.run();
    expect(t.w.spawned).toHaveLength(1);
    expect(batchCards(t.w).map((c) => c.card)).toEqual(["M-1"]);
  });
});
