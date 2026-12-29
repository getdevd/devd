import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { boxOf, EMPTY, SPINNER } from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const POINTER = "devd: new message 1";

type Plan = {
  /** The box text at `since` ms after the text went in. */
  box: (sinceText: number, sinceEnter: number | null) => string;
};

async function run(plan: Plan) {
  const { typeIntoRow } = await import("../../../src/cli/pane-typing.ts");
  const clock = new FakeClock(1000);
  let textAt: number | null = null;
  let enterAt: number | null = null;
  const keys: unknown[] = [];
  const enterTimes: number[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: only the parts typing reads
  const deps: any = { env: { HOME: tempDir() }, clock, err: () => {} };
  // biome-ignore lint/suspicious/noExplicitAny: the row is only passed to `refOf`
  const row: any = {
    session_id: "s",
    name: "eng:A-1",
    runtime: "claude",
    machine: "hq",
    status: "running",
    stopping_since: null,
  };
  // biome-ignore lint/suspicious/noExplicitAny: hold and pointer rows are not read
  const store: any = {
    getSession: () => row,
    getFirstPrompt: () => null,
    setFirstPrompt: () => {},
    appendEvent: () => {},
  };
  // biome-ignore lint/suspicious/noExplicitAny: only pane and keys are needed
  const runner: any = {
    pane: async () => {
      if (textAt === null) return ok(EMPTY);
      return ok(plan.box(clock.now() - textAt, enterAt === null ? null : clock.now() - enterAt));
    },
    sendKeys: async (_ref: unknown, key: unknown) => {
      keys.push(key);
      if (typeof key === "object") textAt = clock.now();
      else if (key === "Enter") {
        enterAt = clock.now();
        enterTimes.push(clock.now());
      }
      return ok(undefined);
    },
  };
  const start = clock.now();
  const res = await typeIntoRow(deps, store, runner, row, [], [], POINTER);
  const enters = keys.filter((k) => k === "Enter").length;
  return { res, enters, spent: clock.now() - start, enterTimes, textAt, start };
}

test("text at once and an empty box after Enter: 1 Enter, at most 400 ms", async () => {
  const r = await run({ box: (_t, e) => (e === null ? boxOf(POINTER) : EMPTY) });
  expect(r.res).toBeNull();
  expect(r.enters).toBe(1);
  expect(r.spent).toBeLessThanOrEqual(400);
});

test("text that shows after 700 ms gets no Enter before two reads in a row show it", async () => {
  const r = await run({
    box: (t, e) => (e !== null ? EMPTY : t >= 700 ? boxOf(POINTER) : EMPTY),
  });
  expect(r.res).toBeNull();
  expect(r.enters).toBe(1);
  expect(r.enterTimes[0] ?? 0).toBeGreaterThanOrEqual((r.textAt ?? 0) + 800);
});

test("a box that empties 2,500 ms after Enter counts as left, with 1 Enter", async () => {
  const r = await run({ box: (_t, e) => (e !== null && e >= 2500 ? EMPTY : boxOf(POINTER)) });
  expect(r.res).toBeNull();
  expect(r.enters).toBe(1);
});

test("a character added by a person: 0 Enter and the step changed", async () => {
  const r = await run({ box: () => boxOf(`${POINTER}x`) });
  expect(r.enters).toBe(0);
  expect(r.res).toMatchObject({ failed: { step: "changed" } });
});

test("a turn that starts before Enter: 0 Enter", async () => {
  const r = await run({ box: (t) => (t >= 100 ? SPINNER : boxOf(POINTER)) });
  expect(r.enters).toBe(0);
});

test("a box that holds the text the whole time: 2 Enter and the step submit", async () => {
  const r = await run({ box: () => boxOf(POINTER) });
  expect(r.enters).toBe(2);
  expect(r.res).toMatchObject({ failed: { step: "submit" } });
});
