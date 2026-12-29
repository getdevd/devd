import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A gone session of `role` that died with no reason and has an unread message waiting. */
async function resumed(role: "em" | "operator"): Promise<string[]> {
  const clock = new FakeClock(100 * 3_600_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock, { operatorOn: true });
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
  };
  const name = role === "em" ? "em" : "ops";
  const seed = () =>
    store.insertSession({
      session_id: `s-${role}`,
      name,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: tempDir(),
      status: "gone",
      started_at: 1,
    });
  try {
    seed();
  } catch (e) {
    // A build that does not know the role fails here as a failed assertion.
    expect(String(e)).toBe(`a ${role} session is stored`);
  }
  runner.status_.set(`s-${role}`, "stopped");
  store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: role === "em" ? "owner" : "tl:p",
    to: "em",
    text: "q",
  });
  clock.advance(10 * 60_000);
  await recoverSessionsLocked(deps, {}, null, () => true, new Set(), false);
  return runner.resumes;
}

describe("a missing session is restarted", () => {
  test("the check that resumes a missing EM resumes a missing operator", async () => {
    expect(await resumed("em")).toEqual(["s-em"]);
    expect(await resumed("operator")).toEqual(["s-operator"]);
  });
});
