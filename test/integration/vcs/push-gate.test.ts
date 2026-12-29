import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { startDeadline } from "../../../src/core/deadline.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { ok } from "../../../src/core/result.ts";
import { type GitOutput, ShipGit } from "../../../src/vcs/git.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const done = (stdout: string): GitOutput => ({ exitCode: 0, stdout, stderr: "" });
const Record = z.looseObject({ label: z.string().nullish() });
const GATE = "verify-gate-machine.lock";

type Call = { args: readonly string[]; timeoutMs: number; label: string | null };

/** A git runner that answers the probes and records each call; a push reads the lock record. */
function rig(lockDir: string, ship = 2_000) {
  const calls: Call[] = [];
  const runner = async (req: { args: readonly string[]; timeoutMs: number }) => {
    const record =
      req.args[0] === "push"
        ? Record.parse(JSON.parse(readFileSync(join(lockDir, GATE), "utf8")))
        : { label: null };
    calls.push({ args: req.args, timeoutMs: req.timeoutMs, label: record.label ?? null });
    return ok(done(req.args[0] === "rev-parse" ? "/w" : ""));
  };
  const notices: string[] = [];
  const open = () =>
    ShipGit.open("/w", runner, startDeadline(ship), "X-1", {
      lockDir,
      clock: realClock,
      label: "push X-1",
      notice: (line) => notices.push(line),
    });
  return { calls, notices, open };
}

const pushes = (calls: readonly Call[]) => calls.filter((c) => c.args[0] === "push");

describe("a ship push takes the machine gate first", () => {
  test("it prints who holds the gate, pushes only after the release, and records its own label", async () => {
    const lockDir = tempDir("push-gate-");
    const held = await acquireLock(
      join(lockDir, GATE),
      { timeoutMs: 0 },
      { clock: realClock, label: "A-1", limitMs: 60_000 },
    );
    if (!held.ok) throw new Error("A did not take the gate");
    const r = rig(lockDir);
    const git = await r.open();
    if (!git.ok) throw new Error("open failed");
    const pushing = git.value.pushWithLease("b", null, "c".repeat(40));
    await realClock.sleep(3_000);
    // The gate was held for 3 s: more than the 2 s of the ship deadline.
    expect(r.notices.join("")).toContain("waiting for the gate held by A-1");
    expect(pushes(r.calls)).toHaveLength(0);
    held.value.release();
    const res = await pushing;
    expect(res.ok).toBe(true);
    expect(pushes(r.calls)).toHaveLength(1);
    expect(pushes(r.calls)[0]?.label).toBe("push X-1");
    expect(pushes(r.calls)[0]?.timeoutMs).toBe(2_000);
    // The gate is free again.
    const again = await acquireLock(join(lockDir, GATE), { timeoutMs: 0 }, { clock: realClock });
    expect(again.ok).toBe(true);
    if (again.ok) again.value.release();
  }, 20_000);

  test("a wait past the bound refuses gate-busy and pushes nothing", async () => {
    const lockDir = tempDir("push-gate-");
    const held = await acquireLock(
      join(lockDir, GATE),
      { timeoutMs: 0 },
      { clock: realClock, label: "A-1" },
    );
    if (!held.ok) throw new Error("A did not take the gate");
    const r = rig(lockDir, 300);
    const git = await r.open();
    if (!git.ok) throw new Error("open failed");
    const res = await git.value.pushWithLease("b", null, "c".repeat(40));
    held.value.release();
    expect(!res.ok && res.error.kind).toBe("gate-busy");
    expect(pushes(r.calls)).toHaveLength(0);
  }, 20_000);
});
