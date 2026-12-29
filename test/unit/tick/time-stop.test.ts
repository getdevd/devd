/** The `time:<epoch seconds>` stop form: its grammar and its local read. */

import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { parseStopCondition } from "../../../src/core/wait-until.ts";
import type { WaitStop } from "../../../src/tick/open-wait.ts";
import { readLocal } from "../../../src/tick/wait-condition.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SECONDS = 1_797_436_053;

test("time:<n> parses to the kind time; other text is refused", () => {
  expect(parseStopCondition(`time:${SECONDS}`)).toEqual({ kind: "time", ref: `${SECONDS}` });
  for (const text of ["time:abc", "time:", "time:-5", "time:1.5", "time: 5"])
    expect(parseStopCondition(text)).toBeNull();
});

test("readLocal: unsatisfied 1 second before the time, satisfied at it and after", () => {
  const clock = new FakeClock(0);
  const opened = Store.open(join(tempDir("devd-time-stop-"), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const stop: WaitStop = {
    id: 1,
    at: 0,
    session: "s",
    card: "A-1",
    project: "p",
    until: null,
    reason: "window",
    rule: "waiting",
    condition: { kind: "time", ref: `${SECONDS}` },
    started: 0,
    hand: false,
    exited: true,
  };
  const ms = SECONDS * 1000;
  expect(readLocal(opened.value, ms - 1000, stop)).toEqual({ state: "unsatisfied" });
  expect(readLocal(opened.value, ms, stop)).toMatchObject({ state: "satisfied", source: "time" });
  expect(readLocal(opened.value, ms + 1000, stop)).toMatchObject({ state: "satisfied" });
});
