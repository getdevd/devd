import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { childEnv } from "../../helpers/env.ts";
import { awaitOwnedGone, killOwnedGroup } from "../../helpers/proc.ts";
import { pollUntil } from "../../helpers/race.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The session child has a 60 s deadline, the detached command a 60 s bound of its own;
// both are killed when it passes. The test budget is above both plus cleanup.
setDefaultTimeout(150_000);

const WORKER = join(import.meta.dir, "done-detach.worker.ts");
const GREET = "export const greet = (name: string) => 'hello, ' + name;\n";

/**
 * The session's stand-in for claude: after devd done returns, it waits for the test to
 * write `release`, polling a bounded number of times (2400 x 50 ms, longer than the
 * session's 60 s deadline). It never ends by itself first: only a kill or the release.
 */
const SESSION_SCRIPT =
  'dir=$0; "$@"; i=0; while [ ! -f "$dir/release" ] && [ $i -lt 2400 ]; do sleep 0.05; i=$((i+1)); done';

const DetachedLine = z.strictObject({ pid: z.number(), command: z.array(z.string()) });

describe("devd done inside the Engineer's own session", () => {
  test("the stop ends the process that ran devd done, and the worktree and branch are still removed after it", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    await t.shipMerged("A-1");
    // A unique path: the marker in every process this test starts, and their file dir.
    const dir = tempDir("devd-detach-");
    const detachedFile = join(dir, "detached.jsonl");
    writeFileSync(detachedFile, "");
    const detached = () =>
      readFileSync(detachedFile, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => DetachedLine.parse(JSON.parse(l)));
    // Groups this test still owns and may have to clean up; one is disarmed once it is
    // observed to have ended, so a group id the system reuses is never signalled.
    const armed = new Set<number>();
    try {
      const clock = new SupervisedClock();
      const ran = await run(
        {
          cmd: "sh",
          args: ["-c", SESSION_SCRIPT, dir, process.execPath, WORKER, dir, "done", "--card", "A-1"],
          cwd: t.worktree("A-1"),
          env: childEnv(t.repo.home, {
            ...t.env,
            DEVD_SESSION_ID: ID1,
            // The secret the session got at spawn; the detached call carries it as the real unit does.
            DEVD_SESSION_SECRET: t.runner.secretOf(ID1),
            DEVD_ROLE: "engineer",
            DEVD_CARD: "A-1",
            DEVD_WORKTREE: t.worktree("A-1"),
            DEVD_TEST_GROUPS: join(dir, "groups.json"),
            DEVD_TEST_DETACHED: detachedFile,
          }),
          purpose: "test: an Engineer session that runs devd done",
          // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
          timeoutMs: 60_000,
        },
        {
          clock,
          logger: new MemoryLogger(clock),
          onSpawn: (pid) => {
            armed.add(pid);
            writeFileSync(join(dir, "groups.json"), JSON.stringify({ [ID1]: pid }));
          },
        },
      );
      // The session ended by the authorized stop's kill: not by its deadline, not by itself.
      expect(ran.ok && ran.value.timedOut).toBe(false);
      expect(ran.ok && ran.value.signal).toBe("SIGKILL");
      const [session] = armed;
      expect(await awaitOwnedGone(session ?? 0, dir)).toEqual([]);
      armed.clear();

      // One detached command ran, with the handoff's id and nothing else.
      const [line, ...more] = detached();
      expect(more).toEqual([]);
      armed.add(line?.pid ?? 0);
      expect(line?.command[0]).toBe("done-handoff");
      const removed = await pollUntil(
        () => !existsSync(t.worktree("A-1")) && t.db((s) => s.listWorktrees()).length === 0,
        60_000,
      );
      expect(removed).toBe(true);
      expect(await awaitOwnedGone(line?.pid ?? 0, dir)).toEqual([]);
      armed.clear();

      const handoff = t.db((s) => s.getHandoff(line?.command[1] ?? ""));
      expect(handoff).toMatchObject({ card_id: "A-1", session_id: ID1, form: "done" });
      expect(handoff?.used_at).not.toBeNull();
      expect(await t.hasBranch("devd/A-1")).toBe(false);
      expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "done" });
      const done = t.db((s) => s.cardEvents("A-1")).filter((e) => e.kind === "card.done");
      expect(done).toHaveLength(1);
    } finally {
      writeFileSync(join(dir, "release"), "");
      for (const pgid of armed) await killOwnedGroup(pgid, dir);
    }
  });
});
