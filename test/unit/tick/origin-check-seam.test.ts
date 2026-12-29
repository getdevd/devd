import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import type { TickSeams } from "../../../src/tick/types.ts";

const command = async () => ({ exitCode: 0, stdout: "", stderr: "" });
const base = (): TickSeams => ({
  worker: {
    live: async () => {
      throw new Error("unused live");
    },
    stopUnit: async () => {
      throw new Error("unused stop");
    },
  },
  scan: command,
  raiseCap: command,
  spawn: command,
});

test("seams forwards originCheck and returns its result", async () => {
  const seen: string[][] = [];
  const originCheck = async (card: string, project: string, text: string) => {
    seen.push([card, project, text]);
    return null;
  };
  const out = new TickCalls(new FakeClock(0)).seams({ ...base(), originCheck });
  expect(out.originCheck).toBeDefined();
  expect(await out.originCheck?.("A-1", "p", "t")).toBeNull();
  expect(seen).toEqual([["A-1", "p", "t"]]);
});

test("seams leaves originCheck unset when the input has none", () => {
  const out = new TickCalls(new FakeClock(0)).seams(base());
  expect("originCheck" in out).toBe(false);
});
