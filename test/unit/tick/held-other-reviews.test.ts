/**
 * A retro solve call, a retro review, a card proposal review and the audit meet a held provider as
 * a wait: no stored error, no round, no failure message, no retry loop.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cardCommand } from "../../../src/cli/card.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { runPeriod, type SolveSeams } from "../../../src/cli/retro-solve.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { type AuditCtx, runAudit } from "../../../src/tick/audit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { getProposal } from "../../../src/tick/proposal.ts";
import { type RetroDeps, retroGateStep } from "../../../src/tick/retro.ts";
import type { RetroReview } from "../../../src/tick/retro-types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import * as solveRig from "../../helpers/retro-solve-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const LIMIT = "You've hit your limit ∙ resets 3pm (UTC)";
const PLAIN = { condition: "the gate reruns the suite", change: "run the affected tests only" };

describe("a retro solve that meets a held provider", () => {
  test("a held solve call and a held review over five polls store no error, and the finding is solved after the hold", async () => {
    const w = solveRig.world();
    w.finding("slow-gate", { idle_slot_hours: 6 });
    w.queue();
    let held = true;
    const solve: SolveSeams["solve"] = async () =>
      held ? { ok: false, reason: LIMIT, limited: true } : { ok: true, value: PLAIN };
    const review: SolveSeams["review"] = async () =>
      held
        ? { ok: false, reason: LIMIT, limited: true }
        : { ok: true, value: { verdict: "PASS", findings: "ok" } };
    const seams = { ...w.seams, solve, review };
    // The first poll alone must store nothing: a stored error ends the period at once.
    await runPeriod(seams, solveRig.PERIOD, w.claim());
    expect(w.store.eventsOfKind("retro.solve-error")).toEqual([]);
    for (let i = 0; i < 4; i++) await runPeriod(seams, solveRig.PERIOD, w.claim());
    expect(w.store.eventsOfKind("retro.solve-error")).toEqual([]);
    expect(w.writes()).toHaveLength(0);
    // Now the solve call passes and the review is held.
    const solveOk: SolveSeams["solve"] = async () => ({ ok: true, value: PLAIN });
    for (let i = 0; i < 5; i++)
      await runPeriod({ ...seams, solve: solveOk }, solveRig.PERIOD, w.claim());
    expect(w.store.eventsOfKind("retro.solve-error")).toEqual([]);
    held = false;
    await runPeriod(seams, solveRig.PERIOD, w.claim());
    expect(w.writes()).toHaveLength(1);
  });
});

describe("a retro proposal review that meets a held provider", () => {
  test("writes no tick error and uses no round", async () => {
    const mod = await import("../../../src/tick/retro-types.ts");
    expect(mod).toBeDefined();
    const clock = new FakeClock(Date.UTC(2026, 11, 10, 10));
    const opened = Store.open(join(tempDir(), "d.db"), clock);
    if (!opened.ok) throw new Error("store");
    const store = opened.value;
    const fake = new FakeTracker([
      { id: "s-backlog", name: "Backlog", type: "backlog" },
      { id: "s-todo", name: "Todo", type: "unstarted" },
    ]);
    const { factory } = fakeFactory({ c: fake });
    const failures: string[] = [];
    const config = Config.parse({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "KEY",
          states: { ready: "Todo", in_progress: "Todo", in_review: "Todo", done: "Todo" },
        },
      },
      projects: { p: { repo: "/r/o/p", connection: "c" } },
      retro: { enabled: true, hour: 9, fix_project: "p" },
      models: { retro: "claude-opus-5-5" },
    });
    const id = store.appendEvent("retro.problem", {
      period: "2026-12-10",
      measure: "none_turns",
      name: "turn starts with the cause none",
      value: 30,
      threshold: 10,
      direction: "upper",
      end: new Date(clock.now()).toISOString(),
      evidence: ["tl:p"],
    });
    store.appendEvent("retro.proposal", {
      problem: id,
      type: "tactical",
      text: "Skip the empty wake\n\n## Goal\nSkip it.",
      by: "retro:2026-12-10-p1",
    });
    let calls = 0;
    const limitedReview: RetroReview = { ok: false, reason: LIMIT, limited: true };
    const ctx: RetroDeps = {
      config,
      store,
      env: { KEY: "k" },
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      stop: async () => null,
      fail: (f: string) => failures.push(f),
      filing: {
        review: async () => {
          calls++;
          return limitedReview;
        },
        tracker: factory,
        clock,
      },
    };
    for (let i = 0; i < 4; i++) await retroGateStep(ctx, clock.now());
    expect(calls).toBeGreaterThan(0);
    expect(failures).toEqual([]);
    expect(store.eventsOfKind("tick.error")).toEqual([]);
    expect(store.eventsOfKind("retro.review")).toEqual([]);
    expect(fake.cards.size).toBe(0);
  });
});

describe("a card proposal whose spec review exits 6", () => {
  test("stays open and sends no failure message", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const repo = checkoutDir();
    mkdirSync(join(repo, ".devd"));
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
    );
    const keyFile = join(home, "linear.key");
    writeFileSync(keyFile, "k\n");
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        connections: {
          c: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "DEVD_TEST_LINEAR_KEY",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p: { repo, connection: "c" } },
        linear: { key_file: keyFile },
      }),
    );
    const clock = new FakeClock(1_000);
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const sessions: [string, string, "engineer" | "tl", string | null][] = [
      ["eng-1", "eng:A-1", "engineer", "A-1"],
      ["tl-1", "tl:p", "tl", null],
    ];
    for (const [session_id, name, role, card_id] of sessions)
      store.insertSession({
        session_id,
        name,
        role,
        card_id,
        project: "p",
        machine: "m",
        runtime: "claude",
        handle: session_id,
        cwd: "/w",
        status: "running",
        started_at: 1,
        secret_hash: hashSessionSecret(`secret-of-${session_id}`),
      });
    const old = "# card\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n";
    const fake = new FakeTracker([
      { id: "s-todo", name: "Todo" },
      { id: "s-prog", name: "In Progress" },
    ]);
    fake.put("A-1", "In Progress", "card one", old, { projectId: "p" });
    const { factory } = fakeFactory({ c: fake });
    const body = join(home, "body.md");
    writeFileSync(body, `${old}C2 | kind: unit | assert: b\n`);
    async function cli(who: string, argv: readonly string[], review?: () => Promise<number>) {
      let out = "";
      let err = "";
      const env: Record<string, string> = {
        HOME: home,
        DEVD_TEST_LINEAR_KEY: "k",
        DEVD_SESSION_ID: who,
        DEVD_SESSION_SECRET: `secret-of-${who}`,
        DEVD_PROJECT: "p",
      };
      if (who.startsWith("eng")) env.DEVD_ROLE = "engineer";
      const deps: CliDeps = {
        clock,
        env,
        cwd: repo,
        out: (t) => {
          out += t;
        },
        err: (t) => {
          err += t;
        },
        which: () => null,
        tracker: factory,
        reviewer: new FakeReviewer(() => {
          throw new Error("never");
        }).factory(),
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
      const code =
        review === undefined
          ? await main(["card", ...argv], deps)
          : await cardCommand(argv, deps, review);
      return { code, out, err };
    }
    const proposed = await cli("eng-1", [
      "propose",
      "A-1",
      "--body-file",
      body,
      "--reason",
      "C2 is needed",
      "--project",
      "p",
    ]);
    expect(proposed.err).toBe("");
    expect(proposed.code).toBe(0);
    const id = store.eventsOfKind("card.proposed").at(-1)?.id ?? -1;
    const before = store.pendingMessages(["tl:p"]).length;
    const res = await cli("tl-1", ["accept", String(id), "--project", "p"], async () => 6);
    expect(res.code).not.toBe(0);
    expect(getProposal(store, id)?.status).toBe("open");
    const after = store.pendingMessages(["tl:p"]);
    expect(after).toHaveLength(before);
    expect(after.some((m) => m.message_kind === "card-proposal-spec-failed")).toBe(false);
    expect(fake.descriptions.get("A-1")).toBe(old);
  });
});

class PaneRunner extends StubRunner {
  override async pane() {
    return ok("pane\n");
  }
}

describe("the retry loop of the audit", () => {
  const ENG = "eng-1";
  function auditWorld() {
    const clock = new FakeClock(Date.UTC(2026, 11, 10, 10));
    const opened = Store.open(join(tempDir(), "d.db"), clock);
    if (!opened.ok) throw new Error("store");
    const store = opened.value;
    store.insertSession({
      session_id: "tl-1",
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
      secret_hash: hashSessionSecret("s"),
    });
    store.insertSession({
      session_id: ENG,
      name: "eng:01",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
      secret_hash: hashSessionSecret("s"),
    });
    const ctx: AuditCtx = {
      store,
      config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
      life: {
        clock,
        runner: new PaneRunner(),
        store,
        lockDir: tempDir(),
        rolesDir: tempDir(),
      },
      tally: newTally(),
      failed: false,
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const fail = (exit: number) =>
      store.appendEvent("command.failed", {
        session: ENG,
        card: "A-1",
        command: "review",
        exit,
        key: "A-1|review",
        line: `review exit ${exit}`,
      });
    const loops = async () => (await runAudit(ctx)).filter((f) => f.kind === "retry-loop");
    return { fail, loops };
  }

  test("three exit 6 failures of review give no loop", async () => {
    const w = auditWorld();
    for (let i = 0; i < 3; i++) w.fail(6);
    expect(await w.loops()).toHaveLength(0);
  });

  test("three exit 1 failures of review give one loop", async () => {
    const w = auditWorld();
    for (let i = 0; i < 3; i++) w.fail(1);
    expect(await w.loops()).toHaveLength(1);
  });
});
