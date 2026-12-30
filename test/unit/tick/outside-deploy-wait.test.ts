/** A project with no deploy command waits for a deploy outside devd: the wait opens no card error. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { C1, C2, C3, world } from "../../helpers/verify-landed-world.ts";

const HOUR = 60 * 60_000;

/** A landed card; `deploy` gives the project a release rule that is not due. */
function waiting(shows: string, deploy = false) {
  const w = world(shows);
  if (deploy) {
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
        release: { mode: "auto", staging_command: ["deploy"], after_commits: 100 },
      }),
    );
    Object.assign(w.ctx.seams, {
      head: async () => ({ commit: C3, tree: C3 }),
      commitsAfter: async () => 0,
      // The landed commit is on the deploy branch head, not on the older commit the page shows.
      descends: async (_repo: string, _commit: string, of: string) => of === C3,
    });
  }
  if (deploy) {
    // The head was released already and nothing came after it: no release is due.
    w.store.appendEvent("deploy.launch", { project: "p", commit: C3, attempt: 1 });
    w.store.appendEvent("deploy.result", { project: "p", commit: C3, attempt: 1, exit: 0 });
  }
  w.store.setCardStage("A-1", "todo", "in_progress", "seed", { connection: "c" });
  w.engineer();
  w.land(C1);
  return w;
}

async function passes(w: ReturnType<typeof waiting>, n: number) {
  for (let i = 0; i < n; i++) {
    w.store.beginPass("p");
    await w.run();
    w.store.endPass("p");
  }
}

const causes = (w: ReturnType<typeof waiting>) => w.store.listBlockers().map((b) => b.cause);
const spawnErrors = (w: ReturnType<typeof waiting>) =>
  w.store.eventsOfKind("tick.error").filter((e) => e.data.stage === "spawn");

test("an older commit on the page is a wait: five passes, no error, no blocker, no verifier", async () => {
  const w = waiting(C2);
  await passes(w, 5);
  expect(spawnErrors(w)).toHaveLength(0);
  expect(w.store.listBlockers()).toEqual([]);
  expect(w.spawned).toEqual([]);
  expect(w.store.eventsOfKind("verify.waits")).toHaveLength(1);
  expect(
    w.store.eventsOfKind("tick.deferral").filter((e) => e.data.stage === "spawn"),
  ).toHaveLength(5);
});

test("the page shows the landed commit: the next pass starts the verifier", async () => {
  const w = waiting(C2);
  await passes(w, 2);
  w.shown.body = C1;
  await passes(w, 1);
  expect(w.spawned).toHaveLength(1);
  expect(w.store.listBlockers()).toEqual([]);
});

test("60 minutes pass first: the blocker verifier-wait-long is open", async () => {
  const w = waiting(C2);
  await passes(w, 1);
  w.clock.advance(HOUR + 1);
  await passes(w, 1);
  expect(causes(w)).toContain("verifier-wait-long");
});

test("a read that fails opens the card-error.spawn blocker after three passes", async () => {
  const w = waiting(C2);
  Object.assign(w.ctx.seams, {
    httpGet: async () => {
      throw new Error("connection refused");
    },
  });
  await passes(w, 3);
  expect(causes(w)).toEqual(["card-error.spawn"]);
});

test("a page that answers with a commit the repo lacks is unknown: three passes open the blocker", async () => {
  const w = waiting(C2);
  // The page answers with status 200 and names a commit that the repo does not hold.
  Object.assign(w.ctx.seams, { descends: async () => null });
  await passes(w, 3);
  expect(causes(w)).toEqual(["card-error.spawn"]);
});

test("a project with a deploy command that is not due opens the blocker as before", async () => {
  const w = waiting(C2, true);
  await passes(w, 3);
  expect(causes(w)).toEqual(["card-error.spawn"]);
});
