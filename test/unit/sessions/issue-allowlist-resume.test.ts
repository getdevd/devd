/** A resume of a retained stopped Engineer honors the project's issue allowlist. */
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

function rig(list: string[] | undefined) {
  const dir = tempDir("devd-allowlist-resume-");
  const clock = new FakeClock(10 * 3_600_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  const cwd = join(dir, "cwd");
  mkdirSync(cwd, { recursive: true });
  const row: NewSession = {
    session_id: "s1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: "s1",
    cwd,
    status: "running",
    started_at: 9 * 3_600_000,
  };
  insertOpen(store, row);
  store.recordSessionExit("s1", "done");
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    config: {
      projects: { p1: { repo: "/r", ...(list === undefined ? {} : { issue_allowlist: list }) } },
    },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  return { runner, deps };
}

const resume = (deps: LifecycleDeps) =>
  resumeSession({ session: "eng:A-1", message: "go", env: {} }, deps);

test("a listed card resumes, and an absent list changes nothing", async () => {
  for (const list of [["A-1"], undefined]) {
    const w = rig(list);
    const res = await resume(w.deps);
    expect(res.ok).toBe(true);
    expect(w.runner.resumes).toHaveLength(1);
  }
});

test("an unlisted card and an empty list refuse the resume and launch nothing", async () => {
  for (const list of [["A-2"], []]) {
    const w = rig(list);
    const res = await resume(w.deps);
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toContain("allowlist");
    expect(w.runner.resumes).toHaveLength(0);
    expect(w.deps.store.getSession("s1")?.status).toBe("gone");
  }
});

test("an owner override still refuses an unlisted card", async () => {
  const w = rig(["A-2"]);
  const res = await resumeSession(
    { session: "eng:A-1", message: "go", env: {}, override: { actor: "owner", reason: "x" } },
    w.deps,
  );
  expect(res.ok).toBe(false);
  expect(w.runner.resumes).toHaveLength(0);
});
