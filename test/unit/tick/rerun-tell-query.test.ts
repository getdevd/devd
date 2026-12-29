/** `pmvRerunsNeedingTell` names the reruns with no clean end and no tell, read in one pass. */

import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("only an unfinished, untold rerun of the project is named", () => {
  const res = Store.open(join(tempDir("rerun-tell-"), "devd.db"), new FakeClock(1_000_000));
  if (!res.ok) throw new Error(res.error.kind);
  const s = res.value;
  const rerun = (attempt: string, project = "p") =>
    s.appendEvent("tick.pmv-rerun", { attempt, project, card: "A-1", commit: "1".repeat(40) });
  for (const a of ["open", "clean", "failed", "told", "old", "other"])
    rerun(a, a === "other" ? "q" : "p");
  s.appendEvent("pmv.attempt-end", { attempt: "clean", exit: 0 });
  s.appendEvent("pmv.attempt-end", { attempt: "failed", exit: 1 });
  s.appendEvent("pmv.attempt-end", { attempt: "told", exit: 1 });
  s.appendEvent("tick.pmv-rerun-told", { attempt: "told" });
  s.appendEvent("pmv.attempt-end", { attempt: "old", exit: 1 });
  s.appendEvent("pmv.attempt-end", { attempt: "old", exit: 0 });
  const named = s.pmvRerunsNeedingTell("p").map((e) => e.data.attempt);
  expect(named).toEqual(["open", "failed"]);
});
