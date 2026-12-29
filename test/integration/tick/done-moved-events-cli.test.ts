import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = `${"c0ffee".repeat(6)}abcd`;
const Rows = z.array(z.object({ payload: z.record(z.string(), z.unknown()) }));

test("devd events --kind card.moved lists the card the Done step moved, with its commit", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const keyFile = join(home, "linear.key");
  writeFileSync(keyFile, "sentinel-linear-key\n");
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
    linear: { key_file: keyFile },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "In Review");
  store.setCardStage("A-1", "todo", "in_review", "seed", { connection: "c" });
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
  const done = await import("../../../src/tick/done.ts").catch(() => null);
  expect(done?.finishLanded).toBeDefined();
  await done?.finishLanded(
    {
      config,
      env: { HOME: home },
      tracker: fakeFactory({ c: fake }).factory,
      store,
      failed: false,
      tally: newTally(),
    },
    clock,
    "p",
  );
  store.close();

  clock.advance(60_000);
  let out = "";
  const unused = (): never => {
    throw new Error("not used");
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: unused,
    reviewer: unused,
    verifyResults: unused,
    runner: unused,
    git: unused,
    codeHost: unused,
    readStdin: async () => "",
  };
  expect(await main(["events", "--kind", "card.moved", "--since", "1h", "--json"], deps)).toBe(0);
  const rows = Rows.parse(JSON.parse(out));
  // The seed move is not the Done step's.
  expect(rows.map((r) => r.payload).filter((p) => p.cause === "finishCard")).toEqual([
    {
      card: "A-1",
      state: "done",
      connection: "c",
      commit: COMMIT,
      from: "in_review",
      actor: "tick",
      cause: "finishCard",
    },
  ]);
});
