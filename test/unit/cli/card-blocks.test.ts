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
import { createLinearTracker, type Send } from "../../../src/trackers/linear.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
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
const withKey = {
  connections: { one: connection },
  projects: {
    p: { repo: "/r/o/one", connection: "one", teams: ["A", "B"], tracker_project: "proj-p" },
  },
};
const byName = {
  connections: { one: connection },
  projects: {
    p: { repo: "/r/o/one", connection: "one", teams: ["A", "B"], tracker_project: "demo 1.5" },
  },
};
const withoutKey = {
  connections: { one: connection },
  projects: { p: { repo: "/r/o/one", connection: "one", teams: ["A", "B"] } },
};

function setup(config: unknown = withKey, over?: TrackerFactory) {
  const fake = new FakeTracker([
    { id: "queued", name: "Queued" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", "Doing", "one", "", { rank: 1, projectId: "proj-p", projectName: "demo 1.5" });
  fake.put("A-2", "Queued", "two", "", { rank: 2, projectId: "proj-p", projectName: "demo 1.5" });
  fake.put("B-9", "Queued", "other", "", { projectId: "proj-q" });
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
  return { fake, cli, session };
}

const ops = (f: FakeTracker) => f.calls.map((c) => c.op);
const writes = (f: FakeTracker) =>
  f.calls.filter((c) => c.op === "addBlocks" || c.op === "removeBlocks");
const args = (verb: string, a: string, b: string) => [verb, a, "--blocks", b, "--project", "p"];

describe("devd card block and unblock", () => {
  test("block and unblock change the ready list, and repeat as no-ops", async () => {
    const t = setup();
    const ready = async () => (await t.cli(["list", "--ready", "--project", "p"])).out;
    expect(await ready()).toContain("A-2");
    t.fake.calls.length = 0;
    const a = await t.cli(args("block", "A-1", "A-2"));
    expect(a.code).toBe(0);
    expect(a.out).not.toContain("already linked");
    expect(t.fake.calls.filter((c) => c.op === "addBlocks")).toEqual([
      { op: "addBlocks", id: "A-1", other: "A-2" },
    ]);
    expect(t.fake.links).toEqual([{ blocker: "A-1", blocked: "A-2" }]);
    expect(await ready()).not.toContain("A-2");
    const b = await t.cli(args("block", "A-1", "A-2"));
    expect(b.code).toBe(0);
    expect(b.out).toContain("already linked");
    expect(t.fake.links).toHaveLength(1);
    t.fake.calls.length = 0;
    const c = await t.cli(args("unblock", "A-1", "A-2"));
    expect(c.code).toBe(0);
    expect(t.fake.calls.filter((x) => x.op === "removeBlocks")).toEqual([
      { op: "removeBlocks", id: "A-1", other: "A-2" },
    ]);
    expect(await ready()).toContain("A-2");
    const d = await t.cli(args("unblock", "A-1", "A-2"));
    expect(d.code).toBe(0);
    expect(d.out).toContain("not linked");
    expect(t.fake.links).toEqual([]);
  });

  test("a card outside the project, without one, unknown or unreadable is refused", async () => {
    for (const verb of ["block", "unblock"]) {
      const pairs: [string, string][] = [
        ["A-1", "B-9"],
        ["B-9", "A-1"],
      ];
      for (const [x, y] of pairs) {
        const t = setup();
        const res = await t.cli(args(verb, x, y));
        expect(res.code).toBe(1);
        expect(res.err).toContain("B-9");
        expect(res.err).toContain("proj-q");
        expect(writes(t.fake)).toEqual([]);
      }
      const reasons: [string, string][] = [
        ["A-4", "no project"],
        ["A-9", "not found"],
      ];
      for (const [bad, reason] of reasons) {
        const t = setup();
        const res = await t.cli(args(verb, "A-1", bad));
        expect(res.code).toBe(1);
        expect(res.err).toContain(bad);
        expect(res.err).toContain(reason);
        expect(writes(t.fake)).toEqual([]);
      }
      const down = setup();
      down.fake.failOps.add("cardProject");
      const res = await down.cli(args(verb, "A-1", "A-2"));
      expect(res.code).toBe(1);
      expect(res.err).toContain("A-1");
      expect(res.err).toContain("the fake tracker is down");
      expect(writes(down.fake)).toEqual([]);
    }
  });

  test("tracker_project may hold the project name or the project id", async () => {
    for (const config of [byName, withKey]) {
      const t = setup(config);
      expect((await t.cli(args("block", "A-1", "A-2"))).code).toBe(0);
      expect(t.fake.links).toEqual([{ blocker: "A-1", blocked: "A-2" }]);
      expect((await t.cli(args("unblock", "A-1", "A-2"))).code).toBe(0);
      expect(t.fake.links).toEqual([]);
      const out = await t.cli(args("block", "A-1", "B-9"));
      expect(out.code).toBe(1);
      expect(out.err).toContain("B-9");
      expect(t.fake.links).toEqual([]);
    }
  });

  test("without tracker_project, or for the same card, it exits 2 with no call", async () => {
    for (const verb of ["block", "unblock"]) {
      const t = setup(withoutKey);
      const res = await t.cli(args(verb, "A-1", "A-2"));
      expect(res.code).toBe(2);
      expect(res.err).toContain("tracker_project");
      expect(t.fake.calls).toEqual([]);
      const same = setup();
      expect((await same.cli(args(verb, "A-1", "A-1"))).code).toBe(2);
      expect(same.fake.calls).toEqual([]);
    }
  });

  test("an engineer or a TL of another project is refused; a TL of the project works", async () => {
    for (const verb of ["block", "unblock"]) {
      const callers: ["engineer" | "tl", string][] = [
        ["engineer", "p"],
        ["tl", "q"],
      ];
      for (const [role, project] of callers) {
        const t = setup();
        t.session("s1", role, project);
        const res = await t.cli(args(verb, "A-1", "A-2"), {
          DEVD_SESSION_SECRET: "test-secret",
          DEVD_SESSION_ID: "s1",
        });
        expect(res.code).toBe(1);
        expect(t.fake.calls).toEqual([]);
      }
    }
    const t = setup();
    t.session("s1", "tl", "p");
    const env = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" };
    const a = await t.cli(args("block", "A-1", "A-2"), env);
    expect(a.code).toBe(0);
    expect(t.fake.links).toEqual([{ blocker: "A-1", blocked: "A-2" }]);
    expect((await t.cli(args("block", "A-1", "A-2"), env)).out).toContain("already linked");
    expect((await t.cli(args("unblock", "A-1", "A-2"), env)).code).toBe(0);
    expect((await t.cli(args("unblock", "A-1", "A-2"), env)).out).toContain("not linked");
    expect(t.fake.links).toEqual([]);
  });

  test("a failed write exits 1 with no success line and no change", async () => {
    const t = setup();
    t.fake.failOps.add("addBlocks");
    const a = await t.cli(args("block", "A-1", "A-2"));
    expect(a.code).toBe(1);
    expect(a.err).toContain("the fake tracker is down");
    expect(a.out).toBe("");
    expect(t.fake.links).toEqual([]);
    t.fake.links.push({ blocker: "A-1", blocked: "A-2" });
    t.fake.failOps.add("removeBlocks");
    const b = await t.cli(args("unblock", "A-1", "A-2"));
    expect(b.code).toBe(1);
    expect(b.err).toContain("the fake tracker is down");
    expect(b.out).toBe("");
    expect(t.fake.links).toHaveLength(1);
    expect(ops(t.fake)).toContain("removeBlocks");
  });
});

describe("Linear blocks links", () => {
  type Rel = { id: string; type: string; to: string };
  const uuids: Record<string, string> = { "A-1": "u1", "A-2": "u2", "A-3": "u3" };
  const mutations = (s: Sent[]) => s.filter((x) => x.query.includes("mutation"));
  type Sent = { query: string; variables: Record<string, unknown> };
  function relationPage(pages: (Rel[] | Error)[], after: unknown) {
    const n = after === null ? 0 : Number(after);
    const page = pages[n];
    if (page === undefined || page instanceof Error) throw page ?? new Error("no page");
    const nodes = page.map((r) => ({
      id: r.id,
      type: r.type,
      relatedIssue: { id: uuids[r.to] ?? "x", identifier: r.to },
    }));
    const pageInfo = { hasNextPage: n + 1 < pages.length, endCursor: String(n + 1) };
    return { issue: { id: "u1", relations: { nodes, pageInfo } } };
  }
  function answer(query: string, opts: { target?: "unknown" | Error; fail?: boolean }) {
    if (query.includes("DevdIssueUuid")) {
      if (opts.target instanceof Error) throw opts.target;
      return { issue: opts.target === "unknown" ? null : { id: "u2" } };
    }
    const success = opts.fail !== true;
    return query.includes("issueRelationCreate")
      ? { issueRelationCreate: { success } }
      : { issueRelationDelete: { success } };
  }
  function rig(
    pages: (Rel[] | Error)[],
    opts: { target?: "unknown" | Error; fail?: boolean } = {},
  ) {
    const sent: Sent[] = [];
    const send: Send = async (query, variables) => {
      sent.push({ query, variables });
      return query.includes("DevdRelations")
        ? relationPage(pages, variables.after)
        : answer(query, opts);
    };
    return { sent, tracker: createLinearTracker(connection, send) };
  }
  const [a1, a2] = [LinearId.parse("A-1"), LinearId.parse("A-2")];
  const hasWrites = (t: Partial<Record<"addBlocks" | "removeBlocks", unknown>>) => {
    expect(typeof t.addBlocks).toBe("function");
    expect(typeof t.removeBlocks).toBe("function");
  };
  const decoys: Rel[] = [
    { id: "r1", type: "related", to: "A-2" },
    { id: "r2", type: "blocks", to: "A-3" },
  ];

  test("addBlocks creates one blocks relation with the two UUIDs", async () => {
    const { sent, tracker } = rig([decoys]);
    hasWrites(tracker);
    expect(await tracker.addBlocks(a1, a2)).toEqual({ ok: true, value: "written" });
    const [m] = mutations(sent);
    expect(mutations(sent)).toHaveLength(1);
    expect(m?.query).toContain("type: blocks");
    expect(m?.query).toContain("issueId: $issue, relatedIssueId: $related");
    expect(m?.variables).toEqual({ issue: "u1", related: "u2" });
  });

  test("a match on the second page is found; remove deletes only it", async () => {
    const pages = [decoys, [{ id: "r3", type: "blocks", to: "A-2" }]];
    const a = rig(pages);
    hasWrites(a.tracker);
    expect(await a.tracker.addBlocks(a1, a2)).toEqual({ ok: true, value: "unchanged" });
    expect(mutations(a.sent)).toEqual([]);
    const b = rig(pages);
    expect(await b.tracker.removeBlocks(a1, a2)).toEqual({ ok: true, value: "written" });
    expect(mutations(b.sent)).toHaveLength(1);
    expect(mutations(b.sent)[0]?.variables).toEqual({ relation: "r3" });
  });

  test("removeBlocks with no match sends no mutation", async () => {
    const { sent, tracker } = rig([decoys]);
    hasWrites(tracker);
    expect(await tracker.removeBlocks(a1, a2)).toEqual({ ok: true, value: "unchanged" });
    expect(mutations(sent)).toEqual([]);
  });

  test("failed reads and unsaved writes send no mutation or fail", async () => {
    const page2 = rig([decoys, new Error("down")]);
    hasWrites(page2.tracker);
    expect((await page2.tracker.addBlocks(a1, a2)).ok).toBe(false);
    expect((await rig([decoys, new Error("down")]).tracker.removeBlocks(a1, a2)).ok).toBe(false);
    expect(mutations(page2.sent)).toEqual([]);
    const unknown = rig([decoys], { target: "unknown" });
    expect(await unknown.tracker.addBlocks(a1, a2)).toMatchObject({
      ok: false,
      error: { kind: "not-found" },
    });
    expect(mutations(unknown.sent)).toEqual([]);
    const down = rig([decoys], { target: new Error("down") });
    expect((await down.tracker.addBlocks(a1, a2)).ok).toBe(false);
    expect(mutations(down.sent)).toEqual([]);
    expect(await rig([decoys], { fail: true }).tracker.addBlocks(a1, a2)).toMatchObject({
      ok: false,
      error: { kind: "request-failed" },
    });
    const del = [[{ id: "r3", type: "blocks", to: "A-2" }]];
    expect(await rig(del, { fail: true }).tracker.removeBlocks(a1, a2)).toMatchObject({
      ok: false,
      error: { kind: "request-failed" },
    });
  });
});
