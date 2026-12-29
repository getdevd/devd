/** The project of a card by its key, with no session: the cache row of its tracker id decides. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { cardProject } from "../../../src/core/gap.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("cardProject of a key finds the project by the cache row of the tracker id", () => {
  const clock = new FakeClock(1);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.upsertTrackerCard({
    connection: "personal",
    linear_id: LinearId.parse("MOX-12"),
    title: "t",
    state_id: "s-todo",
    state_name: "Todo",
    url: "u",
    refreshed_at: 1,
  });
  const projects = { devd: { repo: "/r", connection: "personal" } };
  expect(cardProject(store, { projects }, "lower-workspace_MOX-12")).toBe("devd");
  expect(cardProject(store, { projects }, "lower-workspace_MOX-13")).toBeNull();
  store.close();
});
