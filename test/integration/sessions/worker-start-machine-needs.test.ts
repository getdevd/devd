/** `devd worker start` runs each machine need's check once and returns the results to HQ. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { recordMachineChecks } from "../../../src/core/needs.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { setup } from "../../helpers/worker-setup.ts";

test("the worker start checks each need once, installs a no-sudo need, and HQ reports a sudo need once", async () => {
  const s = await setup();
  const dir = tempDir();
  const log = join(dir, "log");
  const flag = join(dir, "flag");
  const needs = [
    {
      name: "jq",
      check: `echo check-jq >> ${log}; test -f ${flag}`,
      install: `echo install-jq >> ${log}; touch ${flag}`,
      sudo: false,
    },
    {
      name: "ocr",
      check: `echo check-ocr >> ${log}; false`,
      install: `echo install-ocr >> ${log}`,
      sudo: true,
    },
  ];
  const hq = Store.open(join(tempDir(), "hq.db"), new FakeClock(1));
  if (!hq.ok) throw new Error(hq.error.kind);
  hq.value.addMachineNeed("ocr", "install-ocr", "check-ocr", "all", true);
  for (const attempt of [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
  ]) {
    const started = await s.start({
      attempt,
      card: attempt.startsWith("1") ? "A-1" : "A-2",
      machine_needs: needs,
    });
    expect(started.code).toBe(0);
    const reply = JSON.parse(started.out);
    expect(reply.machine_checks).toEqual([
      { name: "jq", has: true },
      { name: "ocr", has: false },
    ]);
    recordMachineChecks(hq.value, "w1", reply.machine_checks);
  }
  const lines = readFileSync(log, "utf8").trim().split("\n");
  // First start: the check, the install and the check again for jq, one check for ocr. The
  // second start finds jq present, so it checks once; ocr is checked once and never installed.
  expect(lines).toEqual([
    "check-jq",
    "install-jq",
    "check-jq",
    "check-ocr",
    "check-jq",
    "check-ocr",
  ]);
  expect(hq.value.messagesOf(["em"])).toHaveLength(1);
  hq.value.close();
});
