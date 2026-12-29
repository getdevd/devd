/** A landed commit that waits for its release opens no spawn blocker while the release is due or running. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { C1, C3, world } from "../../helpers/verify-landed-world.ts";

const HOUR = 60 * 60_000;

type Setup = {
  head: string;
  afterCommits: number;
  launch?: boolean;
  count?: number;
  /** False: the head does not hold the landed commit, so no release can. Default true. */
  held?: boolean;
};

/** A landed card whose commit staging does not show; the repo releases by `setup`. */
function waiting(setup: Setup | null) {
  const w = world("none");
  if (setup !== null) {
    const file = join(w.ctx.config.projects?.p?.repo ?? "", ".devd", "config.json");
    writeFileSync(
      file,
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
      head: async () => ({ commit: setup.head, tree: C3 }),
      commitsAfter: async () => setup.count ?? 0,
      // A release holds the landed commit when the head has it as an ancestor.
      descends: async () => setup.held !== false,
    });
    if (setup.launch === true) {
      w.store.appendEvent("deploy.launch", { project: "p", commit: C1, attempt: 1 });
    }
  }
  w.store.setCardStage("A-1", "todo", "in_progress", "seed", { connection: "c" });
  w.engineer();
  w.land(C1);
  return w;
}

async function passes(w: ReturnType<typeof waiting>, n = 3) {
  for (let i = 0; i < n; i++) {
    w.store.beginPass("p");
    await w.run();
    w.store.endPass("p");
  }
}

const spawnErrors = (w: ReturnType<typeof waiting>) =>
  w.store.eventsOfKind("tick.error").filter((e) => e.data.stage === "spawn");
const deferrals = (w: ReturnType<typeof waiting>) =>
  w.store.eventsOfKind("tick.deferral").filter((e) => e.data.stage === "spawn");

test("case A: a due head with no launch is a wait, not an error", async () => {
  const w = waiting({ head: C3, afterCommits: 1, count: 5 });
  await passes(w);
  expect(spawnErrors(w)).toHaveLength(0);
  expect(deferrals(w)).toHaveLength(3);
  expect(w.store.eventsOfKind("verify.waits")).toHaveLength(1);
  expect(w.store.listBlockers()).toEqual([]);
});

test("case B: a head that is not due and a launch with no result is a wait", async () => {
  const w = waiting({ head: C3, afterCommits: 100, launch: true });
  await passes(w);
  expect(spawnErrors(w)).toHaveLength(0);
  expect(deferrals(w)).toHaveLength(3);
  expect(w.store.eventsOfKind("verify.waits")).toHaveLength(1);
  expect(w.store.listBlockers()).toEqual([]);
});

test("case C: a commit that the head does not hold opens one blocker of its own and no spawn error", async () => {
  const w = waiting({ head: C3, afterCommits: 100, held: false });
  await passes(w);
  expect(spawnErrors(w)).toHaveLength(0);
  expect(w.store.eventsOfKind("verify.undeployable")).toHaveLength(1);
  expect(w.store.listBlockers()).toHaveLength(1);
});

test("case D: a wait older than the long bound opens one blocker", async () => {
  const w = waiting({ head: C3, afterCommits: 1, count: 5 });
  await passes(w, 1);
  w.clock.advance(HOUR + 1);
  await passes(w, 3);
  expect(spawnErrors(w).length).toBeGreaterThan(0);
  expect(w.store.listBlockers().filter((b) => b.cause === "card-error.spawn")).toHaveLength(1);
});

test("case E: a due head after a failed launch with a result is still a wait", async () => {
  const w = waiting({ head: C3, afterCommits: 1, count: 5 });
  w.store.appendEvent("deploy.launch", { project: "p", commit: C3, attempt: 1 });
  w.store.appendEvent("deploy.result", { project: "p", commit: C3, attempt: 1, exit: 1 });
  await passes(w);
  expect(spawnErrors(w)).toHaveLength(0);
  expect(w.store.listBlockers()).toEqual([]);
});
