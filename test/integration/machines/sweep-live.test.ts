/**
 * The machine sweep against real sessions: a real tmux session on a socket of its own and a
 * real nohup process with no pane, each found by the real worker listing and each keeping its
 * machine through three polls.
 */
import { describe, expect, test } from "bun:test";
import type { Result } from "../../../src/core/result.ts";
import { ok } from "../../../src/core/result.ts";
import type { MachineSession, SessionError } from "../../../src/sessions/runner.ts";
import {
  emptyProcDir,
  endLatest,
  endProcessesAfterEach,
  hq,
  ID_NOHUP,
  ID_TMUX,
  type Listing,
  listingOn,
  MIN,
  startNohup,
  startTmux,
  type Worker,
} from "../../helpers/live-rig.ts";
import { pollUntilAsync } from "../../helpers/race.ts";
import { tempDir, tmuxTempDir } from "../../helpers/tmp.ts";

/**
 * The longest a test here can take, with its cleanup. A tmux or nohup start is 5 s, a listing
 * of one tmux socket is 10 s at the most and a test lists it up to three times, a nohup
 * readiness wait is 5 s, and cleanup is 5 s: 45 s covers the worst of them. All six tests in
 * turn, each at its own worst: 20 + 15 + 0 + 20 + 30 + 15 = 100 s, so the file's budget is 105 s.
 */
const TEST_MS = 45_000;
/** The longest the test lists while a killed tmux server is closing its socket. */
const SERVER_GONE_MS = 5_000;
endProcessesAfterEach(15_000);
/**
 * A session with no pane is found through /proc, which only Linux has; workers run Linux.
 * On macOS the nohup tests have nothing real to list, so they run on Linux only.
 */
const withProc = test.skipIf(process.platform !== "linux");

describe("the real worker listing", () => {
  test(
    "returns a real session on a tmux socket that is not the default",
    async () => {
      const dir = tmuxTempDir();
      await startTmux(dir, ID_TMUX);
      const found = await listingOn(dir, emptyProcDir())();
      expect(found).toEqual(ok([{ sessionId: ID_TMUX, name: null }]));
    },
    TEST_MS,
  );

  withProc(
    "returns a real nohup session that has no pane",
    async () => {
      await startNohup(ID_NOHUP);
      const found = await listingOn(tempDir(), undefined)();
      if (!found.ok) throw new Error(found.error.detail);
      expect(found.value).toContainEqual({ sessionId: ID_NOHUP, name: "eng:X-1" });
    },
    TEST_MS,
  );

  test(
    "returns nothing for a machine with no session of its own",
    async () => {
      const found = await listingOn(tempDir(), emptyProcDir())();
      expect(found).toEqual(ok([]));
    },
    TEST_MS,
  );

  test(
    "a socket whose server is gone is not a session",
    async () => {
      const dir = tmuxTempDir();
      await startTmux(dir, ID_TMUX);
      await endLatest();
      // kill-server returns before the server has closed its socket; a listing in that gap
      // reads "server exited unexpectedly", not "no server". List until the gap has closed.
      const listing = listingOn(dir, emptyProcDir());
      await pollUntilAsync(async () => (await listing()).ok, SERVER_GONE_MS);
      const found = await listingOn(dir, emptyProcDir())();
      expect(found).toEqual(ok([]));
    },
    TEST_MS,
  );
});

describe("the sweep with the real listing", () => {
  /** Three polls with the machine's grace between the first and the second. */
  async function threePolls(r: ReturnType<typeof hq>) {
    await r.poll();
    r.clock.advance(10 * MIN);
    await r.poll();
    await r.poll();
  }

  /** Two polls with the grace between them: an idle machine is stopped at the second. */
  async function twoPolls(r: ReturnType<typeof hq>) {
    await r.poll();
    r.clock.advance(10 * MIN);
    await r.poll();
  }

  /** A worker whose list for each machine is what the real listing finds on it. */
  const listing = (
    lists: Record<string, Listing>,
    seen: Result<MachineSession[], SessionError>[],
  ): Worker => ({
    async live(alias) {
      const list = lists[alias];
      if (list === undefined) throw new Error(`no machine ${alias}`);
      const found = await list();
      seen.push(found);
      if (!found.ok) return ok({ result: "failed", reason: found.error.detail });
      return ok({
        result: "ok",
        sessions: found.value.map((s) => ({
          session_id: s.sessionId,
          name: s.name ?? s.sessionId,
        })),
        foreign: [],
        load1: 0.1,
        cores: 4,
      });
    },
    async status() {
      throw new Error("no row to ask about");
    },
  });

  test(
    "a real tmux session on its own socket keeps its machine; the empty one stops",
    async () => {
      const busy = tmuxTempDir();
      await startTmux(busy, ID_TMUX);
      const procs = emptyProcDir();
      const seen: Result<MachineSession[], SessionError>[] = [];
      const r = hq(
        ["busy", "empty"],
        listing({ busy: listingOn(busy, procs), empty: listingOn(tempDir(), procs) }, seen),
      );
      await twoPolls(r);
      // Every listing worked: a failed one would also keep a machine, and prove nothing.
      expect(seen.every((f) => f.ok)).toBe(true);
      expect(seen.some((f) => f.ok && f.value.some((x) => x.sessionId === ID_TMUX))).toBe(true);
      expect(r.warnings).toEqual([]);
      expect(r.stopped).toEqual(["empty-instance"]);
      expect(r.store.getMachinePower("busy")?.state).toBe("running");
      expect(r.store.getMachinePower("empty")?.state).toBe("stopped");
    },
    TEST_MS,
  );

  withProc(
    "a real nohup session with no pane keeps its machine",
    async () => {
      await startNohup(ID_NOHUP);
      const seen: Result<MachineSession[], SessionError>[] = [];
      const r = hq(["busy"], listing({ busy: listingOn(tempDir(), undefined) }, seen));
      await threePolls(r);
      // The first poll only records the machine as running; the second lists it, and the
      // third is in the pause that the busy look of the second sets.
      expect(seen).toHaveLength(1);
      for (const found of seen) {
        expect(found.ok && found.value.some((x) => x.sessionId === ID_NOHUP)).toBe(true);
      }
      expect(r.warnings).toEqual([]);
      expect(r.stopped).toEqual([]);
      expect(r.store.getMachinePower("busy")?.state).toBe("running");
    },
    TEST_MS,
  );
});
