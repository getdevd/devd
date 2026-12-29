/**
 * scripts/disk-cleanup.sh on HQ reads the open cards with `devd card list`, which also lists the
 * cards that closed in the last day. A card that devd's own state shows as ended (`card.done`, or a
 * move to done or canceled) is not open, so its worktree goes. A card the tracker lists as Done with
 * no such event in devd's store stays open: a manual move in the tracker makes nothing eligible.
 */
import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { git, makeRig, NOW } from "../../helpers/cleanup-rig.ts";

test("an ended card is not open on HQ; a card only the tracker shows Done, or in progress, is", async () => {
  const r = await makeRig({ worker: false });
  const list = JSON.stringify([
    { id: "FRX-9", state: "Done" },
    { id: "FRX-10", state: "In Progress" },
    { id: "FRX-11", state: "Canceled" },
    { id: "FRX-12", state: "Done" },
  ]);
  writeFileSync(
    join(r.bin, "devd"),
    `#!/bin/sh\nif [ "$1 $2" = "card list" ]; then echo '${list}'; exit 0; fi\nif [ "$1" = card ]; then echo "[]"; exit 0; fi\nif [ "$1" = tell ]; then exit 0; fi\nexit 2\n`,
    { mode: 0o755 },
  );
  const opened = Store.open(join(r.home, ".devd/devd.db"), new FakeClock((NOW - 1_000) * 1000));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.appendEvent("card.done", { card: "FRX-9" });
  opened.value.appendEvent("card.moved", { card: "FRX-11", state: "canceled" });
  opened.value.close();
  const made: Record<string, string> = {};
  for (const id of ["FRX-9", "FRX-10", "FRX-11", "FRX-12"]) {
    const path = r.wt(id);
    await git(r.repo, ["worktree", "add", "-q", "-b", `devd/${id}`, path, "main"]);
    await r.mark(path, id);
    made[id] = path;
  }
  const res = await r.run();
  expect(res.code).toBe(0);
  expect(existsSync(made["FRX-9"] ?? "")).toBe(false);
  expect(existsSync(made["FRX-11"] ?? "")).toBe(false);
  for (const id of ["FRX-10", "FRX-12"]) {
    expect(existsSync(made[id] ?? "")).toBe(true);
    expect(r.decision(made[id] ?? "")).toContain("reason=its\\ card\\ is\\ open");
  }
});
