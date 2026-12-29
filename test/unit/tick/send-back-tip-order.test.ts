/** A send-back updates the kept worktree only when the Engineer is about to resume. */
import { expect, test } from "bun:test";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { WorktreeRow } from "../../../src/core/store.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { RESUME_REFUSED_CAP, resumeAfterVerification } from "../../../src/tick/rules.ts";
import { verifyLanded } from "../../../src/tick/verify-landed.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const WORKTREE: WorktreeRow = {
  card_id: "A-1",
  machine: "w1",
  path: "/w/A-1",
  clone_root: "/c/p",
  branch: "A-1",
  created_at: 1,
};

/** A card with the verdict FAIL and a stopped Engineer with a kept worktree on the worker w1. */
function setup(rebase: "ok" | "conflict" = "ok") {
  const w = world();
  const log = new MemoryLogger(w.clock);
  const order: string[] = [];
  const gitCalls: string[][] = [];
  const messages: string[] = [];
  const resume = w.runner.resume.bind(w.runner);
  w.runner.resume = async (ref: SessionRef, spec?: SessionSpec) => {
    messages.push(spec?.firstMessage ?? "");
    order.push("resume");
    return resume(ref);
  };
  Object.assign(w.ctx, { logger: log });
  const machines = w.ctx.config.machines;
  if (machines === undefined) throw new Error("the world has no machines");
  machines.w1 = {
    slots: 2,
    ssh: { host: "h", user: "u", key: "/k" },
    provider: { kind: "gce", project: "x", zone: "z", instance: "i", account: "a" },
  };
  w.store.setMachinePower({ machine: "w1", state: "stopped", changed_at: 1, idle_polls: 0 });
  Object.assign(w.ctx.life, {
    ensure: async (machine: string) => {
      order.push(`wake ${machine}`);
      w.store.setMachinePower({ machine, state: "running", changed_at: 2, idle_polls: 0 });
      return ok(undefined);
    },
    gitOn: () => async (req: Parameters<GitRunner>[0]) => {
      const args = [...req.args];
      gitCalls.push(args);
      const verb = args.find((a) =>
        ["fetch", "status", "rev-parse", "rev-list", "rebase"].includes(a),
      );
      order.push(`git ${verb ?? args.join(" ")}`);
      if (verb === "rev-parse") return ok({ exitCode: 0, stdout: "aaa\nbbb\n", stderr: "" });
      if (verb === "rev-list") return ok({ exitCode: 0, stdout: "1\t2\n", stderr: "" });
      if (verb === "rebase" && args.includes("--abort"))
        return ok({ exitCode: 0, stdout: "", stderr: "" });
      if (verb === "rebase" && rebase === "conflict")
        return ok({ exitCode: 1, stdout: "", stderr: "conflict in f.ts" });
      return ok({ exitCode: 0, stdout: "", stderr: "" });
    },
  });
  const id = crypto.randomUUID();
  w.store.insertSession({
    session_id: id,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "w1",
    runtime: "fake",
    handle: id,
    cwd: "/w/A-1",
    status: "running",
    started_at: 1_000,
  });
  w.runner.status_.set(id, "running");
  w.store.recordWorktree(WORKTREE);
  w.land(C1);
  w.store.recordSessionExit(id, null);
  w.report(C1, "FAIL");
  const step = () =>
    verifyLanded(w.ctx, "p", (at, s, message, tip) =>
      resumeAfterVerification(w.ctx, at, s, message, tip),
    );
  const sendBacks = () => log.lines.filter((l) => l.kind === "send_back");
  return { w, id, order, gitCalls, messages, step, sendBacks };
}

async function expectHeld(s: ReturnType<typeof setup>, reason: string) {
  await s.step();
  await s.step();
  expect(s.gitCalls).toEqual([]);
  expect(s.order).toEqual([]);
  expect(s.w.runner.resumes).toEqual([]);
  expect(s.w.store.cardEventsOfKind("A-1", "verify.sent-back")).toHaveLength(0);
  const lines = s.sendBacks();
  expect(lines).toHaveLength(2);
  for (const l of lines)
    expect(l).toMatchObject({
      card: "A-1",
      session: s.id,
      machine: "w1",
      git_calls: 0,
      outcome: "held",
      reason,
    });
}

test("a session at the cap of refused resumes makes no git call and no resume", async () => {
  const s = setup();
  // The FAIL resets the count once for each commit: the cap that holds the resume is a later one.
  s.w.store.appendEvent("resume.reset", { session: s.id, card: "A-1", commit: C1 });
  for (let i = 0; i < RESUME_REFUSED_CAP; i++) s.w.store.recordResumeRefusal(s.id, "no tmux");
  await expectHeld(s, "resume-refused-cap");
});

test("a stopped project makes no git call and no resume", async () => {
  const s = setup();
  s.w.store.recordSessionExit("test-tl-p", "stop", "person");
  await expectHeld(s, "project-stopped");
});

test("a parked card makes no git call and no resume", async () => {
  const s = setup();
  recordPark(s.w.store, { card: "A-1", project: "p", reason: "ops", by: "operator", until: null });
  await expectHeld(s, "parked");
});

test("with nothing in the way: wake, fetch, rebase, one resume, one event, one log line", async () => {
  const s = setup();
  await s.step();
  const first = s.order.findIndex((o) => o.startsWith("git"));
  expect(s.order[0]).toBe("wake w1");
  expect(first).toBe(1);
  expect(s.order).toContain("git fetch");
  expect(s.order.at(-1)).toBe("resume");
  expect(s.order.at(-2)).toBe("git rebase");
  expect(s.order.filter((o) => o === "git rebase")).toHaveLength(1);
  expect(s.w.runner.resumes).toHaveLength(1);
  expect(s.w.store.cardEventsOfKind("A-1", "verify.sent-back")).toHaveLength(1);
  const lines = s.sendBacks();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ outcome: "resumed", reason: null, machine: "w1" });
  expect(Number(lines[0]?.git_calls)).toBeGreaterThan(0);
  expect(lines[0]?.git_calls).toBe(s.gitCalls.length);
});

test("a rebase that fails still resumes, and the message ends with the reason", async () => {
  const s = setup("conflict");
  await s.step();
  expect(s.w.runner.resumes).toHaveLength(1);
  const sent = s.messages[0] ?? "";
  const head = sent.split("\n\n")[0] ?? "";
  expect(head).toContain("The worktree was not rebased onto the default branch:");
  expect(head).toEndWith("conflict in f.ts.");
  expect(s.sendBacks()[0]).toMatchObject({ outcome: "resumed" });
});
