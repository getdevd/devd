/** Three real passes through tickProject: a landed commit that waits for its release opens no blocker. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tickProject } from "../../../src/tick/pass.ts";
import { verifyLanded } from "../../../src/tick/verify-landed.ts";
import { C1, C3, world } from "../../helpers/verify-landed-world.ts";

/** `held` false: the head does not hold the landed commit, so no release can. Default true. */
type Setup = { afterCommits: number; count: number; launch: boolean; held?: boolean } | null;

async function threePasses(setup: Setup) {
  const w = world("none");
  if (setup !== null) {
    const repo = w.ctx.config.projects?.p?.repo ?? "";
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({
        lint: ["true"],
        test: ["true"],
        test_report: "junit.xml",
        pmv_environment: {
          name: "local",
          base_url: "http://127.0.0.1:9",
          version_path: "/version",
        },
        release: { mode: "auto", staging_command: ["deploy"], after_commits: setup.afterCommits },
      }),
    );
    Object.assign(w.ctx.seams, {
      head: async () => ({ commit: C3, tree: C3 }),
      commitsAfter: async () => setup.count,
      descends: async () => setup.held !== false,
    });
    if (setup.launch)
      w.store.appendEvent("deploy.launch", { project: "p", commit: C1, attempt: 1 });
  }
  w.store.setCardStage("A-1", "todo", "in_progress", "seed", { connection: "c" });
  w.engineer();
  w.land(C1);
  for (let i = 0; i < 3; i++) {
    w.clock.advance(60_000);
    await tickProject("p", w.ctx, async (project, ctx) => {
      await verifyLanded(ctx, project, async () => {});
      return [];
    });
  }
  return w;
}

const spawnBlockers = (w: Awaited<ReturnType<typeof threePasses>>) =>
  w.store.listBlockers().filter((b) => b.state === "open" && b.cause === "card-error.spawn");
const spawnErrors = (w: Awaited<ReturnType<typeof threePasses>>) =>
  w.store.eventsOfKind("tick.error").filter((e) => e.data.stage === "spawn");
const notes = (w: Awaited<ReturnType<typeof threePasses>>) =>
  w.store.eventsOfKind("tick.deferral").filter((e) => e.data.stage === "spawn");

test("a due head and a launch with no result open no blocker; no release opens one", async () => {
  for (const setup of [
    { afterCommits: 1, count: 5, launch: false },
    { afterCommits: 100, count: 0, launch: true },
  ]) {
    const w = await threePasses(setup);
    expect(w.store.listBlockers().filter((b) => b.state === "open")).toEqual([]);
    expect(spawnErrors(w)).toHaveLength(0);
    expect(notes(w).length).toBeGreaterThan(0);
  }
  // A commit that the head does not hold gets the blocker of its own, once, and no spawn blocker.
  const none = await threePasses({ afterCommits: 100, count: 0, launch: false, held: false });
  expect(spawnBlockers(none)).toHaveLength(0);
  expect(none.store.listBlockers().filter((b) => b.state === "open")).toHaveLength(1);
  expect(none.store.eventsOfKind("verify.undeployable")).toHaveLength(1);
});
