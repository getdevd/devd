import { expect, test } from "bun:test";
import { EXIT_HOST_LOADED } from "../../../src/cli/deps.ts";
import { GATE_LIMIT_MS, waitForGate } from "../../../src/cli/verify-gate.ts";
import { CardId } from "../../../src/core/ids.ts";
import { world } from "../../helpers/verify-landed-world.ts";

test("a held verify prints one waiting line at once and ends in under 5 minutes with the retry code", async () => {
  const w = world();
  const id = w.engineer();
  const errs: string[] = [];
  w.store.appendEvent("machine.load-read", { machine: "hq", load1: 9, cores: 4 });
  const start = w.clock.now();
  const held = await waitForGate(
    { env: { DEVD_SESSION_ID: id }, clock: w.clock, err: (s: string) => errs.push(s) },
    w.store,
    CardId.parse("A-1"),
  );
  expect(held).toBe(EXIT_HOST_LOADED);
  expect(errs.filter((e) => e.startsWith("waiting: load on hq"))).toHaveLength(1);
  expect(errs[0]).toStartWith("waiting: load on hq");
  expect(GATE_LIMIT_MS).toBeLessThan(5 * 60_000);
  expect(w.clock.now() - start).toBeLessThan(5 * 60_000);
});
