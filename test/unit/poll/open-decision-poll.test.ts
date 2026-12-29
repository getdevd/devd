import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const config = {
  connections: {
    c1: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K1",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "o/one", connection: "c1" } },
} satisfies Config;
const STATES = ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
  id: name,
  name,
}));
const owner = (topic: string) =>
  `## Open decisions\n\nO1 | who: owner | topic: ${topic} | needed: a yes\n`;

describe("poll: owner notice of open decisions", () => {
  test("an old backlog card with an open owner line is noticed once", async () => {
    const clock = new FakeClock(1_000);
    const opened = Store.open(join(tempDir(), "d.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const fake = new FakeTracker(STATES);
    fake.put("A-5", "Backlog", "old card", owner("firewall"), { milestone: "M1" });
    store.saveCardText({
      card_id: LinearId.parse("A-5"),
      connection: "c1",
      title: "old card",
      description: owner("firewall"),
      saved_at: 1,
    });
    fake.put("A-6", "Backlog", "other", "## Open decisions\n\nnone\n", { milestone: "M1" });
    const { factory } = fakeFactory({ c1: fake });
    const pass = () => pollOnce({ store, clock, config, env: { K1: "k" }, tracker: factory });
    await pass();
    const sent = store.messagesOf(["em"]).filter((m) => m.text.includes("firewall"));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("firewall (card A-5)");
    await pass();
    expect(store.messagesOf(["em"]).filter((m) => m.text.includes("firewall"))).toHaveLength(1);
    store.close();
  });
});
