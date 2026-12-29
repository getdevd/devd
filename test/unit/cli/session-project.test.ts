import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { projectCallerId, sessionProject } from "../../../src/cli/session-project.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("session project comes from the exact session, with explicit override and handoff", () => {
  const home = tempDir("project-selection-");
  mkdirSync(join(home, ".devd"));
  const clock = new FakeClock(1000);
  const config: Config = { projects: { alpha: { repo: "/a" }, beta: { repo: "/b" } } };
  const db = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!db.ok) throw new Error(db.error.kind);
  db.value.insertSession({
    session_id: "s1",
    name: "tl:alpha",
    role: "tl",
    card_id: null,
    project: "alpha",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/a",
    status: "running",
    started_at: 1,
  });
  db.value.insertSession({
    session_id: "empty",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/a",
    status: "running",
    started_at: 2,
  });
  db.value.insertSession({
    session_id: "stale",
    name: "tl:old",
    role: "tl",
    card_id: null,
    project: "old",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/a",
    status: "running",
    started_at: 3,
  });
  db.value.close();
  const deps = { clock, env: { HOME: home, DEVD_SESSION_ID: "s1", DEVD_PROJECT: "beta" } };
  expect(sessionProject(config, join(home, ".devd"), deps)).toEqual({ project: "alpha" });
  expect(sessionProject(config, join(home, ".devd"), deps, "beta")).toEqual({ project: "beta" });
  expect(sessionProject(config, join(home, ".devd"), deps, "missing").error).toContain("missing");
  const handoff = { ...deps, env: { HOME: home, DEVD_HANDOFF_SESSION_ID: "s1" } };
  expect(projectCallerId(handoff.env)).toBe("s1");
  expect(sessionProject(config, join(home, ".devd"), handoff)).toEqual({ project: "alpha" });
  expect(
    sessionProject(config, join(home, ".devd"), { ...deps, env: { DEVD_SESSION_ID: "missing" } })
      .error,
  ).toContain("not a known session");
});

test("a session without a project falls through and a removed project refuses", () => {
  const home = tempDir("project-selection-legacy-");
  mkdirSync(join(home, ".devd"));
  const clock = new FakeClock(1000);
  const config: Config = { projects: { alpha: { repo: "/a" } } };
  const db = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!db.ok) throw new Error(db.error.kind);
  const rows: [string, string | null][] = [
    ["no-project", null],
    ["removed", "old"],
  ];
  for (const [session_id, project] of rows) {
    db.value.insertSession({
      session_id,
      name: session_id,
      role: "em",
      card_id: null,
      project,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/a",
      status: "running",
      started_at: 1,
    });
  }
  db.value.close();
  expect(
    sessionProject(config, join(home, ".devd"), { clock, env: { DEVD_SESSION_ID: "no-project" } }),
  ).toEqual({});
  expect(
    sessionProject(config, join(home, ".devd"), { clock, env: { DEVD_SESSION_ID: "removed" } })
      .error,
  ).toContain("old");
});
