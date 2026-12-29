import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { FinishCtx } from "../../../src/tick/done.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "a".repeat(40);
const POSTED = "What: a `fix` for [unit] checks.\n\nWhy: x_y *z*\nHow: y\nNext: none";
const STATES = [
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

async function same(stored: string, posted = POSTED): Promise<boolean> {
  const mod = await import("../../../src/tick/done.ts").catch(() => null);
  expect(mod?.closeoutForm).toBeDefined();
  return mod?.closeoutForm(stored) === mod?.closeoutForm(posted);
}

describe("closeout compare, same text", () => {
  for (const ch of ["[", "]", "`", "*", "_"]) {
    test(`a backslash before ${ch} is found as posted`, async () => {
      expect(await same(POSTED.replaceAll(ch, `\\${ch}`))).toBe(true);
    });
  }
  test("CRLF is found as posted", async () =>
    expect(await same(POSTED.replaceAll("\n", "\r\n"))).toBe(true));
  test("trailing spaces are found as posted", async () =>
    expect(await same(POSTED.replaceAll("\n", "  \n"))).toBe(true));
  test("extra blank lines are found as posted", async () =>
    expect(await same(POSTED.replace("\n\n", "\n\n\n\n"))).toBe(true));
  test("all of them together are found as posted", async () => {
    const all = `${POSTED.replace(/[[\]`*_]/g, "\\$&")
      .replace("\n\n", "\n\n\n\n")
      .replaceAll("\n", "  \r\n")}  `;
    expect(await same(all)).toBe(true);
  });
});

describe("closeout compare, other text", () => {
  const cases: [string, string][] = [
    ["a changed word", POSTED.replace("fix", "fox")],
    ["a changed letter case", POSTED.replace("What", "what")],
    ["changed internal spacing", POSTED.replace("a `fix`", "a  `fix`")],
    ["changed punctuation", POSTED.replace("checks.", "checks!")],
    ["a removed line break", POSTED.replace("x_y *z*\nHow", "x_y *z* How")],
    ["a trailing line end", `${POSTED}\n`],
    ["a leading line end", `\n${POSTED}`],
    ["a cut-short text", POSTED.slice(0, -2)],
  ];
  for (const [name, text] of cases)
    test(`${name} is not found as posted`, async () => expect(await same(text)).toBe(false));
});

function world(returned: (posted: string) => string) {
  const dir = tempDir();
  const path = join(dir, "linear.key");
  writeFileSync(path, "k\n");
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
    projects: { p: { repo: "/r", connection: "c" } },
    linear: { key_file: path },
  };
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const ctx: FinishCtx = {
    config,
    env: { HOME: dir },
    tracker: factory,
    store,
    failed: false,
    tally: newTally(),
  };
  fake.put("A-1", "In Review", "Add the thing", "## Goal\n\nMake it work.\n");
  store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  store.recordLanding(CardId.parse("A-1"), COMMIT);
  store.recordPmvVerdict(
    {
      card_id: CardId.parse("A-1"),
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  expect(store.claimCloseout("A-1", "c", POSTED)).toBe("claimed");
  fake.comments.push({ id: "A-1", body: returned(POSTED) });
  const real = fake.card.bind(fake);
  let reads = 0;
  fake.card = async (id) => {
    reads += 1;
    return real(id);
  };
  const run = async () => {
    const mod = await import("../../../src/tick/done.ts").catch(() => null);
    expect(mod?.finishLanded).toBeDefined();
    await mod?.finishLanded(ctx, clock, "p");
  };
  const errors = () => store.eventsOfKind("tick.error").map((e) => String(e.data.error));
  const posts = () => fake.calls.filter((c) => c.op === "comment").length;
  return { fake, store, run, errors, posts, reads: () => reads };
}

describe("closeout post-check", () => {
  test("a closeout the tracker escaped is verified once, with no error and no repost", async () => {
    const w = world((p) => p.replace(/[[\]]/g, "\\$&").replaceAll("\n", "\r\n"));
    for (let i = 0; i < 3; i++) await w.run();
    expect(w.errors()).toEqual([]);
    expect(w.posts()).toBe(0);
    expect(w.store.eventsOfKind("card.finished")).toHaveLength(1);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Done");
  });

  test("a missing closeout raises an error that names the card, length and count", async () => {
    const w = world(() => "something else");
    const real = w.fake.card.bind(w.fake);
    w.fake.card = async (id) => {
      const res = await real(id);
      return res.ok ? { ...res, value: { ...res.value, comments: ["unrelated"] } } : res;
    };
    await w.run();
    expect(w.posts()).toBe(1);
    expect(w.errors()).toEqual([
      `the closeout of A-1 was not found in the tracker as posted (posted length ${POSTED.length}, 1 comments found)`,
    ]);
  });
});
