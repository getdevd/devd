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
async function pollOnce(config: Record<string, unknown>) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(T));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.appendEvent("retro.solve-queued", { period: "2026-12-10" });
  opened.value.close();
  const children: Record<string, string>[] = [];
  const { factory } = fakeFactory({});
  const deps: CliDeps = {
    clock: new FakeClock(T),
    env: { HOME: home },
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
    retroSolve: {
      alive: () => false,
      start: (env) => {
        children.push({ ...env });
        return { pid: process.pid };
      },
    },
  };
  await main(["poll"], deps);
  const again = Store.open(dbPath, new FakeClock(T));
  if (!again.ok) throw new Error(again.error.kind);
  const kinds = again.value
    .eventsOfKind("retro.solve-claim")
    .concat(again.value.eventsOfKind("retro.solve-child"))
    .map((e) => e.kind);
  again.value.close();
  return { children, kinds };
}

describe("devd poll starts the slow loop", () => {
  test("a queued period is claimed, one detached child starts, and its id is attached", async () => {
    const out = await pollOnce({ retro: { enabled: true, hour: 9, fix_project: "p" } });
    expect(out.children).toHaveLength(1);
    expect(out.children[0]?.DEVD_RETRO_SOLVE_PERIOD).toBe("2026-12-10");
    expect(out.children[0]?.DEVD_RETRO_SOLVE_TOKEN).toBeTruthy();
    expect(out.kinds).toEqual(["retro.solve-claim", "retro.solve-child"]);
  });

  test("a home with the retro disabled starts no child", async () => {
    const out = await pollOnce({});
    expect(out.children).toEqual([]);
    expect(out.kinds).toEqual([]);
  });
});
