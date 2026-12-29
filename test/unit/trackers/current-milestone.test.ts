import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { listCards, openConnection } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Ready", in_progress: "Ready", in_review: "Ready", done: "Ready" },
};

function setup(current?: string) {
  const fake = new FakeTracker([{ id: "s-ready", name: "Ready" }]);
  const at = (m: string, n: number) => ({
    project: "Apollo",
    projectId: "pid",
    milestone: m,
    milestoneOrder: n,
  });
  fake.put("A-1", "Ready", "t", "", { ...at("M2", 2), createdAt: 100 });
  fake.put("A-2", "Ready", "t", "", { ...at("M3", 3), createdAt: 200 });
  const config: Config = {
    connections: { c: connection },
    projects: {
      p: {
        repo: "r",
        connection: "c",
        tracker_project: "Apollo",
        ...(current === undefined ? {} : { current_milestone: current }),
      },
    },
  };
  const stub = (names: string[]) => {
    fake.openMilestones = async () =>
      ok(names.map((name, i) => ({ id: name, name, sortOrder: i })));
  };
  const open = openConnection(config, "p", { K: "key" }, fakeFactory({ c: fake }).factory);
  if (!open.ok) throw new Error(open.error.kind);
  return { fake, open: open.value, stub };
}

async function list(open: ReturnType<typeof setup>["open"]) {
  const store = Store.open(join(tempDir(), "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  try {
    return await listCards({ store: store.value, clock: new FakeClock() }, open, true);
  } finally {
    store.value.close();
  }
}

describe("the current milestone of a ready list", () => {
  test("the config's current_milestone keeps only that milestone", async () => {
    const { open, stub } = setup("M3");
    stub(["M2", "M3"]);
    const res = await list(open);
    expect(res.ok && res.value.map((c) => String(c.id))).toEqual(["A-2"]);
  });

  test("without it, M2 comes first when the tracker returns M2 then M3", async () => {
    const { open, stub } = setup();
    stub(["M2", "M3"]);
    const res = await list(open);
    expect(res.ok && res.value.map((c) => String(c.id))).toEqual(["A-1", "A-2"]);
  });

  test("without it, the first milestone the tracker returns is current, over milestone order", async () => {
    const { open, stub } = setup();
    stub(["M3", "M2"]);
    const res = await list(open);
    expect(res.ok && res.value.map((c) => String(c.id))).toEqual(["A-2", "A-1"]);
  });

  test("a failed openMilestones call fails the list even with a configured milestone", async () => {
    const { fake, open } = setup("M3");
    fake.openMilestones = async () => err({ kind: "request-failed", detail: "boom" });
    const res = await list(open);
    expect(!res.ok && res.error.kind).toBe("tracker");
  });

  test("openMilestones is called once per distinct project id", async () => {
    const { fake, open } = setup();
    fake.put("A-3", "Ready", "t", "", {
      project: "Other",
      projectId: "pid2",
      milestone: "M1",
      milestoneOrder: 1,
    });
    await list(open);
    const calls = fake.calls.filter((c) => c.op === "openMilestones");
    expect(calls.map((c) => c.projectId).sort()).toEqual(["pid", "pid2"]);
  });

  test("a failed openMilestones call fails the list", async () => {
    const { fake, open } = setup();
    fake.openMilestones = async () => err({ kind: "request-failed", detail: "boom" });
    const res = await list(open);
    expect(!res.ok && res.error.kind).toBe("tracker");
  });
});
