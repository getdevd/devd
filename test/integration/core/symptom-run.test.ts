import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function store(): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

describe("the symptom query runs in a child process", () => {
  test("it returns the number and binds $now", async () => {
    const s = store();
    s.appendEvent("sym.x", {});
    const run = await s.symptomRun(
      "select count(*) + $now * 0 from events where kind = 'sym.x'",
      5,
      5000,
    );
    expect(run).toEqual({ ok: true, value: 1 });
  });

  test("a write leaves the events as they were", async () => {
    const s = store();
    s.appendEvent("sym.x", {});
    const before = s.eventsOfKind("sym.x").length;
    const run = await s.symptomRun("delete from events", 5, 5000);
    expect(run.ok).toBe(false);
    expect(s.eventsOfKind("sym.x")).toHaveLength(before);
  });

  test("a query past the limit is killed and named", async () => {
    const s = store();
    const slow =
      "with r(n) as (select 1 union all select n + 1 from r where n < 4000000000000) select count(*) + $now * 0 from r";
    const run = await s.symptomRun(slow, 5, 1000);
    expect(run).toEqual({ ok: false, why: "the query ran past 1000 ms" });
  });
});
