import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);

describe("devd sweep-selfcheck with release.sync_machines", () => {
  test("every case passes when sync_machines names a machine that the copy's map lacks", async () => {
    const config = {
      sweep: { idle_minutes: 1 },
      machines: {
        hq: { slots: 1 },
        "wk-sync": {
          slots: 1,
          ssh: { host: "vm.invalid", user: "dev", key: "/keys/none" },
        },
      },
      release: { sync_machines: ["hq", "wk-sync"] },
    };
    const home = homeWith(config);
    const copy = join(tempDir(), "config.json");
    writeFileSync(copy, JSON.stringify(config));
    const r = await run(["sweep-selfcheck", copy], { home, clock });
    expect(r.out).not.toContain("the config did not load");
    expect(r.out.trim().split("\n").length).toBe(4);
    expect(r.out).not.toContain("FAIL");
    expect(r.code).toBe(0);
  });
});
