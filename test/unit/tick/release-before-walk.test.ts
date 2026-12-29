/** The release step starts before the project walk, and the walk reads the environment once per pass. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { passSteps } from "../../../src/cli/tick.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { runSteps } from "../../../src/tick/steps.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { C3, world } from "../../helpers/verify-landed-world.ts";

const STATES = [
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-review", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CARDS = 8;
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live on HQ.\n";

/** One project with `CARDS` landed cards that wait for an installed release; each read is counted. */
function rig() {
  const order: string[] = [];
  const count = { fetch: 0, version: 0, due: 0 };
  const w = world(null, { name: "hq", installed: true });
  const repo = w.ctx.config.projects?.p?.repo ?? "";
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      pmv_environment: { name: "hq", installed: true },
      release: { mode: "auto", staging_command: ["deploy"], after_commits: 100 },
    }),
  );
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(w.store));
  let calls = new TickCalls(w.clock);
  const inDeploy = () => calls.steps.some((s) => s.startsWith("runStagingDeploys"));
  Object.assign(w.ctx.seams, {
    fetchOrigin: async () => {
      count.fetch++;
      order.push("read");
    },
    installedVersion: async () => {
      count.version++;
      return "1.0.0";
    },
    inTag: async () => [],
    head: async () => {
      if (inDeploy()) order.push("deploy");
      return { commit: C3, tree: C3 };
    },
    commitsAfter: async () => {
      count.due++;
      return 0;
    },
    descends: async () => true,
  });
  for (let i = 1; i <= CARDS; i++) {
    const id = `A-${i}`;
    fake.put(id, "In Review", `card ${id}`, "", {});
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
      status: "running",
      started_at: 1_000,
    });
    w.runner.status_.set(session, "running");
    const card = CardId.parse(id);
    w.store.recordMerge({ card_id: card, repo, merge_time: 1, card_class: "1-3" });
    w.clock.advance(60_000);
    const commit = i.toString(16).repeat(40).slice(0, 40);
    w.store.appendEvent("card.landed", { card: id, connection: "c", seq: 1, commit, repos: [] });
    w.store.recordLanding(card, commit);
  }
  const pass = async () => {
    // The budget of the pass starts now, after the clock moved to land the cards.
    calls = new TickCalls(w.clock);
    Object.assign(w.ctx, { calls, tracker: calls.tracker(fakeFactory({ c: fake }).factory) });
    const steps = passSteps(w.ctx, w.ctx.config, calls).filter(
      (s) =>
        s.name === "releaseFirst" ||
        s.name.startsWith("project:") ||
        s.name === "ownShares" ||
        s.name.startsWith("maintenance:"),
    );
    await runSteps(w.ctx, steps);
  };
  return { w, pass, count, order };
}

test("C1: one pass reads once per repo and project, and the release step comes before the first card read", async () => {
  const t = rig();
  await t.pass();
  // The deploy step does one due count of its own; the walk adds one for the project, not one per card.
  expect(t.count).toEqual({ fetch: 1, version: 1, due: 2 });
  expect(t.order.indexOf("deploy")).toBe(0);
  expect(t.order).toContain("read");
  expect(t.w.store.eventsOfKind("tick.step-skipped")).toEqual([]);
});
