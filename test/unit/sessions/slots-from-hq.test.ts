import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSlotLedger } from "../../../src/sessions/slots.ts";
import { FakeSlotPorts } from "../../helpers/fake-slot-ports.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function takeAll(boxJson: object | null, hqSlots: number | undefined, n: number) {
  const dir = tempDir("devd-slots-hq-");
  mkdirSync(dir, { recursive: true });
  const json = join(dir, "box.json");
  if (boxJson !== null) writeFileSync(json, JSON.stringify(boxJson));
  const ports = new FakeSlotPorts();
  const ledger = createSlotLedger({
    env: { DEVD_BOX_DIR: dir, DEVD_BOX_JSON: json, HOME: dir },
    ports,
    hqSlots,
  });
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const pid = 999_990_000 + i;
    ports.alive.add(pid);
    const r = await ledger.take(`eng:A-${i}`, pid);
    out.push(r.ok ? "ok" : (r.error.detail.match(/^box full: \d+\/\d+/)?.[0] ?? r.error.detail));
  }
  return out;
}

test("engineer_slots 3 with a file that says 2 takes three and refuses the fourth", async () => {
  expect(await takeAll({ max_children: 2 }, 3, 4)).toEqual(["ok", "ok", "ok", "box full: 3/3"]);
});

test("engineer_slots 3 with a file that says 4 refuses the fourth", async () => {
  expect(await takeAll({ max_children: 4 }, 3, 4)).toEqual(["ok", "ok", "ok", "box full: 3/3"]);
});

test("without engineer_slots the number of the file is used", async () => {
  expect(await takeAll({ max_children: 2 }, undefined, 3)).toEqual(["ok", "ok", "box full: 2/2"]);
});
