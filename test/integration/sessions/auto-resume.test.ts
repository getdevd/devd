import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import {
  ExitReason,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  type NewSession,
  Store,
} from "../../../src/core/store.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Engineer A-1 spawned; its process ended by itself and the row says so (gone, no reason). */
async function crashed() {
  const t = await engineerRepo();
  await t.spawn("A-1");
  t.runner.kill(ID1);
  t.db((s) => s.recordSessionExit(ID1, null));
  return t;
}

const row = (t: Awaited<ReturnType<typeof engineerRepo>>, id = ID1) =>
  t.db((s) => s.getSession(id));

function extra(t: Awaited<ReturnType<typeof engineerRepo>>, over: Partial<NewSession>) {
  const base: NewSession = {
    session_id: "x",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "x",
    cwd: t.repo.dir,
    status: "running",
    started_at: 1,
  };
  return { ...base, ...over };
}

/** The session.auto-resume events: the session id and the cause of each. */
function autoResumes(t: Awaited<ReturnType<typeof engineerRepo>>) {
  return t
    .db((s) => s.listEvents())
    .filter((e) => e.kind === "session.auto-resume")
    .map((e) => ({ session: e.data.session, cause: e.data.cause }));
}

async function tellAndRecover(
  t: Awaited<ReturnType<typeof engineerRepo>>,
  to: string,
  text: string,
  held = false,
) {
  const sent = await t.detachedTell(["tell", to, text]);
  // A held exit is not resumed by devd, so the send says the message is not delivered.
  expect(sent.code).toBe(held ? 1 : 0);
  if (held) expect(sent.err).toContain("not delivered");
  else expect(sent.err).toBe("");
  expect(sent.launched).toEqual([]);
  const recovered = await t.cli(["tick"]);
  expect(recovered.code).toBe(0);
  return { sent, recovered };
}

describe("automatic resume", () => {
  test("a failed crash resume keeps the message and retries on a later tick", async () => {
    const t = await crashed();
    t.runner.failingResumes = 1;
    expect((await t.detachedTell(["tell", "eng:A-1", "retry after crash"])).code).toBe(0);
    await t.cli(["tick"]);
    expect(row(t)).toMatchObject({ status: "gone", exit_reason: null, auto_resumes: 0 });
    expect(t.db((s) => s.pendingMessages(["eng:A-1"])).map((m) => m.text)).toContain(
      "retry after crash",
    );
    expect(autoResumes(t)).toEqual([]);
    await t.cli(["tick"]);
    expect(t.runner.resumes).toHaveLength(2);
    expect(t.runner.resumes[1]?.spec.firstMessage).toContain("retry after crash");
    expect(row(t)).toMatchObject({ status: "running", auto_resumes: 1 });
  });

  test("a local resume carries current review findings", async () => {
    const t = await crashed();
    await t.commit("A-1", "change.txt", "change", "change");
    const key = await t.repo.key(t.worktree("A-1"));
    t.db((s) =>
      s.recordReviewVerdict({
        card_id: "A-1",
        base_commit: key.base,
        head_tree: key.tree,
        round: 1,
        verdict: "FAIL",
        findings: JSON.stringify([{ id: "F-123", severity: "high" }]),
      }),
    );
    const previous = t.db((s) => ({
      attempt: s.sessionAttempt(ID1),
      resumes: s.sessionEvents(ID1).filter((e) => e.kind === "session.resume").length,
      resets: s.eventsOfKind("resume.reset").filter((e) => e.data.session === ID1).length,
      budget: s.reviewBudget("A-1"),
    }));
    const { sent: delivered } = await tellAndRecover(t, "eng:A-1", "use blue");
    expect(delivered).toMatchObject({ code: 0, out: "queued 2\n", err: "" });
    const prompt = t.runner.resumes[0]?.spec.firstMessage ?? "";
    expect(prompt).toContain("Review: unmet; findings: F-123; run devd review --card A-1");
    expect(prompt).toContain("use blue");
    expect(prompt).toContain("C1 | kind: pre-merge | assert: It greets.");
    expect(prompt).toContain("Delivery: unknown; the card has not landed");
    expect(t.db((s) => s.reviewBudget("A-1"))).toEqual(previous.budget);
    expect(t.db((s) => s.getFirstPrompt("eng:A-1"))).toBeNull();
    const resumes = t.db((s) => s.sessionEvents(ID1)).filter((e) => e.kind === "session.resume");
    expect(resumes).toHaveLength(previous.resumes + 1);
    expect(t.db((s) => s.sessionAttempt(ID1))).toBe(resumes.at(-1)?.id ?? 0);
    expect(resumes.at(-1)?.id ?? 0).toBeGreaterThan(previous.attempt);
    expect(
      t.db((s) => s.eventsOfKind("resume.reset")).filter((e) => e.data.session === ID1),
    ).toHaveLength(previous.resets);
    expect(row(t)).toMatchObject({ status: "running", auto_resumes: 1 });
    expect(t.reviewer.prompts).toHaveLength(0);
  });
  test("a local resume labels a review on the same branch with an older key historical", async () => {
    const t = await crashed();
    await t.commit("A-1", "change.txt", "first", "first");
    const branch = await t.repo.gitIn(t.worktree("A-1"), ["branch", "--show-current"]);
    const oldKey = await t.repo.key(t.worktree("A-1"));
    t.db((s) =>
      s.recordReviewVerdict({
        card_id: "A-1",
        base_commit: oldKey.base,
        head_tree: oldKey.tree,
        round: 1,
        verdict: "PASS",
        findings: "[]",
      }),
    );
    await t.commit("A-1", "change.txt", "second", "second");
    const newKey = await t.repo.key(t.worktree("A-1"));
    expect(await t.repo.gitIn(t.worktree("A-1"), ["branch", "--show-current"])).toBe(branch);
    expect(newKey.tree).not.toBe(oldKey.tree);
    await tellAndRecover(t, "eng:A-1", "continue");
    const prompt = t.runner.resumes[0]?.spec.firstMessage ?? "";
    expect(prompt).toContain("Review: unknown; historical PASS");
    expect(prompt).not.toContain("Review: satisfied");
    expect(prompt).toContain("devd review --card A-1");
  });

  test("a local resume accepts the current review predicate", async () => {
    const t = await crashed();
    await t.commit("A-1", "change.txt", "change", "change");
    const key = await t.repo.key(t.worktree("A-1"));
    t.db((s) =>
      s.recordReviewVerdict({
        card_id: "A-1",
        base_commit: key.base,
        head_tree: key.tree,
        round: 1,
        verdict: "PASS",
        findings: "[]",
      }),
    );
    await tellAndRecover(t, "eng:A-1", "continue");
    expect(t.runner.resumes[0]?.spec.firstMessage).toContain("Review: satisfied");
    expect(t.reviewer.prompts).toHaveLength(0);
  });

  test("a message for a gone session resumes it with the message text", async () => {
    const t = await crashed();
    const previous = t.db((s) => ({
      attempt: s.sessionAttempt(ID1),
      resumes: s.sessionEvents(ID1).filter((e) => e.kind === "session.resume").length,
      resets: s.eventsOfKind("resume.reset").filter((e) => e.data.session === ID1).length,
    }));
    const { sent: res } = await tellAndRecover(t, "eng:A-1", "use blue");
    expect(res).toMatchObject({ code: 0, out: "queued 2\n", err: "" });
    expect(t.runner.resumes).toHaveLength(1);
    expect(t.runner.resumes[0]?.spec.firstMessage).toContain("use blue");
    expect(t.runner.resumes[0]?.spec.firstMessage).toContain("devd ack");
    expect(t.runner.resumes[0]?.spec.firstMessage).toContain(
      "Review: unknown; run devd review --card A-1",
    );
    expect(t.runner.resumes[0]?.spec.firstMessage).toContain(
      "Verification: unknown (ship carry readiness unavailable); run devd verify --card A-1 --check .devd/check.json",
    );
    expect(t.runner.resumes[0]?.spec.firstMessage).toContain(
      "Full verification: unknown (ship carry readiness unavailable); run devd verify --full --card A-1",
    );
    expect(t.runner.resumes[0]?.spec.firstMessage).toContain(
      "Delivery: unknown; the card has not landed",
    );
    const resumes = t.db((s) => s.sessionEvents(ID1)).filter((e) => e.kind === "session.resume");
    expect(resumes).toHaveLength(previous.resumes + 1);
    expect(t.db((s) => s.sessionAttempt(ID1))).toBe(resumes.at(-1)?.id ?? 0);
    expect(resumes.at(-1)?.id ?? 0).toBeGreaterThan(previous.attempt);
    expect(
      t.db((s) => s.eventsOfKind("resume.reset")).filter((e) => e.data.session === ID1),
    ).toHaveLength(previous.resets);
    expect(t.db((s) => s.getFirstPrompt("eng:A-1"))).toBeNull();
    expect(row(t)).toMatchObject({ status: "running", auto_resumes: 1, idle_since: null });
    expect(autoResumes(t)).toEqual([{ session: ID1, cause: "message" }]);
  });

  test("an automatic resume at the box cap is refused; with room it holds a slot with the server pid", async () => {
    const t = await crashed();
    Reflect.deleteProperty(t.env, "DEVD_BOX_MAX_CHILDREN");
    writeFileSync(join(t.repo.home, ".devd", "box.json"), JSON.stringify({ max_children: 1 }));
    mkdirSync(join(t.box.dir, "slots"), { recursive: true });
    writeFileSync(join(t.box.dir, "slots", "other.1"), "other\n4321\n");
    t.box.ports.alive.add(4321);
    await tellAndRecover(t, "eng:A-1", "use blue");
    expect(t.runner.resumes).toHaveLength(0);
    expect(row(t)).toMatchObject({ status: "gone" });
    expect(readdirSync(join(t.box.dir, "slots"))).toEqual(["other.1"]);

    t.box.ports.alive.delete(4321);
    t.box.ports.servers.set(ID1, 6161);
    t.box.ports.alive.add(6161);
    await tellAndRecover(t, "eng:A-1", "use blue");
    expect(t.runner.resumes).toHaveLength(1);
    const held = readdirSync(join(t.box.dir, "slots")).filter((f) => f !== "other.1");
    expect(held).toHaveLength(1);
    expect(existsSync(join(t.box.dir, "slots", held[0] ?? ""))).toBe(true);
    expect(readFileSync(join(t.box.dir, "slots", held[0] ?? ""), "utf8")).toBe("eng:A-1\n6161\n");
  });

  test("a message for a live session that is not idle changes nothing", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    await tellAndRecover(t, "eng:A-1", "hi");
    expect(t.runner.stops).toEqual([]);
    expect(t.runner.resumes).toEqual([]);
  });

  test("a dead Engineer is left to tick: devd sessions resumes and tells nothing", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    t.runner.kill(ID1);
    const res = await t.cli(["sessions"]);
    expect(res.code).toBe(0);
    expect(t.runner.resumes).toEqual([]);
    expect(autoResumes(t)).toEqual([]);
    expect(row(t)).toMatchObject({ status: "gone", auto_resumes: 0, exit_reason: null });
    expect(
      t.db((s) => s.messagesOf(["tl:p1"])).filter((m) => m.text.includes("second time")),
    ).toEqual([]);
    expect((await t.cli(["resume", "eng:A-1"])).code).toBe(0);
    expect(row(t)).toMatchObject({ status: "running" });

    for (const reason of [ExitReason.parse("done"), ExitReason.parse("wall-time")]) {
      const u = await engineerRepo();
      await u.spawn("A-1");
      u.runner.kill(ID1);
      u.db((s) => s.recordSessionExit(ID1, reason));
      await u.cli(["sessions"]);
      expect(u.runner.resumes).toEqual([]);
    }
  });

  test("a session on another machine is not touched", async () => {
    const t = await engineerRepo();
    t.db((s) => {
      s.insertSession(extra(t, { session_id: "far", machine: "box2" }));
      s.recordSessionExit("far", null);
    });
    await tellAndRecover(t, "eng:A-1", "hi");
    await t.cli(["sessions"]);
    expect(t.runner.resumes).toEqual([]);
    expect(row(t, "far")?.status).toBe("gone");
  });

  test("tick resumes a wall-time session with pending mail once and carries the message", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    t.db((s) => s.recordSessionExit(ID1, "wall-time"));
    await tellAndRecover(t, "eng:A-1", "hi", true);
    expect(t.runner.resumes).toHaveLength(1);
    expect(t.runner.resumes[0]?.spec.firstMessage).toContain("hi");
    expect(autoResumes(t)).toEqual([{ session: ID1, cause: "crash" }]);
    expect(t.db((s) => s.pendingMessages(["eng:A-1"])).map((m) => m.text)).toContain("hi");
    t.runner.kill(ID1);
    t.db((s) => s.recordSessionExit(ID1, "wall-time"));
    expect((await t.cli(["tick"])).code).toBe(0);
    expect(t.runner.resumes).toHaveLength(1);
    expect(row(t)).toMatchObject({ status: "gone", exit_reason: "wall-time", auto_resumes: 1 });
  });

  test("tick does not resume the Engineer of a parked card; an unpark lets it resume", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    t.runner.kill(ID1);
    t.db((s) => s.recordSessionExit(ID1, "wall-time"));
    const park = await t.cli([
      "card",
      "park",
      "A-1",
      "--reason",
      "run elsewhere",
      "--project",
      "p1",
    ]);
    expect(park.code).toBe(0);
    await t.cli(["tell", "eng:A-1", "hi"]);
    expect((await t.cli(["tick"])).code).toBe(0);
    expect(t.runner.resumes).toHaveLength(0);
    expect((await t.cli(["card", "unpark", "A-1", "--project", "p1"])).code).toBe(0);
    expect((await t.cli(["tick"])).code).toBe(0);
    expect(t.runner.resumes).toHaveLength(1);
  });

  test("a park refuses a manual spawn and a manual resume; an override or an unpark admits", async () => {
    const t = await engineerRepo();
    const park = ["card", "park", "A-1", "--reason", "owner hold", "--project", "p1"];
    const parked = "card A-1 is parked in project p1";
    expect((await t.cli(park)).code).toBe(0);
    const spawned = await t.cli(["spawn", "engineer", "--card", "A-1", "--project", "p1"]);
    expect(spawned.code).toBe(1);
    expect(spawned.err).toContain(parked);
    expect(spawned.err).toContain("devd card unpark A-1 --project p1");
    expect(spawned.err).toContain("nothing was created");
    expect(t.runner.specs).toHaveLength(0);
    t.db((s) => expect(s.listSessions()).toHaveLength(0));
    expect((await t.cli(["card", "unpark", "A-1", "--project", "p1"])).code).toBe(0);
    await t.spawn("A-1");
    t.runner.kill(ID1);
    t.db((s) => s.recordSessionExit(ID1, "wall-time"));
    expect((await t.cli(park)).code).toBe(0);
    for (let i = 0; i < 2; i++) {
      const resumed = await t.cli(["resume", "eng:A-1"]);
      expect(resumed.code).toBe(1);
      expect(resumed.err).toContain(parked);
    }
    expect(t.runner.resumes).toHaveLength(0);
    t.db((s) => expect(s.eventsOfKind("session.resume-refused")).toHaveLength(1));
    const forced = await t.cli(["resume", "eng:A-1", "--override", "--reason", "owner said go"]);
    expect(forced.code).toBe(0);
    expect(t.runner.resumes).toHaveLength(1);
  });

  test("a message to a session id reaches a gone session", async () => {
    const t = await crashed();
    await tellAndRecover(t, ID1, "by id");
    expect(t.runner.resumes).toHaveLength(1);
  });
});

describe("migration 12", () => {
  test("a version 11 store with a session opens at version 12 with idle_since null and auto_resumes 0", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path, { create: true, strict: true });
    for (const m of MIGRATIONS.filter((m) => m.version <= 11)) db.run(m.sql);
    db.run("PRAGMA user_version = 11");
    db.run(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
        cwd, status, started_at) VALUES ('s1', 'eng:A-1', 'engineer', 'A-1', NULL, 'hq', 'claude',
        'h', '/w', 'running', 1)`,
    );
    db.close();
    const store = Store.open(path, new FakeClock(5_000));
    if (!store.ok) throw new Error(store.error.kind);
    expect(store.value.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(store.value.getSession("s1")).toMatchObject({ idle_since: null, auto_resumes: 0 });
    store.value.close();
  });
});

describe("the poll tells a cleared Engineer that its block is cleared", () => {
  /** A spawned Engineer that hit the review cap and ended blocked; `reason` is the block event's reason. */
  async function capBlocked(reason: string | null) {
    const t = await engineerRepo();
    await t.spawn("A-1");
    t.runner.kill(ID1);
    t.db((s) => {
      for (let i = 1; i <= 3; i++)
        s.recordReviewVerdict({
          card_id: "A-1",
          base_commit: "b",
          head_tree: `tree-${i}`,
          round: i,
          verdict: "FAIL",
          findings: "[]",
        });
      s.appendEvent("review.refused", { card: "A-1", reason: "cap-reached" });
      s.appendEvent("card.blocked", { card: "A-1", session: ID1, reason });
      s.recordSessionExit(ID1, "blocked");
    });
    return t;
  }

  test("a cap-reached block is cleared by tick, not by poll, with the cap text", async () => {
    const t = await capBlocked("review cap reached");
    await t.cli(["poll"]);
    const first = t.runner.resumes[0]?.spec.firstMessage ?? "";
    expect(first).toStartWith("The review cap for A-1 was raised.");
    expect(first).toContain("run devd stuck with it");
    expect(first).not.toContain("--blocked");
    expect(t.runner.resumes).toHaveLength(1);
    expect(
      t.db((s) => s.cardEvents("A-1")).filter((e) => e.kind === "review.cap-raised"),
    ).toHaveLength(1);
    expect(t.db((s) => s.cardEvents("A-1")).some((e) => e.data.by === "poll")).toBe(false);
  });

  test("a block with no string reason gets the plain message and no event", async () => {
    const t = await capBlocked(null);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    expect(t.runner.resumes[0]?.spec.firstMessage).toStartWith("The review cap for A-1");
    expect(t.db((s) => s.cardEvents("A-1")).filter((e) => e.kind === "card.unblocked")).toEqual([]);
  });
});

describe("the launch model across resumes", () => {
  test("two crash resumes keep the launch model of the row and record no step up", async () => {
    const t = await crashed();
    // An earlier stopped run is on record, so a step up would be possible and would show.
    t.db((s) => {
      s.insertSession(extra(t, { session_id: "x0", started_at: 0 }));
      s.setLaunchChoice("x0", { launch_model: "claude-haiku-5-5" });
      s.recordSessionExit("x0", "stop");
      s.setLaunchChoice(ID1, { launch_model: "claude-opus-5-5" });
    });
    await tellAndRecover(t, "eng:A-1", "first");
    t.runner.kill(ID1);
    t.db((s) => s.recordSessionExit(ID1, null));
    await tellAndRecover(t, "eng:A-1", "second");
    expect(t.runner.resumes).toHaveLength(2);
    expect(t.runner.resumes.map((r) => r.spec.target)).toMatchObject([
      { model: "claude-opus-5-5" },
      { model: "claude-opus-5-5" },
    ]);
    expect(t.db((s) => s.eventsOfKind("engineer.escalated"))).toEqual([]);
  });
});
