/** `devd metrics blockers --card` finds a card by its key and by its tracker id. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";

const Out = z.object({ blockers: z.array(z.unknown()), manual_unblocks: z.array(z.unknown()) });

test("the key and the tracker id give the same blocker row and the same override event", async () => {
  const clock = new FakeClock(1_800_000_000_000);
  const root = homeWith({ projects: {} });
  const opened = Store.open(join(root, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  openBlocker(store, {
    card: "lower-workspace_SBY-91",
    project: "p",
    cause: "spec-review.origin",
    detail: "d",
    remedy: { kind: "card-edit", text: "remove x" },
    check: { kind: "origin" },
  });
  store.appendEvent("card.override", { card: "SBY-91", action: "resume" });
  store.appendEvent("card.override", { card: "SBY-92", action: "resume" });
  store.close();
  for (const card of ["lower-workspace_SBY-91", "SBY-91"]) {
    const r = await run(["metrics", "blockers", "--card", card, "--json"], { home: root, clock });
    expect(r.code).toBe(0);
    const out = Out.parse(JSON.parse(r.out));
    expect(out.blockers).toHaveLength(1);
    expect(out.manual_unblocks).toHaveLength(1);
  }
});
