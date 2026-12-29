import { expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = "2026-12-04T16:39:00Z";
const END = "2026-12-05T16:39:00Z";
const T0 = Date.parse(START) + 60_000;

function seed(path: string, card: string): void {
  const opened = Store.open(path, new FakeClock(T0));
  if (!opened.ok) throw new Error("store did not open");
  opened.value.appendEvent("card.moved", { card, state: "ready" });
  opened.value.appendEvent("pmv.verdict", { card, verdict: "PASS" });
  opened.value.appendEvent("card.done", { card });
  opened.value.close();
}

function homeWithWorker(): string {
  const home = tempDir();
  const dir = join(home, ".devd");
  mkdirSync(join(dir, "stores"), { recursive: true });
  seed(join(dir, "devd.db"), "A-1");
  seed(join(dir, "stores", "w1.db"), "B-1");
  return home;
}

async function run(home: string, args: string[]) {
  let out = "";
  let err = "";
  const nope = () => {
    throw new Error("not used");
  };
  const deps: CliDeps = {
    clock: new FakeClock(Date.parse(END)),
    env: { HOME: home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: nope,
    reviewer: nope,
    verifyResults: nope,
    runner: nope,
    git: nope,
    codeHost: nope,
    readStdin: async () => "",
  };
  const code = await main(["metrics", "fleet", ...args], deps);
  return { code, out, err };
}

test("the fleet report reads the worker stores, repeats exactly and calls no provider", async () => {
  const fetchStub = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network used"));
  try {
    const home = homeWithWorker();
    const args = ["--start", START, "--end", END, "--slots", "6", "--json"];
    const first = await run(home, args);
    const second = await run(home, args);
    expect(first.code).toBe(0);
    expect(second.out).toBe(first.out);
    const body = JSON.parse(first.out);
    expect(body.totals.distinct_verified_issues).toBe(2);
    expect(body.totals.configured_slot_hours).toBe(144);
    expect(body.capacity.source).toBe("operator");
    expect(fetchStub).toHaveBeenCalledTimes(0);
  } finally {
    fetchStub.mockRestore();
  }
});

test("a window that is not UTC or is empty exits non-zero", async () => {
  for (const args of [
    ["--start", "2026-12-04", "--end", END],
    ["--start", END, "--end", START],
  ]) {
    const r = await run(tempDir(), args);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--start");
  }
});

test("without capacity records the report flags the capacity as unknown", async () => {
  const r = await run(tempDir(), ["--start", START, "--end", END, "--json"]);
  expect(r.code).toBe(0);
  const body = JSON.parse(r.out);
  expect(body.capacity.source).toBe("unknown");
  expect(body.totals.unknown_capacity_hours).toBe(24);
});
