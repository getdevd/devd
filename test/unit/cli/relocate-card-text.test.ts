import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded inside the test so that a base without the export fails by assertion.
const mod = await import("../../../src/cli/sessions.ts");

const configJson = {
  connections: {
    one: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "DEVD_TEST_KEY",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/o/one", connection: "one" } },
};

function loaded() {
  const path = join(tempDir(), "config.json");
  writeFileSync(path, JSON.stringify(configJson));
  const res = loadConfig(path);
  if (!res.ok) throw new Error("config");
  return res.value;
}

function rig(saved?: { title: string; description: string }, tracked = true) {
  const store = Store.open(join(tempDir(), "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  if (saved !== undefined)
    store.value.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "one",
      ...saved,
      saved_at: 1,
    });
  const fake = new FakeTracker([{ id: "todo", name: "Todo" }]);
  if (tracked) fake.put("A-1", "Todo", "tracker title", "tracker body");
  const { factory } = fakeFactory({ one: fake });
  const deps = { env: { DEVD_TEST_KEY: "k" }, tracker: factory };
  const read = () => {
    expect(mod.relocatedCardText).toBeDefined();
    return mod.relocatedCardText("A-1", "p1", loaded(), store.value, deps);
  };
  return { read };
}

describe("the card text of a relocated resume", () => {
  test("is the saved copy when it has a title and a description", async () => {
    const res = await rig({ title: "t", description: "d" }).read();
    expect(res).toEqual({ ok: true, value: { connection: "one", title: "t", description: "d" } });
  });

  test("is read from the tracker when there is no saved copy", async () => {
    const res = await rig().read();
    expect(res.ok && res.value.title).toBe("tracker title");
    expect(res.ok && res.value.description).toBe("tracker body");
  });

  test("fails with the card named when the tracker read fails too", async () => {
    const res = await rig(undefined, false).read();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("A-1");
  });

  test.each([
    ["title", { title: "", description: "d" }],
    ["description", { title: "t", description: "" }],
  ])("an empty saved %s counts as no saved copy", async (_n, saved) => {
    expect((await rig(saved).read()).ok && true).toBe(true);
    const res = await rig(saved).read();
    expect(res.ok && res.value.title).toBe("tracker title");
    const failed = await rig(saved, false).read();
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toContain("A-1");
  });
});
