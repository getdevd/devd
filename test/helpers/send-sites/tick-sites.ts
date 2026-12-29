/** The send sites of `src/tick`: each is run on a real store and stores one kind of row. */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { PATTERN_KIND } from "../../../src/core/gap.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { addOwnerNeed, meetOwnerNeed } from "../../../src/core/owner-need.ts";
import { appendHold } from "../../../src/core/provider-hold.ts";
import { ok } from "../../../src/core/result.ts";
import type { Store } from "../../../src/core/store.ts";
import { type AuditCtx, deliver, type FindingKind, runAudit } from "../../../src/tick/audit.ts";
import {
  type BaseRedDeps,
  baseRedPass,
  baseRedReply,
  type CheckRun,
} from "../../../src/tick/base-red.ts";
import {
  deliverToEm,
  deliverToTl,
  escalateBlocker,
  openBlocker,
} from "../../../src/tick/blocker.ts";
import { bunPin } from "../../../src/tick/bun-pin.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import {
  recordCardEdit,
  recordEngineerRead,
  tellStaleReaders,
} from "../../../src/tick/card-rev.ts";
import { stopContextLimit } from "../../../src/tick/context-limit.ts";
import { recordIncidents } from "../../../src/tick/cos-incidents.ts";
import { dbSafetyDaily } from "../../../src/tick/db-safety.ts";
import { reviewDecisions } from "../../../src/tick/decisions.ts";
import { diskUse } from "../../../src/tick/disk-use.ts";
import { tellLanded } from "../../../src/tick/done.ts";
import { stopIdleNoWork } from "../../../src/tick/early-stop.ts";
import { requestEmDigest } from "../../../src/tick/em-digest.ts";
import { escalate } from "../../../src/tick/escalate.ts";
import { gapStep } from "../../../src/tick/gap.ts";
import { tellMatrixResults } from "../../../src/tick/matrix.ts";
import { milestoneSetNotices } from "../../../src/tick/milestone-set.ts";
import { holdOwnerNeeds } from "../../../src/tick/owner-need.ts";
import { remindEmOfOwnerRequests } from "../../../src/tick/owner-reminder.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally, recordAct, tellRepeatedError } from "../../../src/tick/pass.ts";
import { recordProposal, remindProposals } from "../../../src/tick/proposal.ts";
import { providerLimit } from "../../../src/tick/provider-limit.ts";
import { handOffVerifierEdits } from "../../../src/tick/recover.ts";
import { tellReleaseDue } from "../../../src/tick/release.ts";
import { tellReleaseCount } from "../../../src/tick/release-count.ts";
import { retroStep } from "../../../src/tick/retro.ts";
import { roundSignal } from "../../../src/tick/round-signal.ts";
import { holdForScope } from "../../../src/tick/rules.ts";
import { cardSpendCap, dayCapHeld } from "../../../src/tick/spend.ts";
import { stalePrices } from "../../../src/tick/stale-prices.ts";
import { parkExpiry } from "../../../src/tick/stall.ts";
import { restartGoneTl } from "../../../src/tick/tl-restart.ts";
import { wakeIdleTl, wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { runVerifyResets } from "../../../src/tick/verify-reset.ts";
import { recordWait, wakeClearedWaits } from "../../../src/tick/wait-record.ts";
import { stopNoProgress } from "../../../src/tick/watchdog.ts";
import { FakeTracker, fakeFactory } from "../fake-tracker.ts";
import { fakeProbe } from "../preflight.ts";
import { seedSpecState } from "../spec-pass.ts";
import { MIN, SPEND_NOW, spendRig } from "../spend-rig.ts";
import { StubRunner } from "../stub-runner.ts";
import { GROOMED, M1, world } from "../tl-wake-world.ts";
import { tempDir } from "../tmp.ts";
import type { Ran, Row, Site } from "./kit.ts";
import { addSession, ID, NOW } from "./kit.ts";
import { fileStore, mergedCard, ranOn, storeTell, tickCtx } from "./tick-kit.ts";

const AUDIT_FINDINGS: readonly FindingKind[] = [
  "ready-no-engineer",
  "idle-slot",
  "owner-need-open",
  "blocked-no-ask",
  "stale-message",
  "ask-unanswered",
  "retry-loop",
  "long-wait",
  "triage",
];

const row = (kind: string, to: string, state: Row["state"] = "pending"): Row[] => [
  { kind, to, state },
];

/** An Engineer card over a 5 USD cap: its spend is 10 USD. */
function overCap() {
  const r = spendRig({ spend: { card_usd: 5 } });
  r.turnOf(r.session("eng:C-1", "engineer", "C-1"), "m-hi", 1);
  return r;
}

/** A config with one project `p` on one Linear connection `c`, and the tracker behind it. */
const CONNECTED = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/p", connection: "c" } },
};

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

const connected = (store: Parameters<typeof tickCtx>[0], clock: FakeClock) =>
  tickCtx(store, clock, {
    config: Config.parse(CONNECTED),
    env: { HOME: "/nonexistent", K: "key" },
    tracker: fakeFactory({ c: new FakeTracker(STATES) }).factory,
  });

/**
 * Four flags: the EM is down, so a flag for `em` then `tl` goes to the lead with a level-down line;
 * the EM then starts, and a flag for the lead goes to the lead, a flag for the EM goes to the EM,
 * and a flag for a lead that is down and then the EM goes to the EM with a level-down line.
 */
async function escalationRun(): Promise<Ran> {
  const clock = new FakeClock(NOW);
  const store = fileStore(clock);
  addSession(store, { n: 1, name: "tl:p", role: "tl", card_id: null, project: "p" });
  const ctx = tickCtx(store, clock, {
    config: { projects: { p: { repo: "/r/p" }, q: { repo: "/r/q" } } },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 1, noticesPerHour: 100 },
  });
  const flag = (key: string, levels: ("tl" | "em" | "owner")[]) => ({
    card: "A-1",
    key,
    text: `A-1 is blocked: ${key}`,
    levels,
  });
  const after = store.maxMessageId();
  await escalate("p", ctx, [flag("k1", ["em", "tl"])], () => {});
  addSession(store, { n: 2, name: "em", role: "em", card_id: null, project: null });
  await escalate("p", ctx, [flag("k2", ["tl"]), flag("k3", ["em"])], () => {});
  await escalate("q", ctx, [flag("k4", ["tl", "em"])], () => {});
  return { store, after };
}

/** A runner whose pane is quiet with no tool running, as the idle rule reads it. */
class IdleRunner extends StubRunner {
  override async activity() {
    return ok({ tool_running: false, quiet_s: 999 });
  }
  override async pane() {
    return ok("prompt");
  }
}

/** A tick context over an idle pane, with `config` merged in. */
const idleCtx = (store: Store, clock: FakeClock, config: Config = {}) =>
  tickCtx(store, clock, {
    config,
    life: {
      store,
      clock,
      runner: new IdleRunner(),
      lockDir: tempDir(),
      rolesDir: tempDir(),
    },
  });

/** An Engineer that showed the Claude limit, and a hold of Claude that ended: the step tells it to go on. */
async function holdOverRun(): Promise<Ran> {
  const clock = new FakeClock(NOW);
  const store = fileStore(clock);
  const eng = addSession(store, { n: 1, name: "eng:A-1", card_id: "A-1" });
  appendHold(store, {
    tool: "claude",
    until: NOW - 600_000,
    probe_at: null,
    source: "session",
    text: "limit reached",
  });
  store.appendEvent("session.limit-seen", {
    session: eng.session_id,
    tool: "claude",
    text: "limit reached",
  });
  const ctx = idleCtx(store, clock);
  return ranOn(store, () => providerLimit(ctx));
}

export const TICK_SITES: Site[] = [
  {
    id: "tick/provider-limit.ts:holdOver:session-nudge",
    rows: row("session-nudge", "eng:A-1"),
    run: holdOverRun,
  },
  {
    id: "tick/cos-incidents.ts:recordIncidents:owner-decisions-open",
    rows: row("owner-decisions-open", "em"),
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      return ranOn(store, () =>
        recordIncidents(store, [{ name: "ops-gone", text: "The ops session is gone." }], NOW),
      );
    },
  },
  {
    id: "tick/spend.ts:cardSpendCap:spend-cap-card",
    only: "spend-cap-card",
    rows: row("spend-cap-card", "tl:p"),
    run: async () => {
      const r = overCap();
      return ranOn(r.store, () => cardSpendCap(r.ctx(), "p"));
    },
  },
  {
    id: "tick/spend.ts:cardSpendCap:spend-cap-owner",
    only: "spend-cap-owner",
    rows: row("spend-cap-owner", "owner"),
    run: async () => {
      const r = overCap();
      return ranOn(r.store, () => cardSpendCap(r.ctx(), "p"));
    },
  },
  {
    id: "tick/spend.ts:dayCapHeld:spend-day-cap",
    rows: row("spend-day-cap", "em"),
    run: () => {
      const r = spendRig({ spend: { day_usd: 5 } });
      r.turnOf(r.session("eng:C-1", "engineer", "C-1"), "m-hi", 1);
      return ranOn(r.store, () => dayCapHeld(r.ctx(), "p"));
    },
  },
  {
    id: "tick/release.ts:tellReleaseDue:release-due",
    rows: row("release-due", "tl:p"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      for (const [i, id] of ["MOX-1", "MOX-2", "MOX-3"].entries())
        mergedCard(store, id, "Fix a thing", "/r/devd", 100 + i);
      const ctx = tickCtx(store, clock, {
        config: { projects: { p: { repo: "/r/devd", connection: "c" } } },
        seams: { ...tickCtx(store, clock).seams, inTag: async () => null },
      });
      return ranOn(store, () => tellReleaseDue(ctx, "p"));
    },
  },
  {
    id: "tick/release-count.ts:tellReleaseCount:release-count",
    rows: row("release-count", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      mergedCard(store, "MOX-1", "Release 1.0.0", "/r/devd", 100);
      for (const [i, id] of ["MOX-2", "MOX-3", "MOX-4"].entries())
        mergedCard(store, id, "Fix a thing", "/r/devd", 200 + i);
      const ctx = tickCtx(store, clock, {
        config: { projects: { p: { repo: "/r/devd", connection: "c" } } },
      });
      return ranOn(store, () => tellReleaseCount(ctx, "p"));
    },
  },
  {
    id: "tick/base-red.ts:openIncident:session-tell",
    rows: row("session-tell", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      const deps: BaseRedDeps = {
        store,
        repo: "git@example.invalid:o/app.git",
        runner: async () => ({ kind: "done", failed: ["test/a.test.ts"] }),
        isAncestor: async () => true,
      };
      return ranOn(store, () =>
        baseRedReply(deps, { base: "b".repeat(40), failing: ["test/a.test.ts"], evidence: "" }),
      );
    },
  },
  {
    id: "tick/base-red.ts:noteFlakyIn:session-tell",
    rows: row("session-tell", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      const answers: CheckRun[] = [
        { kind: "done", failed: ["test/a.test.ts"] },
        { kind: "done", failed: [] },
      ];
      const deps: BaseRedDeps = {
        store,
        repo: "git@example.invalid:o/app.git",
        runner: async () => answers.shift() ?? { kind: "none" },
        isAncestor: async () => true,
      };
      return ranOn(store, () =>
        baseRedReply(deps, { base: "b".repeat(40), failing: ["test/a.test.ts"], evidence: "" }),
      );
    },
  },
  {
    id: "tick/base-red.ts:tellReleased:session-tell",
    rows: row("session-tell", "eng:A-1"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      const repo = "git@example.invalid:o/app.git";
      const base = "b".repeat(40);
      const check = "test/a.test.ts";
      const deps: BaseRedDeps = {
        store,
        repo,
        runner: async () => ({ kind: "done", failed: [] }),
        isAncestor: async () => false,
      };
      store.openBaseRedRow(repo, base, check, "");
      store.appendEvent("verify.held", { card: "A-1", base, repo, incident: "i", checks: [check] });
      return ranOn(store, () =>
        baseRedPass(store, [{ ...deps, newest: async () => "c".repeat(40) }]),
      );
    },
  },
  {
    id: "tick/stale-prices.ts:stalePrices:price-stale",
    rows: row("price-stale", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      const ctx = tickCtx(store, clock, { config: { claude_model: "unpriced-model" } });
      return ranOn(store, () => stalePrices(ctx, "p"));
    },
  },
  {
    id: "tick/round-signal.ts:roundSignal:round-signal",
    rows: row("round-signal", "tl:p"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      addSession(store, {
        n: 1,
        name: "eng:C-1",
        card_id: "C-1",
        launch_model: "claude-haiku-5-5",
      });
      for (let r = 1; r <= 3; r++)
        store.recordReviewVerdict({
          card_id: "C-1",
          base_commit: "b",
          head_tree: `t${r}`,
          round: r,
          verdict: "FAIL",
          findings: "[]",
        });
      const config = Config.parse({
        claude_model: "claude-sonnet-5-5",
        step_up_rounds: 2,
        tiers: {
          low: { claude: "claude-haiku-5-5" },
          mid: { claude: "claude-sonnet-5-5" },
          high: { claude: "claude-opus-5-5" },
        },
        max_tier: "high",
      });
      return ranOn(store, () => roundSignal(tickCtx(store, clock, { config }), "p"));
    },
  },
  {
    id: "tick/stall.ts:parkExpiry:park-expired",
    rows: row("park-expired", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      recordPark(store, {
        card: "A-9",
        project: "p",
        reason: "wait for the owner",
        by: "tl:p",
        until: NOW - 1000,
        role: "owner",
      });
      return ranOn(store, () => parkExpiry(connected(store, clock), "p"));
    },
  },
  {
    id: "tick/retro.ts:storeSummary:retro-summary",
    rows: row("retro-summary", "em"),
    run: () => {
      // 23:00 UTC, after the retro hour; no retro model, so the summary is stored at once.
      const at = Date.UTC(2026, 11, 8, 23);
      const clock = new FakeClock(at);
      const store = fileStore(clock);
      const config: Config = {
        em: { timezone: "UTC", quiet_start: "01:00", quiet_end: "02:00" },
        retro: { enabled: true, hour: 9 },
      };
      const ctx = {
        config,
        store,
        env: { HOME: "/nonexistent" },
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        stop: async () => null,
        fail: () => {},
      };
      return ranOn(store, () => retroStep(ctx, at));
    },
  },
  {
    id: "tick/stuck-session.ts:notify:session-stuck-em,session-stuck-lead",
    only: ["session-stuck-em", "session-stuck-lead"],
    rows: [
      { kind: "session-stuck-em", to: "em", state: "pending" },
      { kind: "session-stuck-lead", to: "tl:p", state: "pending" },
    ],
    run: async () => {
      // An Engineer with no card: a stuck session of a card is a blocker, not a message.
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      addSession(store, { n: 1, name: "eng:free", card_id: null, machine: "hq", started_at: NOW });
      class PaneRunner extends StubRunner {
        override async pane() {
          return ok("working\n");
        }
      }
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
        calls: new TickCalls(clock),
        tell: storeTell(store),
      };
      const after = store.maxMessageId();
      for (const minutes of [0, 30, 1, 1]) {
        clock.advance(minutes * 60_000);
        await runAudit({ ...ctx, calls: new TickCalls(clock) });
      }
      return { store, after };
    },
  },
  {
    id: "tick/audit.ts:deliver",
    rows: AUDIT_FINDINGS.flatMap((f): Row[] => [
      ...row(`audit-${f}-lead`, "tl:p"),
      ...row(`audit-${f}-em`, "em"),
    ]),
    run: async () => {
      // The kind is computed from the finding and the recipient: a team lead and the EM get one each.
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      const ctx: AuditCtx = {
        store,
        config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
        life: { clock, runner: new StubRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
        tally: newTally(),
        failed: false,
        calls: new TickCalls(clock),
        tell: storeTell(store),
      };
      const after = store.maxMessageId();
      for (const kind of AUDIT_FINDINGS) {
        await deliver(ctx, {
          key: `${kind}:x`,
          kind,
          session: null,
          card: null,
          owner: "tl:p",
          also: ["em"],
          subject: "x",
        });
      }
      return { store, after };
    },
  },
  {
    id: "tick/wait-record.ts:wakeClearedWaits:wait-cleared,wait-cleared-em,wait-cleared-lead",
    rows: [
      { kind: "wait-cleared-lead", to: "tl:p", state: "pending" },
      { kind: "wait-cleared-em", to: "em", state: "pending" },
      { kind: "wait-cleared", to: "eng:A-1", state: "pending" },
    ],
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      for (const owner of ["tl:p", "em", "eng:A-1"]) {
        recordWait(store, {
          to: owner,
          project: "p",
          prerequisite: `the key card of ${owner}`,
          owner,
          clearsOn: "A-1",
          next: "start A-2",
        });
      }
      store.appendEvent("card.moved", { card: "A-1", state: "done" });
      return ranOn(store, () => wakeClearedWaits(tickCtx(store, clock), "p"));
    },
  },
  {
    id: "tick/watchdog.ts:stopNoProgress:engineer-no-progress",
    only: "engineer-no-progress",
    rows: row("engineer-no-progress", "tl:p"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      addSession(store, { n: 1, name: "eng:A-1", card_id: "A-1", started_at: NOW });
      clock.advance(31 * 60_000);
      return ranOn(store, () => stopNoProgress(tickCtx(store, clock), "p"));
    },
  },
  {
    id: "tick/early-stop.ts:nudge:session-nudge",
    only: "session-nudge",
    rows: row("session-nudge", "eng:A-1"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      addSession(store, { n: 1, name: "eng:A-1", card_id: "A-1", started_at: NOW });
      clock.advance(11 * 60_000);
      return ranOn(store, () => stopIdleNoWork(idleCtx(store, clock), "p"));
    },
  },
  {
    id: "tick/early-stop.ts:parkIdleLoop:session-stuck-em",
    only: "session-stuck-em",
    rows: row("session-stuck-em", "em"),
    run: async () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      addSession(store, { n: 1, name: "eng:A-1", card_id: "A-1", started_at: NOW });
      const ctx = idleCtx(store, clock, { watchdog: { idle_repeat_limit: 1 } });
      clock.advance(11 * 60_000);
      await stopIdleNoWork(ctx, "p");
      clock.advance(6 * 60_000);
      return ranOn(store, () => stopIdleNoWork(ctx, "p"));
    },
  },
  {
    id: "tick/tl-restart.ts:restartGoneTl:tl-restart-failed",
    rows: row("tl-restart-failed", "em"),
    run: () => tlRestart(1),
  },
  {
    id: "tick/tl-restart.ts:restartGoneTl:tl-restarted",
    rows: row("tl-restarted", "em"),
    run: () => tlRestart(0),
  },
  {
    id: "tick/tl-wake.ts:sendReadyLow:ready-low",
    only: "ready-low",
    rows: row("ready-low", "tl:p"),
    run: async () => {
      const w = world();
      w.fake.put("A-1", "Todo", "A-1", "", M1);
      for (const id of ["A-4", "A-5", "A-6"]) w.fake.put(id, "Backlog", id, "", M1);
      w.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "eng:A-1",
        to: "em",
        text: "which size?",
        card_id: "A-1",
      });
      w.clock.advance(MIN);
      const ctx = { ...w.ctx, tell: storeTell(w.store) };
      return ranOn(w.store, () => wakeReadyLow(ctx, "p"));
    },
  },
  {
    id: "tick/tl-wake.ts:wakeIdleTl:free-slot-ready-card",
    only: "free-slot-ready-card",
    rows: row("free-slot-ready-card", "tl:p"),
    run: async () => {
      const w = world();
      w.fake.put("A-1", "Todo", "t", GROOMED, M1);
      w.clock.advance(5 * MIN);
      const tl = w.store.newestSessionNamed("tl:p");
      if (tl !== null) w.store.setIdleSince(tl.session_id, w.clock.now() - 120_000);
      const ctx = { ...w.ctx, tell: storeTell(w.store) };
      return ranOn(w.store, () => wakeIdleTl(ctx, "p", []));
    },
  },
  {
    id: "tick/card-rev.ts:tellStaleReaders:card-reread",
    rows: row("card-reread", "eng:MOX-1"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      addSession(store, { n: 1, name: "eng:MOX-1", card_id: "MOX-1" });
      recordEngineerRead(store, "MOX-1");
      store.saveCardText({
        card_id: "MOX-1",
        connection: "c",
        title: "t",
        description: "two",
        saved_at: 1,
      });
      recordCardEdit(
        store,
        "MOX-1",
        { title: "t", description: "two" },
        { title: "t", description: "one" },
      );
      return ranOn(store, () => tellStaleReaders({ store }));
    },
  },
  {
    id: "tick/context-limit.ts:tellTeamLead:engineer-context-limit",
    rows: row("engineer-context-limit", "tl:p"),
    run: () => {
      const r = spendRig({});
      const id = r.session("eng:C-1", "engineer", "C-1");
      r.store.recordSegmentMessages(id, [
        {
          id: "t1",
          model: "m-lo",
          tool: "claude",
          cli_version: "1",
          at: SPEND_NOW - MIN,
          usage: {
            input_tokens: 0,
            cache_read_tokens: 450_000,
            cache_creation_tokens: 0,
            output_tokens: 0,
          },
        },
      ]);
      // Two restarts are the most a card gets: the third stop goes to the team lead.
      for (let i = 0; i < 2; i++) r.store.appendEvent("engineer.context-restart", { card: "C-1" });
      return ranOn(r.store, () => stopContextLimit(r.ctx(), "p"));
    },
  },
  {
    id: "tick/db-safety.ts:alarm:db-check-failed",
    rows: row("db-check-failed", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      store.quickCheck = () => ["*** in database main ***", "Page 4: btreeInitPage() error"];
      return ranOn(store, () =>
        dbSafetyDaily({ store, backupDir: join(tempDir(), "backups"), now: NOW, version: "1" }),
      );
    },
  },
  {
    id: "tick/bun-pin.ts:bunPin:bun-pin-drift",
    rows: row("bun-pin-drift", "em"),
    run: async () => {
      const dir = tempDir();
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      const root = join(dir, "p");
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, ".bun-version"), "1.4.4\n");
      const real: unknown = Reflect.get(Bun, "spawn");
      // The unit tier starts no process: git answers from a stub.
      Reflect.set(Bun, "spawn", (argv: string[]) => {
        const at = argv[2] ?? "";
        const out = argv.includes("--show-toplevel") ? at : join(at, ".git");
        const text = (t: string) =>
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode(t));
              c.close();
            },
          });
        return {
          pid: 2_147_483_646,
          stdout: text(`${out}\n`),
          stderr: text(""),
          exited: Promise.resolve(0),
          exitCode: 0,
          signalCode: null,
        };
      });
      try {
        const ctx = tickCtx(store, clock, {
          config: { projects: { p: { repo: root } } },
          env: { HOME: dir },
          machine: {
            clock,
            logger: new MemoryLogger(clock),
            env: { HOME: dir },
            which: () => null,
            probe: fakeProbe({ bunVersion: async () => ({ exitCode: 0, output: "1.4.3\n" }) }),
          },
          exec: async () => {
            throw new Error("no exec");
          },
        });
        return await ranOn(store, () => bunPin(ctx, "p"));
      } finally {
        Reflect.set(Bun, "spawn", real);
      }
    },
  },
  {
    id: "tick/blocker.ts:deliverToTl:blocker-tl",
    rows: row("blocker-tl", "tl:p"),
    run: () => {
      const { store } = blockerWorld();
      const b = openOne(store);
      return ranOn(store, () => deliverToTl(store, b.id));
    },
  },
  {
    id: "tick/blocker.ts:deliverToEm:blocker-em",
    rows: row("blocker-em", "em"),
    run: () => {
      const { store } = blockerWorld();
      const b = openOne(store);
      return ranOn(store, () => deliverToEm(store, b.id));
    },
  },
  {
    id: "tick/blocker.ts:escalateBlocker:blocker-em",
    rows: row("blocker-em", "em"),
    run: async () => {
      const { store, tracker } = blockerWorld();
      const b = openOne(store);
      deliverToTl(store, b.id);
      return ranOn(store, async () => {
        const done = await escalateBlocker(store, tracker, b.id, "the TL cannot decide", {
          by: "tl:p",
        });
        if (!done.ok) throw new Error(done.error);
      });
    },
  },
  {
    id: "tick/decisions.ts:reviewDecisions:decisions-review",
    rows: row("decisions-review", "em"),
    run: () => {
      const home = tempDir();
      // A line with no tag is what the review lists.
      writeFileSync(join(home, "decisions.md"), "- a decision with no tag\n");
      const store = fileStore(new FakeClock(NOW));
      return ranOn(store, () => reviewDecisions(store, home, NOW));
    },
  },
  {
    id: "tick/disk-use.ts:observe:worker-disk-full",
    rows: row("worker-disk-full", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      const base = tickCtx(store, clock);
      const ctx = tickCtx(store, clock, {
        config: Config.parse({
          machines: {
            hq: { slots: 4 },
            w1: { slots: 1, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
          },
          projects: { p: { repo: "/r/p" } },
        }),
        seams: {
          ...base.seams,
          worker: {
            ...base.seams.worker,
            diskUse: async () => ({ percent: 95, availableBytes: 5 * 1024 ** 3 }),
          },
        },
      });
      return ranOn(store, () => diskUse(ctx, "p"));
    },
  },
  {
    id: "tick/em-digest.ts:requestEmDigest:digest-due",
    rows: row("digest-due", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      addSession(store, {
        n: 1,
        name: "em",
        role: "em",
        project: null,
        started_at: NOW - 48 * 3_600_000,
      });
      return ranOn(store, () => requestEmDigest(store, {}, NOW, { HOME: tempDir() }));
    },
  },
  {
    id: "tick/matrix.ts:tellMatrixResults:matrix-closed",
    rows: row("matrix-closed", "tl:p"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      store.appendEvent("tick.matrix-attempt", { version: "1.2.3", attempt: "a1" });
      store.appendEvent("tick.matrix-launch", { attempt: "a1", launched: false, error: "no unit" });
      const ctx = tickCtx(store, clock, { config: { tick: { release_project: "p" } } });
      return ranOn(store, () => tellMatrixResults(ctx, "p"));
    },
  },
  {
    id: "tick/done.ts:tellLanded:card-landed",
    rows: row("card-landed", "em", "record"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      const ctx = tickCtx(store, clock, { config: { projects: { p: { repo: "/r/p" } } } });
      return ranOn(store, () => tellLanded(ctx, "p", "c", LinearId.parse("A-1"), "a".repeat(40)));
    },
  },
  {
    // The flag goes to the first level that is up; a level that is down before it is reported.
    id: "tick/escalate.ts:escalate:tick-flag-em,tick-flag-lead",
    only: ["tick-flag-em", "tick-flag-lead"],
    rows: [
      { kind: "tick-flag-lead", to: "tl:p", state: "pending" },
      { kind: "tick-flag-em", to: "em", state: "pending" },
    ],
    run: () => escalationRun(),
  },
  {
    id: "tick/escalate.ts:target:level-down-em,level-down-lead",
    only: ["level-down-em", "level-down-lead"],
    rows: [
      { kind: "level-down-lead", to: "tl:p", state: "pending" },
      { kind: "level-down-em", to: "em", state: "pending" },
    ],
    run: () => escalationRun(),
  },
  {
    id: "tick/escalate.ts:capped:tick-notice-cap",
    rows: row("tick-notice-cap", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      const ctx = tickCtx(store, clock);
      return ranOn(store, () =>
        escalate(
          "p",
          {
            ...ctx,
            escalation: { to: ["owner"], afterTicks: 0, noticesPerHour: 0 },
            tally: { notices: 0 },
          },
          [{ card: "A-1", key: "k1", text: "A-1 is blocked: R" }],
          () => {},
        ),
      );
    },
  },
  {
    id: "tick/pass.ts:tellRepeatedError:tick-error-run",
    rows: row("tick-error-run", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      store.appendEvent("tick.error", { project: "p", card: "A-1", stage: "row", error: "boom" });
      for (let i = 0; i < 2; i++) store.appendEvent("tick.run", { project: "p", error_events: 1 });
      const ctx = tickCtx(store, clock);
      return ranOn(store, () => tellRepeatedError("p", ctx, false));
    },
  },
  {
    id: "tick/owner-reminder.ts:remindEmOfOwnerRequests:owner-reminder",
    rows: row("owner-reminder", "em"),
    run: () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      addSession(store, { n: 1, name: "em", role: "em", project: null });
      store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "em",
        to: "owner",
        text: "may the card spend 5 dollars?",
        class: "money",
      });
      clock.advance(48 * 3_600_000);
      return ranOn(store, () => remindEmOfOwnerRequests(store, {}, clock.now()));
    },
  },
  {
    // One call sends all three: a first report, a reopened report and the ask of the findings.
    id: "tick/gap.ts:sendUnit:finding-reported,gap-reopened,gap-reported",
    rows: [
      { kind: "gap-reported", to: "em", state: "pending" },
      { kind: "gap-reopened", to: "em", state: "pending" },
      { kind: "finding-reported", to: "owner", state: "pending" },
    ],
    run: () => {
      const clock = new FakeClock(GAP_AT);
      const store = fileStore(clock);
      // Two cards wait on each cause, so the step keeps both gaps.
      for (const resource of ["key", "token"])
        for (const card of ["A-1", "B-1"])
          addOwnerNeed(store, {
            card: `${resource}-${card}`,
            what: `free text of ${card}`,
            env: null,
            machine: "hq",
            project: "p",
            by: "eng",
            kind: "credential",
            resource,
          });
      store.saveGap({
        project: "p",
        cause_kind: "credential",
        resource: "token",
        state: "reopened",
        cards: ["token-A-1", "token-B-1"],
        count_at_report: 0,
        waiting_at: GAP_AT + 1,
        landed_at: null,
      });
      store.saveGap({
        project: "",
        cause_kind: PATTERN_KIND,
        resource: "slow-verify",
        state: "open",
        cards: [],
        count_at_report: 0,
        waiting_at: GAP_AT + 2,
        landed_at: null,
        finding: {
          cause: "verify is slow",
          fix: "cache the install",
          shapes: [],
          cost: {},
          run: "retro:1",
        },
      });
      return ranOn(store, () => gapStep(store, {}, GAP_AT));
    },
  },
  {
    id: "tick/milestone-set.ts:noticeEmpty:milestone-empty",
    rows: row("milestone-empty", "em"),
    run: () => {
      const { store, ctx } = milestoneWorld();
      store.replaceMilestoneSet("p", ["M6.4"]);
      return ranOn(store, () => milestoneSetNotices(ctx, "p"));
    },
  },
  {
    id: "tick/milestone-set.ts:noticeBlocks:outside-blocker",
    only: "outside-blocker",
    rows: row("outside-blocker", "em"),
    run: () => {
      const { store, ctx, fake } = milestoneWorld();
      fake.put("A-1", "In Progress", "card A-1", "", {
        milestone: "M9",
        milestoneOrder: 1,
        project: "p",
        projectId: "pid",
      });
      fake.put("A-2", "Todo", "card A-2", "", {
        milestone: "M6.4",
        milestoneOrder: 1,
        project: "p",
        projectId: "pid",
        blockedByCards: ["A-1"],
      });
      store.replaceMilestoneSet("p", ["M6.4"]);
      return ranOn(store, () => milestoneSetNotices(ctx, "p"));
    },
  },
  {
    id: "tick/owner-need.ts:tellEmOfNew:owner-need-new",
    rows: row("owner-need-new", "em"),
    run: () => {
      const { store, ctx } = needWorld();
      return ranOn(store, () => holdOwnerNeeds(ctx, "p", noResume));
    },
  },
  {
    id: "tick/owner-need.ts:releaseMet:owner-need-met",
    only: "owner-need-met",
    rows: row("owner-need-met", "tl:p"),
    run: () => {
      const { store, ctx, id } = needWorld();
      meetOwnerNeed(store, id, "owner");
      return ranOn(store, () => holdOwnerNeeds(ctx, "p", noResume));
    },
  },
  {
    id: "tick/proposal.ts:recordProposal:card-proposal",
    rows: [{ kind: "card-proposal", to: "tl:p", state: "pending" }],
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      return ranOn(store, () => proposalOf(store));
    },
  },
  {
    id: "tick/proposal.ts:remindProposals:proposal-waiting-30m",
    only: "proposal-waiting-30m",
    rows: row("proposal-waiting-30m", "tl:p"),
    run: () => remindedProposal(),
  },
  {
    id: "tick/proposal.ts:remindProposals:proposal-waiting-60m",
    only: "proposal-waiting-60m",
    rows: row("proposal-waiting-60m", "em"),
    run: () => remindedProposal(),
  },
  {
    id: "tick/recover.ts:deliver:verify-edit-handoff",
    only: "verify-edit-handoff",
    rows: row("verify-edit-handoff", ID(1)),
    run: async () => {
      const clock = new FakeClock(NOW);
      const store = fileStore(clock);
      addSession(store, { n: 1, name: "eng:A-1", card_id: "A-1", started_at: NOW - 100 * MIN });
      // The Engineer is stopped; the verifier runs under the same name.
      store.recordSessionExit(ID(1), "stop");
      addSession(store, {
        n: 2,
        name: "eng:A-1",
        card_id: "A-1",
        verifier: true,
        started_at: NOW - 100 * MIN,
      });
      store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:p",
        to: "eng:A-1",
        text: "Edit request: fix the typo in README",
      });
      store.setIdleSince(ID(2), NOW + 1);
      clock.advance(6 * MIN);
      const ctx = tickCtx(store, clock, { config: { projects: { p: { repo: "/r/p" } } } });
      return ranOn(store, () => handOffVerifierEdits(ctx, "p", async () => {}));
    },
  },
  {
    id: "tick/verify-reset.ts:runVerifyResets:verify-reset-cause-ask",
    rows: row("verify-reset-cause-ask", "eng:A-1"),
    run: () => {
      const store = resetStore();
      store.requestVerifyReset(CardId.parse("A-1"), null);
      return ranOn(store, () => runVerifyResets({ config: {}, store }));
    },
  },
  {
    id: "tick/verify-reset.ts:runVerifyResets:verify-reset-ask",
    rows: row("verify-reset-ask", "em"),
    run: () => {
      const store = resetStore();
      // A card gets one reset by code for its life: a manual reset makes this one an ask.
      store.resetVerifyBudget(CardId.parse("A-1"));
      store.appendEvent("card.blocked", { card: "A-1", session: "s-1", reason: CAP_REASON });
      store.requestVerifyReset(CardId.parse("A-1"), "flaky runner");
      return ranOn(store, () => runVerifyResets({ config: {}, store }));
    },
  },
  {
    id: "tick/rules.ts:tellScopeHold:scope-hold",
    rows: row("scope-hold", "tl:p"),
    run: () => {
      const { store, ctx, fake } = milestoneWorld();
      const text = "## Decided\n\nD1 | scope: src/a.ts | topic: t | reason: r\n";
      fake.put("B-1", "In Progress", "t", text);
      store.addSpecReview({
        card_id: "B-1",
        round: 1,
        verdict: "PASS",
        reply: "",
        draft_sha256: createHash("sha256").update(text).digest("hex"),
        draft: text,
      });
      seedSpecState(store, "B-1", "PASS", text);
      // The review history shows a path no Decided scope names.
      store.appendEvent("review.call", { card: "B-1", outcome: "FAIL", paths: ["src/b.ts"] });
      return ranOn(store, () => holdForScope(ctx, "p", "B-1"));
    },
  },
];

const CAP_REASON =
  "devd verify: A-1: 2 failed and 1 running verifies already reach the cap of 3; rerun when they end";

/** A store with a card `A-1` blocked at the verify cap alone. */
function resetStore() {
  const store = fileStore(new FakeClock(NOW));
  store.appendEvent("card.blocked", { card: "A-1", session: "s-1", reason: CAP_REASON });
  return store;
}

/** A proposal of card `A-1` to the TL of project `p`. */
function proposalOf(store: ReturnType<typeof fileStore>): number {
  return recordProposal(store, {
    card: "A-1",
    project: "p",
    by: "eng:A-1",
    reason: "the criterion cannot be met",
    title: "t",
    body: "new body",
    baseHash: "h",
    diff: "- old\n+ new",
  }).id;
}

/** A proposal that waited 61 minutes with no answer: both reminders are due. */
function remindedProposal() {
  const clock = new FakeClock(NOW);
  const store = fileStore(clock);
  proposalOf(store);
  clock.advance(61 * MIN);
  return ranOn(store, () => remindProposals({ store }, "p"));
}

const noResume = async (): Promise<void> => {};

/** One unmet owner need of card `A-1` in project `p`. */
function needWorld() {
  const clock = new FakeClock(NOW);
  const store = fileStore(clock);
  const id = addOwnerNeed(store, {
    card: "A-1",
    what: "the staging key",
    env: null,
    machine: "hq",
    project: "p",
    by: "eng",
  });
  const ctx = tickCtx(store, clock, { config: { projects: { p: { repo: "/r/p" } } } });
  return { store, ctx, id };
}

/** A store and a tracker with project `p`, as the working-set notice reads them. */
function milestoneWorld() {
  const clock = new FakeClock(NOW);
  const store = fileStore(clock);
  const fake = new FakeTracker([
    { id: "s-backlog", name: "Backlog", type: "backlog" },
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.projectList = [{ id: "pid", name: "p", url: "u" }];
  const ctx = tickCtx(store, clock, {
    config: Config.parse(CONNECTED),
    env: { K: "key" },
    tracker: fakeFactory({ c: fake }).factory,
  });
  return { store, ctx, fake };
}

/** 10:00 UTC: outside the default quiet hours. */
const GAP_AT = Date.UTC(2026, 11, 8, 10, 0);

/** A store, a tracker with the card `A-1`, and a tick context whose spawn seam succeeds. */
function blockerWorld() {
  const clock = new FakeClock(NOW);
  const store = fileStore(clock);
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  tracker.put("A-1", "Doing", "one", "text");
  const base = tickCtx(store, clock);
  const ctx = tickCtx(store, clock, {
    config: Config.parse({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
        },
      },
      projects: { p: { repo: "/r/p", connection: "c" } },
    }),
    env: { K: "key" },
    tracker: fakeFactory({ c: tracker }).factory,
    seams: {
      ...base.seams,
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    },
  });
  return { store, clock, tracker, ctx };
}

/** One open blocker of card `A-1` for the TL of project `p`. */
function openOne(store: ReturnType<typeof fileStore>) {
  return openBlocker(store, {
    card: "A-1",
    project: "p",
    cause: "spec-review.origin",
    detail: "detail",
    remedy: { kind: "card-edit", text: "remove x" },
    check: { kind: "origin" },
  }).blocker;
}

/** The project's newest TL session is gone after a crash resume; the restart spawns with `exit`. */
function tlRestart(exit: number) {
  const clock = new FakeClock(NOW);
  const store = fileStore(clock);
  const tl = addSession(store, { n: 1, name: "tl:p", role: "tl", project: "p", card_id: null });
  recordAct({ failed: false, tally: newTally(), store }, "p", {
    key: "tl-restart:p",
    card: "tl:p",
    session: tl.session_id,
    action: "spawn",
  });
  store.recordSessionExit(tl.session_id, null);
  const ctx = tickCtx(store, clock, {
    config: { projects: { p: { repo: "/r/p" } } },
    seams: {
      ...tickCtx(store, clock).seams,
      spawn: async () => ({ exitCode: exit, stdout: "", stderr: exit === 0 ? "" : "no slot" }),
    },
  });
  return ranOn(store, () => restartGoneTl(ctx, "p"));
}
