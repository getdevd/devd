import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Result } from "../../../src/core/result.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { tellStalledVerifies } from "../../../src/sessions/stalled-verify.ts";
import { writeMarker } from "../../../src/verify/marker.ts";
import { exec } from "../../helpers/cli.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";

/** An Engineer idle for 10 minutes; the pass runs with the liveness the test injects. */
async function setup() {
  const t = await engineerRepo();
  const res = await t.cli(["spawn", "engineer", "--card", "A-1", "--project", "p1"]);
  if (res.code !== 0) throw new Error(res.err);
  await t.runner.drain();
  t.runner.idle = async (_s: SessionRef): Promise<Result<number | null, SessionError>> =>
    _s.sessionId === ID1 ? ok(600) : err({ kind: "idle-failed", detail: "unexpected" });
  const lockDir = join(t.repo.home, ".devd", "locks");
  const pass = async (isAlive: (pid: number) => boolean) => {
    const opened = Store.open(t.dbPath, t.clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return await tellStalledVerifies(
        { store: opened.value, runner: t.runner, clock: t.clock, lockDir },
        isAlive,
      );
    } finally {
      opened.value.close();
    }
  };
  const told = () =>
    t
      .db((s) => s.messagesOf(["tl:p1"]))
      .filter((m) => m.from_addr === "poll" && m.text.includes("no activity"));
  return { lockDir, pass, told };
}

test("a marker whose process exited normally does not hide the report", async () => {
  const t = await setup();
  const out = await exec({
    cmd: "sh",
    args: ["-c", "echo $$"],
    purpose: "test: a process that has exited",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 2_000,
  });
  const pid = Number(out.stdout.trim());
  writeMarker(t.lockDir, "A-1", pid, 1);
  // Liveness is injected: a reused pid cannot change the result.
  const asked: number[] = [];
  await t.pass((p) => {
    asked.push(p);
    return false;
  });
  expect(asked).toEqual([pid]);
  expect(t.told()).toHaveLength(1);
}, 8_000);

test("a verify killed with SIGKILL leaves its marker, and the report follows", async () => {
  const t = await setup();
  const dir = join(t.lockDir, "verify-running");
  // The shell writes a marker with its own pid, then kills itself: no cleanup runs.
  const killed = await exec({
    cmd: "sh",
    args: [
      "-c",
      `mkdir -p '${dir}' && printf '{"pid": %s, "started_at": 1}' $$ > '${dir}/A-1.json'; kill -9 $$`,
    ],
    purpose: "test: a verify that is killed",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 2_000,
  });
  expect(killed.exitCode).not.toBe(0);
  expect(existsSync(join(dir, "A-1.json"))).toBe(true);
  await t.pass(() => false);
  expect(t.told()).toHaveLength(1);
}, 8_000);
