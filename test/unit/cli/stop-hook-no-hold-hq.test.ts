import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import {
  depsFor,
  HQ_SSH,
  HqWorld,
  homeWith,
  run,
  SESSION_ENV,
  SID,
} from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";

const START = 1_000_000;
const MAX_BLOCKS = 8;
const ACTIVE = JSON.stringify({ stop_hook_active: true });
const FRESH = JSON.stringify({ stop_hook_active: false });

/** A worker whose EM or TL Stop hook asks HQ; the row on HQ holds `blocks`. */
function world(role: "em" | "tl", blocks: number) {
  const clock = new FakeClock(START);
  const hq = new HqWorld(clock);
  const db = new Database(join(hq.home, ".devd", "devd.db"));
  db.run("UPDATE sessions SET role = ?, name = ?, machine = 'hq' WHERE session_id = ?", [
    role,
    role === "em" ? "em" : "tl:devd",
    SID,
  ]);
  db.close();
  hq.store((s) => s.setBlocksInRow(SID, blocks));
  const stop = (stdin = ACTIVE) =>
    run(["hook", "Stop"], {
      home: homeWith({ hq: HQ_SSH }),
      clock,
      env: { ...SESSION_ENV, DEVD_ROLE: role },
      transport: hq,
      stdin,
    });
  const ops = () =>
    hq.changes().map((c) => c.argv.find((w) => w.startsWith("DEVD_HQ_STATE="))?.slice(14));
  return { clock, hq, stop, ops };
}

describe.each<"em" | "tl">(["em", "tl"])(
  "the Stop hook of the %s on a worker does not hold",
  (role) => {
    test("with no message it goes idle and never writes waiting", async () => {
      const w = world(role, 0);
      const res = await w.stop(FRESH);
      expect(res.out).toBe("");
      expect(w.clock.now()).toBe(START);
      expect(w.hq.checks()).toHaveLength(0);
      expect(w.ops()).toEqual(["idle"]);
      expect(w.hq.row()).toMatchObject({ status: "running", idle_since: START });
    });

    test("a message stays pending at Stop and tick sends its pointer", async () => {
      const w = world(role, 0);
      const address = role === "em" ? "em" : "tl:devd";
      const id = w.hq.tell("now", address);
      const res = await w.stop();
      expect(res.out).toBe("");
      expect(w.ops()).toEqual(["idle"]);
      expect(w.clock.now()).toBe(START);
      expect(w.hq.row()).toMatchObject({ status: "running", blocks_in_row: 0 });
      const opened = Store.open(join(w.hq.home, ".devd", "devd.db"), w.clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const runner = new StubRunner();
      runner.activity = async () => ok({ quiet_s: 0, tool_running: false });
      const waitsDir = join(w.hq.home, ".devd", "waits");
      mkdirSync(waitsDir, { recursive: true });
      const typed: string[] = [];
      const cli = depsFor(
        { home: w.hq.home, clock: w.clock },
        () => {},
        () => {},
      );
      await tickPass(
        { ...cli, runner: () => runner },
        {},
        {
          store: opened.value,
          runner,
          clock: w.clock,
          lockDir: join(w.hq.home, ".devd", "locks"),
          rolesDir: w.hq.home,
          waitsDir,
          typeInto: async (_row, text) => {
            typed.push(text);
            return null;
          },
        },
        main,
      );
      expect(typed).toEqual([`devd: new message ${id} from owner; run devd inbox`]);
      expect(opened.value.getMessage(id)?.acked_at).toBeNull();
      opened.value.close();
    });

    test("at the most blocks the message stays pending and the session goes idle", async () => {
      const w = world(role, MAX_BLOCKS);
      const address = role === "em" ? "em" : "tl:devd";
      w.hq.tell("now", address);
      const res = await w.stop();
      expect(res.out).toBe("");
      expect(w.ops()).toEqual(["idle"]);
      expect(w.hq.store((s) => s.pendingMessages([address]))).toHaveLength(1);
      expect(w.hq.row()).toMatchObject({ status: "running", idle_since: START });
    });
  },
);
