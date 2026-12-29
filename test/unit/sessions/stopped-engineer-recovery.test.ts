import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ExitReason, type NewSession, Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverFor, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TL_EM: readonly ("tl" | "em")[] = ["tl", "em"];
const KINDS: readonly ("message" | "notice")[] = ["message", "notice"];
type Role = "engineer" | "tl" | "em";

/** The messages a test leaves pending: an ordinary one, or an Engineer-ended notice from devd. */
const NOTICES: Record<"message" | "notice", { from: string; text: string }> = {
  message: { from: "owner", text: "go" },
  notice: { from: "devd", text: "eng:A-1 ended: its work is done" },
};

/** A store, a stub runner and a gone-or-running row of `role`, ready for messages. */
function rigOf(role: Role, reason: string | null) {
  const dir = tempDir("devd-stopped-recovery-");
  mkdirSync(join(dir, ".devd"), { recursive: true });
  const clock = new FakeClock(10 * 3_600_000);
  const opened = Store.open(join(dir, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const name = role === "engineer" ? "eng:A-1" : `${role}:p1`;
  const cwd = join(dir, "cwd");
  mkdirSync(cwd, { recursive: true });
  const row: NewSession = {
    session_id: "s1",
    name,
    role,
    card_id: role === "engineer" ? "A-1" : null,
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: "s1",
    cwd,
    status: reason === null ? "gone" : "running",
    started_at: 9 * 3_600_000,
  };
  insertOpen(store, row);
  if (reason !== null) store.recordSessionExit("s1", ExitReason.parse(reason));
  return { store, runner, deps, clock, name, home: dir };
}

/** Whether `recoverFor` resumes a gone session of `role` that ended with `reason` and has one message. */
async function resumed(role: Role, reason: string | null, kind: keyof typeof NOTICES = "message") {
  const { store, runner, deps, clock, name } = rigOf(role, reason);
  store.addMessage({ kind: "session-tell", type: "message", to: name, ...NOTICES[kind] });
  clock.advance(10 * 60_000);
  await recoverFor(name, deps, {});
  return runner.resumes.length;
}

describe("recovery of a gone session with a pending message", () => {
  test("a stopped Engineer gets none; with no exit reason it gets a message resume", async () => {
    expect(await resumed("engineer", "stop")).toBe(0);
    expect(await resumed("engineer", null)).toBe(1);
  });

  test("done and wall-time Engineers keep their rules", async () => {
    expect(await resumed("engineer", "done")).toBe(1);
    expect(await resumed("engineer", "wall-time")).toBe(0);
  });

  test("a stopped TL or EM stays stopped; with another exit reason it resumes", async () => {
    for (const role of TL_EM) {
      for (const kind of KINDS) {
        expect(await resumed(role, "stop", kind)).toBe(0);
        expect(await resumed(role, "wall-time", kind)).toBe(1);
        expect(await resumed(role, null, kind)).toBe(1);
      }
    }
  });

  test("items that arrive after the stop leave a TL or EM gone on every tick until devd resume", async () => {
    for (const role of TL_EM) {
      const { store, runner, deps, clock, name, home } = rigOf(role, "stop");
      for (const kind of KINDS)
        store.addMessage({ kind: "session-tell", type: "message", to: name, ...NOTICES[kind] });
      for (let i = 0; i < 3; i++) {
        clock.advance(10 * 60_000);
        await recoverFor(name, deps, {});
      }
      expect(runner.resumes).toHaveLength(0);
      expect(store.getSession("s1")?.status).toBe("gone");
      const res = await resumeSession({ session: name, message: undefined, env: {} }, deps);
      expect(res.ok).toBe(true);
      expect(runner.resumes).toHaveLength(1);
      // The stub runner keeps no secret; the resumed session holds the shared test secret.
      store.setSessionSecretHash("s1", hashSessionSecret("test-secret"));
      // The prompt hook lists both messages and acks none.
      let out = "";
      await main(
        ["hook", "UserPromptSubmit"],
        depsFor(
          {
            home,
            clock,
            env: { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1", DEVD_ROLE: role },
            stdin: "{}",
          },
          (t) => {
            out += t;
          },
          () => {},
        ),
      );
      expect(out).toContain(NOTICES.message.text);
      expect(out).toContain(NOTICES.notice.text);
      const pending = store.pendingMessages([name, "s1"]);
      expect(pending.map((m) => m.text)).toContain(NOTICES.message.text);
      expect(pending.map((m) => m.text)).toContain(NOTICES.notice.text);
    }
  });
});
