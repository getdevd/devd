import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeSlotPorts } from "./fake-slot-ports.ts";

/** Fills a box ledger directory to 2/2: one devd Engineer slot and one external session slot. */
export function plantFullBox(dir: string, ports: FakeSlotPorts): void {
  const slots = join(dir, "slots");
  mkdirSync(slots, { recursive: true });
  writeFileSync(join(slots, "eng:Z-1.1"), "eng:Z-1\n4241\n");
  writeFileSync(join(slots, "other.1"), "other\n4242\n");
  ports.alive.add(4241);
  ports.alive.add(4242);
}
