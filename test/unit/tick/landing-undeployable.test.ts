/** A landed commit that no release can hold is told once, and the walk does not read for it again. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { C1, C2, C3, world } from "../../helpers/verify-landed-world.ts";

/** The repo releases by itself; the landed commit is an ancestor of the head only when `held()` says so. */
function landing(held: () => Promise<boolean | null>) {
  const w = world("none");
  const file = join(w.ctx.config.projects?.p?.repo ?? "", ".devd", "config.json");
  writeFileSync(
    file,
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      pmv_environment: { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" },
      release: { mode: "auto", staging_command: ["deploy"], after_commits: 100 },
    }),
  );
  const reads = { fetch: 0, head: 0, descends: 0 };
  Object.assign(w.ctx.seams, {
    fetchOrigin: async () => {
      reads.fetch++;
    },
    head: async () => {
      reads.head++;
      return { commit: C3, tree: C3 };
    },
    commitsAfter: async () => 0,
    descends: async () => {
      reads.descends++;
      return held();
    },
  });
  w.store.setCardStage("A-1", "todo", "in_progress", "seed", { connection: "c" });
  w.engineer();
  w.land(C1);
  const total = () => reads.fetch + reads.head + reads.descends;
  const pass = async () => {
    w.store.beginPass("p");
    await w.run();
    w.store.endPass("p");
  };
  const told = () => w.store.eventsOfKind("verify.undeployable");
  return { w, pass, told, reads, total };
}

test("C2: a commit on a side branch gets one event and one blocker in two passes, and no read in the second", async () => {
  const t = landing(async () => false);
  await t.pass();
  expect(t.told()).toHaveLength(1);
  expect(t.told()[0]?.data).toMatchObject({ card: "A-1", commit: C1, deployed: C3 });
  expect(t.w.store.listBlockers()).toHaveLength(1);
  const before = t.total();
  const fetched = t.reads.fetch;
  expect(before).toBeGreaterThan(0);
  await t.pass();
  // The noted verdict is asked once per pass against the head of the pass: one head read and one
  // ancestry answer. No fetch and no new event.
  expect(t.total()).toBe(before + 2);
  expect(t.reads.fetch).toBe(fetched);
  expect(t.told()).toHaveLength(1);
  expect(t.w.store.listBlockers()).toHaveLength(1);
});

test("C2: a new landing commit and a reopen are checked again", async () => {
  const t = landing(async () => false);
  await t.pass();
  const first = t.total();
  t.w.land(C2);
  await t.pass();
  expect(t.total()).toBeGreaterThan(first);
  expect(t.told().map((e) => e.data.commit)).toEqual([C1, C2]);
  const second = t.total();
  t.w.store.appendEvent("verify.reopened", { card: "A-1", commit: C2, reason: "fixed" });
  await t.pass();
  expect(t.total()).toBeGreaterThan(second);
  expect(t.told()).toHaveLength(3);
});

test("C2: a commit that the head holds is not told", async () => {
  const t = landing(async () => true);
  await t.pass();
  await t.pass();
  expect(t.told()).toHaveLength(0);
  expect(t.w.store.listBlockers()).toEqual([]);
});

test("C2: a failed or empty ancestry read writes nothing and is read again", async () => {
  let answer: "throw" | "null" = "throw";
  const t = landing(async () => {
    if (answer === "throw") throw new Error("git is down");
    return null;
  });
  await t.pass();
  answer = "null";
  await t.pass();
  expect(t.told()).toHaveLength(0);
  expect(t.w.store.listBlockers()).toEqual([]);
  expect(t.reads.descends).toBeGreaterThanOrEqual(2);
});
