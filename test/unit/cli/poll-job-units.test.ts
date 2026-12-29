import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T = 100 * 86_400_000;

/** One `devd poll` of a home with a queued retro period; the children the poll started. */
async function pollOnce(config: Record<string, unknown>, platform: string, startOk = true) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(T));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.appendEvent("retro.solve-queued", { period: "2026-12-10" });
  opened.value.recordWorktree({
    card_id: "c1",
    machine: "hq",
    path: join(home, "wt"),
    branch: "devd/c1",
    created_at: 1,
  });
  opened.value.close();
  const calls: { cmd: readonly string[]; env: Record<string, string> }[] = [];
  const spawned: { cmd: readonly string[]; unref: number }[] = [];
  const { factory } = fakeFactory({});
  const deps: CliDeps = {
    clock: new FakeClock(T),
    env: { HOME: home, SECRET_TOKEN: "s3cret-value" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: (c) => (c === "claude" ? "/bin/claude" : null),
    probe: fakeProbe(),
    tracker: factory,
    reviewer: () => {
      throw new Error("a poll never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("a poll never starts a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("a poll never ships");
    },
    readStdin: async () => "",
    pollJob: {
      platform,
      run: (cmd, o) => {
        calls.push({ cmd, env: { ...o.env } });
        return { exitCode: startOk ? 0 : 1, stdout: "" };
      },
      spawn: (cmd) => {
        const rec = { cmd, unref: 0 };
        spawned.push(rec);
        return {
          pid: process.pid,
          unref: () => {
            rec.unref++;
          },
        };
      },
    },
    retroSolve: { alive: () => false },
    worktreeSweep: { alive: () => false },
  };
  await main(["poll"], deps);
  const again = Store.open(dbPath, new FakeClock(T));
  if (!again.ok) throw new Error(again.error.kind);
  const kinds = again.value
    .eventsOfKind("retro.solve-claim")
    .concat(again.value.eventsOfKind("retro.solve-child"))
    .concat(again.value.eventsOfKind("retro.solve-release"))
    .map((e) => e.kind);
  again.value.close();
  const sweepEnds = endsOf(dbPath).map((e) => ({ failed: e.failed }));
  return { calls, spawned, kinds, sweepEnds };
}

function endsOf(dbPath: string) {
  const again = Store.open(dbPath, new FakeClock(T));
  if (!again.ok) throw new Error(again.error.kind);
  const ends = again.value.eventsOfKind("worktree.sweep-ended").map((e) => e.data);
  again.value.close();
  return ends;
}

const CONFIG = { retro: { enabled: true, hour: 9, fix_project: "p" } };

describe("the poll starts its long jobs outside its own service", () => {
  test("on Linux the retro solver is one systemd user unit, with no secret in the arguments", async () => {
    const out = await pollOnce(CONFIG, "linux");
    expect(out.spawned.filter((x) => x.cmd.join(" ").includes("retro solve"))).toEqual([]);
    const solve = out.calls.filter((x) => x.cmd.join(" ").includes("retro solve"));
    expect(solve).toHaveLength(1);
    const cmd = solve[0]?.cmd ?? [];
    expect(cmd.slice(0, 2)).toEqual(["systemd-run", "--user"]);
    expect(cmd).toContain("--collect");
    expect(cmd).toContain("--property=Type=exec");
    expect(cmd.join(" ")).toContain("retro solve --once");
    expect(cmd).toContain("DEVD_RETRO_SOLVE_TOKEN");
    expect(cmd.join(" ")).not.toContain("s3cret-value");
    expect(solve[0]?.env.SECRET_TOKEN).toBe("s3cret-value");
    // The unit has no pid for the poll to attach; the child attaches its own.
    expect(out.kinds).toEqual(["retro.solve-claim"]);
  });

  test("on macOS the retro solver is a detached process that the poll releases", async () => {
    const out = await pollOnce(CONFIG, "darwin");
    expect(out.calls).toEqual([]);
    expect(out.spawned).toHaveLength(2);
    expect(out.spawned.map((x) => x.unref)).toEqual([1, 1]);
  });

  test("on Linux the worktree clean-up is one systemd user unit too", async () => {
    const out = await pollOnce(CONFIG, "linux");
    const sweep = out.calls.filter((x) => x.cmd.join(" ").includes("worktree sweep --once --run"));
    expect(sweep).toHaveLength(1);
    expect(sweep[0]?.cmd.slice(0, 2)).toEqual(["systemd-run", "--user"]);
    expect(sweep[0]?.cmd.join(" ")).not.toContain("s3cret-value");
  });

  test("a unit that does not start leaves the period free for the next pass", async () => {
    const out = await pollOnce(CONFIG, "linux", false);
    expect(out.kinds).toEqual(["retro.solve-claim", "retro.solve-release"]);
    expect(out.sweepEnds).toEqual([{ failed: true }]);
  });
});
