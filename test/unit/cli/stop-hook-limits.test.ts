import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentCallScope } from "../../../src/core/call-scope.ts";
import { ends, NEVER, START, until, world } from "../../helpers/stop-hook-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const line = (step: string, limit: number) => [
  `devd stop hook: ${step} did not return in ${limit} s\n`,
];

describe("state-only Stop hook limits", () => {
  test.each(["engineer", "tl", "em"])("%s idle state call times out at 60 s", async (role) => {
    const w = world(role, { message: true });
    let held = false;
    w.hold((op) => {
      if (op !== "idle") return null;
      held = true;
      return NEVER;
    });
    const done = w.start();
    await until(() => held);
    expect(w.seen).toEqual(["idle"]);
    w.clock.advance(59_999);
    expect(w.errs).toEqual([]);
    w.clock.advance(1);
    expect(await ends(done)).toBe(0);
    expect(w.errs).toEqual(line("stateOnHq", 60));
    expect(w.seen).toEqual(["idle"]);
    expect(w.out).toEqual([]);
  });

  test("the whole hook cancels an in-flight state call at 600 s", async () => {
    const w = world("engineer");
    let signal: AbortSignal | undefined;
    w.hold(() => {
      signal = currentCallScope()?.signal;
      w.clock.advance(540_000);
      return NEVER;
    });
    const done = w.start();
    await until(() => signal !== undefined);
    w.clock.advance(60_000);
    expect(await ends(done)).toBe(0);
    expect(w.errs).toEqual(line("stateOnHq", 600));
    expect(signal?.aborted).toBe(true);
    expect(w.seen).toEqual(["idle"]);
    expect(w.out).toEqual([]);
  });

  test("leaves a message pending and marks the session idle without waiting", async () => {
    const w = world("engineer", { message: true });
    expect(await w.start()).toBe(0);
    expect(w.errs).toEqual([]);
    expect(w.out).toEqual([]);
    expect(w.seen).toEqual(["idle"]);
    expect(w.clock.now()).toBe(START);
    expect(w.hq.row()?.idle_since).not.toBeNull();
    expect(w.hq.row()?.blocks_in_row).toBe(0);
    expect(w.hq.store((s) => s.pendingMessages(["eng:MOX-1"]))).toHaveLength(1);
  });

  test("does not poll when the state call fails", async () => {
    const w = world("engineer", { message: true });
    w.fail((op) => op === "idle");
    expect(await w.start()).toBe(0);
    expect(w.errs).toEqual([]);
    expect(w.out).toEqual([]);
    expect(w.seen).toEqual(["idle"]);
    expect(w.clock.now()).toBe(START);
    expect(w.hq.store((s) => s.pendingMessages(["eng:MOX-1"]))).toHaveLength(1);
  });
});

describe("two Stop commands in the Claude settings", () => {
  const settings = (dir: string) => {
    const file = join(dir, "settings.json");
    writeFileSync(
      file,
      JSON.stringify({
        hooks: {
          Stop: [
            {
              hooks: [
                { type: "command", command: "devd hook Stop" },
                { type: "command", command: "record" },
              ],
            },
          ],
        },
      }),
    );
    return file;
  };

  /**
   * Runs the Stop commands of the settings file as Claude Code does: in order, each once,
   * and the next one after the previous has ended. Each command notes its own start.
   */
  async function runStop(file: string, commands: Record<string, () => Promise<unknown>>) {
    const list: { command: string }[] = JSON.parse(readFileSync(file, "utf8")).hooks.Stop[0].hooks;
    for (const { command } of list) await commands[command]?.();
  }

  const rig = (w: ReturnType<typeof world>) => {
    const calls: string[] = [];
    return {
      calls,
      commands: {
        "devd hook Stop": async () => {
          calls.push("devd");
          return w.start();
        },
        record: async () => {
          calls.push("record");
        },
      },
    };
  };

  test("each runs once, in order, when devd's hook returns in time", async () => {
    const w = world("tl");
    const r = rig(w);
    await runStop(settings(tempDir()), r.commands);
    expect(r.calls).toEqual(["devd", "record"]);
    expect(w.errs).toEqual([]);
  });

  test("the second runs after a devd timeout at 60 s", async () => {
    const w = world("tl");
    const r = rig(w);
    let held = false;
    w.hold((op) => {
      if (op !== "idle") return null;
      held = true;
      return NEVER;
    });
    const stop = runStop(settings(tempDir()), r.commands);
    await until(() => held);
    expect(r.calls).toEqual(["devd"]);
    w.clock.advance(60_000);
    expect(await ends(stop.then(() => 0))).toBe(0);
    expect(r.calls).toEqual(["devd", "record"]);
    expect(w.errs).toEqual(line("stateOnHq", 60));
  });
});
