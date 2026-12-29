/**
 * A refused resume opens one blocker for the TL of the card's project, with a typed cause and
 * remedy; a landed card opens none. Runs the real `resumeSession` on a temporary store.
 * Command: bun test test/unit/sessions/resume-refusal-blocker.test.ts
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;

function world(landed: boolean, allowlist?: readonly string[]) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  store.insertSession({
    session_id: "e",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "f",
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "gone",
    started_at: 1,
  });
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "s",
    state_name: landed ? "In Review" : "In Progress",
    url: "",
    refreshed_at: clock.now(),
  });
  if (landed) store.recordLanding(CardId.parse("A-1"), "a".repeat(40));
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    clock,
    config: {
      projects: {
        p: { repo: "/r", ...(allowlist === undefined ? {} : { issue_allowlist: [...allowlist] }) },
      },
    },
    machines: { f: { slots: 1, ssh: { host: "h", user: "u", key: "/k" } } },
    ensure: async () => ok(undefined),
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  return { store, deps };
}

const req = { session: "e", message: undefined, env: {} };

test("a resume that the allowlist refuses opens one typed blocker; the same refusal again opens no second", async () => {
  const w = world(false, ["A-9"]);
  for (let i = 0; i < 2; i++) {
    const r = await resumeSession(req, w.deps);
    expect(r).toMatchObject({ ok: false, error: { kind: "refused" } });
  }
  const [b, ...rest] = w.store.listBlockers();
  expect(rest).toEqual([]);
  expect(b?.owner).toBe("tl:p");
  expect(b?.cause).toBe("admit.issue-not-listed");
  expect(b?.remedy_kind).toBe("config");
  expect(b?.remedy).toContain("issue_allowlist");
  expect(b?.deadline_at).toBe(START + 30 * 60_000);
});

test("a resume of a landed card is refused and opens no blocker", async () => {
  const w = world(true);
  const r = await resumeSession(req, w.deps);
  expect(r).toMatchObject({ ok: false, error: { kind: "refused" } });
  expect(w.store.listBlockers().map((b) => b.cause)).not.toContain("admit.landed");
  expect(w.store.listBlockers()).toEqual([]);
});

test("a resume of a card whose project TL was stopped opens one admit.project-stopped blocker", async () => {
  const w = world(false);
  w.store.insertSession({
    session_id: "t",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "f",
    runtime: "fake",
    handle: "h2",
    cwd: tempDir(),
    status: "running",
    started_at: 1,
  });
  w.store.recordSessionExit("t", "stop", "owner", { actor: "owner", reason: "test" });
  const r = await resumeSession(req, w.deps);
  expect(r).toMatchObject({ ok: false, error: { kind: "refused" } });
  const [b, ...rest] = w.store.listBlockers();
  expect(rest).toEqual([]);
  expect([b?.owner, b?.cause, b?.remedy_kind]).toEqual(["tl:p", "admit.project-stopped", "config"]);
  expect(b?.remedy).toContain("devd resume tl:p");
});
