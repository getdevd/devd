import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { createLinearTracker, type Send } from "../../../src/trackers/linear.ts";
import type { PriorityLevel, TrackerFactory } from "../../../src/trackers/tracker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
};
const PRIORITY_LEVELS: PriorityLevel[] = ["none", "urgent", "high", "medium", "low"];
const withKey = {
  connections: { one: connection },
  projects: { p: { repo: "/r/o/one", connection: "one", tracker_project: "proj-p" } },
};
const byName = {
  connections: { one: connection },
  projects: { p: { repo: "/r/o/one", connection: "one", tracker_project: "demo 1.5" } },
};
const withoutKey = {
  connections: { one: connection },
  projects: { p: { repo: "/r/o/one", connection: "one" } },
};

function setup(config: unknown = withKey, over?: TrackerFactory) {
  const fake = new FakeTracker([
    { id: "queued", name: "Queued" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", "Queued", "one", "", { rank: 1, projectId: "proj-p", projectName: "demo 1.5" });
  fake.put("A-2", "Queued", "two", "", { rank: 2, projectId: "proj-p", projectName: "demo 1.5" });
  fake.put("A-3", "Queued", "other", "", { projectId: "proj-q" });
  fake.put("A-4", "Queued", "loose", "", { projectId: null });
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(5_000);
  const { factory } = fakeFactory({ one: fake });
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY: "sekret", ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: over ?? factory,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main(["card", ...argv], deps);
    return { code, out, err };
  }
  function session(id: string, role: "engineer" | "tl", project: string) {
    const store = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!store.ok) throw new Error(store.error.kind);
    store.value.insertSession({
      session_id: id,
      name: `${role}:x`,
      role,
      card_id: null,
      project,
      machine: "m",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    store.value.close();
  }
  return { fake, cli, session, home, clock };
}

const ops = (f: FakeTracker) => f.calls.map((c) => c.op);

describe("devd card priority", () => {
  test("the session project selects an authorized priority write", async () => {
    const t = setup();
    t.session("tl-p", "tl", "p");
    const result = await t.cli(["priority", "A-1", "high"], { DEVD_SESSION_ID: "tl-p" });
    expect(result.code).toBe(0);
    expect(t.fake.priorities.get("A-1")).toBe("high");
  });

  test("an authenticated detached TL cannot write in another project", async () => {
    const t = setup({
      connections: { one: connection },
      projects: {
        p: { repo: "/r/o/one", connection: "one", tracker_project: "proj-p" },
        q: { repo: "/r/o/two", connection: "one", tracker_project: "proj-q" },
      },
    });
    t.session("tl-p", "tl", "p");
    const store = Store.open(join(t.home, ".devd", "devd.db"), t.clock);
    if (!store.ok) throw new Error(store.error.kind);
    store.value.setSessionSecretHash("tl-p", hashSessionSecret("valid-secret"));
    store.value.close();
    const result = await t.cli(["priority", "A-3", "high", "--project", "q"], {
      DEVD_HANDOFF_SESSION_ID: "tl-p",
      DEVD_SESSION_SECRET: "valid-secret",
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("only its own project");
    expect(t.fake.priorities.has("A-3")).toBe(false);
  });

  test("an unauthenticated detached TL cannot write", async () => {
    const t = setup();
    t.session("tl-p", "tl", "p");
    const result = await t.cli(["priority", "A-1", "high"], { DEVD_HANDOFF_SESSION_ID: "tl-p" });
    expect(result.code).toBe(1);
    expect(result.err).toContain("DEVD_SESSION_SECRET");
    expect(t.fake.priorities.has("A-1")).toBe(false);
  });

  for (const level of PRIORITY_LEVELS) {
    test(`sets ${level}`, async () => {
      const t = setup();
      const res = await t.cli(["priority", "A-1", level, "--project", "p"]);
      expect(res.code).toBe(0);
      expect(t.fake.calls).toEqual([
        { op: "cardProject", id: "A-1" },
        { op: "setPriority", id: "A-1", level },
      ]);
      expect(t.fake.priorities.get("A-1")).toBe(level);
    });
  }

  test("an unknown level is a usage error with no call", async () => {
    const t = setup();
    expect((await t.cli(["priority", "A-1", "huge", "--project", "p"])).code).toBe(2);
    expect(t.fake.calls).toEqual([]);
  });

  test("a card outside the project, without one, unknown or unreadable is refused", async () => {
    const other = setup();
    const a = await other.cli(["priority", "A-3", "low", "--project", "p"]);
    expect(a.code).toBe(1);
    expect(a.err).toContain("A-3");
    expect(a.err).toContain("proj-q");
    for (const id of ["A-4", "A-9"]) {
      const t = setup();
      const res = await t.cli(["priority", id, "low", "--project", "p"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain(id);
      expect(ops(t.fake)).not.toContain("setPriority");
    }
    const down = setup();
    down.fake.failOps.add("cardProject");
    const res = await down.cli(["priority", "A-1", "low", "--project", "p"]);
    expect(res.code).toBe(1);
    expect(ops(down.fake)).toEqual(["cardProject"]);
  });

  test("tracker_project may hold the project name or the project id", async () => {
    for (const config of [byName, withKey]) {
      const t = setup(config);
      const res = await t.cli(["priority", "A-1", "low", "--project", "p"]);
      expect(res.code).toBe(0);
      expect(t.fake.priorities.get("A-1")).toBe("low");
      const out = await t.cli(["priority", "A-3", "low", "--project", "p"]);
      expect(out.code).toBe(1);
      expect(t.fake.priorities.has("A-3")).toBe(false);
    }
  });

  test("without tracker_project it exits 2 naming the key", async () => {
    const t = setup(withoutKey);
    const res = await t.cli(["priority", "A-1", "low", "--project", "p"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("tracker_project");
    expect(t.fake.calls).toEqual([]);
  });

  test("an engineer session is refused before any call", async () => {
    const t = setup();
    t.session("s1", "engineer", "p");
    const res = await t.cli(["priority", "A-1", "low", "--project", "p"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "s1",
    });
    expect(res.code).toBe(1);
    expect(t.fake.calls).toEqual([]);
  });

  test("a TL of another project is refused before any call", async () => {
    const t = setup();
    t.session("s1", "tl", "q");
    const res = await t.cli(["priority", "A-1", "low", "--project", "p"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "s1",
    });
    expect(res.code).toBe(1);
    expect(t.fake.calls).toEqual([]);
  });

  test("a TL of the project sets the priority once", async () => {
    const t = setup();
    t.session("s1", "tl", "p");
    const res = await t.cli(["priority", "A-1", "low", "--project", "p"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "s1",
    });
    expect(res.code).toBe(0);
    expect(t.fake.calls).toEqual([
      { op: "cardProject", id: "A-1" },
      { op: "setPriority", id: "A-1", level: "low" },
    ]);
    expect(t.fake.priorities.get("A-1")).toBe("low");
  });

  test("the ready order and ranks do not change", async () => {
    const t = setup();
    expect((await t.cli(["priority", "A-2", "urgent", "--project", "p"])).code).toBe(0);
    expect(t.fake.priorities.get("A-2")).toBe("urgent");
    expect(t.fake.cards.get("A-1")?.rank).toBe(1);
    expect(t.fake.cards.get("A-2")?.rank).toBe(2);
    const list = await t.cli(["list", "--ready", "--project", "p"]);
    expect(list.code).toBe(0);
    const ids = list.out.split("\n").map((l) => l.split(" ")[0]);
    expect(ids.filter((i) => i === "A-1" || i === "A-2")).toEqual(["A-1", "A-2"]);
  });

  test("a failed write names the card and prints no success line", async () => {
    const t = setup();
    t.fake.failOps.add("setPriority");
    const res = await t.cli(["priority", "A-1", "high", "--project", "p"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("A-1");
    expect(res.out).toBe("");
    expect(t.fake.priorities.has("A-1")).toBe(false);
  });
});

describe("devd card priority over the Linear adapter", () => {
  const replies = [
    { issueUpdate: { success: false, issue: { id: "u" } } },
    { issueUpdate: { success: true, issue: null } },
    new Error("boom"),
  ];
  for (const [n, reply] of replies.entries()) {
    test(`a failed write (case ${n}) exits 1 with no success line`, async () => {
      const sent: { query: string; variables: Record<string, unknown> }[] = [];
      const send: Send = async (query, variables) => {
        sent.push({ query, variables });
        if (query.includes("DevdCardProject"))
          return { issue: { project: { id: "proj-p", name: "demo 1.5" } } };
        if (reply instanceof Error) throw reply;
        return reply;
      };
      const t = setup(withKey, () => createLinearTracker(connection, send));
      const res = await t.cli(["priority", "A-1", "low", "--project", "p"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("A-1");
      expect(res.out).toBe("");
      expect(sent).toHaveLength(2);
      expect(sent[0]?.query).toContain("issue(id: $id) { project { id name } }");
      expect(sent[0]?.variables).toEqual({ id: "A-1" });
      expect(sent[1]?.query).toContain("issueUpdate(id: $id, input: { priority: $priority })");
      expect(sent[1]?.variables).toEqual({ id: "A-1", priority: 4 });
    });
  }
});

describe("Linear priority", () => {
  function rig(answer: unknown) {
    const sent: { query: string; variables: Record<string, unknown> }[] = [];
    const send: Send = async (query, variables) => {
      sent.push({ query, variables });
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const tracker = createLinearTracker(connection, send);
    expect(typeof tracker.setPriority).toBe("function");
    expect(typeof tracker.cardProject).toBe("function");
    return { sent, tracker };
  }
  const id = LinearId.parse("A-1");

  PRIORITY_LEVELS.forEach((level, n) => {
    test(`sends ${level} as ${n}`, async () => {
      const { sent, tracker } = rig({ issueUpdate: { success: true, issue: { id: "u" } } });
      expect(await tracker.setPriority(id, level)).toEqual({ ok: true, value: undefined });
      expect(sent[0]?.query).toContain("$priority: Int!");
      expect(sent[0]?.query).toContain("issueUpdate(id: $id, input: { priority: $priority })");
      expect(sent[0]?.variables).toEqual({ id: "A-1", priority: n });
    });
  });

  test("an unsaved write is request-failed", async () => {
    for (const answer of [
      { issueUpdate: { success: false, issue: { id: "u" } } },
      { issueUpdate: { success: true, issue: null } },
      new Error("boom"),
    ]) {
      const res = await rig(answer).tracker.setPriority(id, "low");
      expect(res).toMatchObject({ ok: false, error: { kind: "request-failed" } });
    }
  });

  test("cardProject reads the project id and name", async () => {
    const a = rig({ issue: { project: { id: "proj-p", name: "demo 1.5" } } });
    expect(await a.tracker.cardProject(id)).toEqual({
      ok: true,
      value: { id: "proj-p", name: "demo 1.5" },
    });
    expect(a.sent[0]?.query).toContain("issue(id: $id) { project { id name } }");
    expect(await rig({ issue: { project: null } }).tracker.cardProject(id)).toEqual({
      ok: true,
      value: null,
    });
    expect(await rig({ issue: null }).tracker.cardProject(id)).toMatchObject({
      ok: false,
      error: { kind: "not-found" },
    });
    expect(await rig(new Error("Entity not found")).tracker.cardProject(id)).toMatchObject({
      ok: false,
      error: { kind: "not-found" },
    });
    expect(await rig(new Error("down")).tracker.cardProject(id)).toMatchObject({
      ok: false,
      error: { kind: "request-failed" },
    });
  });
});
