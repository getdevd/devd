import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { DISK_READ_EVENT } from "../../../src/machines/disk.ts";
import { C1, C2, C3, C4, NOW, world } from "../../helpers/verify-landed-world.ts";

describe("verifyLanded: start", () => {
  test("a pause write failure cannot commit an exit that permits a replacement", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    await w.run();
    const verifier = w.store.runningSessions().find((r) => r.verifier === true);
    expect(verifier).toBeDefined();
    if (!verifier) return;
    w.runner.activity = async () => ok({ quiet_s: 600, tool_running: false });
    for (let count = 0; count < 2; count++) {
      w.store.setIdleSince(verifier.session_id, w.clock.now());
      w.store.takeNudge(verifier.session_id, [verifier.name, verifier.session_id], 2);
    }
    w.store.setIdleSince(verifier.session_id, w.clock.now() - 301_000);
    const observer = Store.open(join(verifier.cwd, "devd.db"), w.clock);
    expect(observer.ok).toBe(true);
    if (!observer.ok) return;
    const append = w.store.appendEvent.bind(w.store);
    const observed: string[] = [];
    w.store.appendEvent = (...args) => {
      if (args[0] === "verify.idle-paused") {
        observed.push(observer.value.getSession(verifier.session_id)?.status ?? "missing");
        throw new Error("simulated pause persistence failure");
      }
      return append(...args);
    };
    try {
      const idle = await import("../../../src/tick/finish.ts");
      expect(idle.stopIdleEngineer).toBeDefined();
      await idle.stopIdleEngineer(w.ctx, "p");
      expect(observed).toEqual(["running"]);
      expect(observer.value.getSession(verifier.session_id)?.status).toBe("running");
      expect(
        observer.value
          .cardEventsOfKind("A-1", "session.exit")
          .filter((e) => e.data.session === verifier.session_id),
      ).toEqual([]);
      await w.run();
      expect(w.spawned).toHaveLength(1);
    } finally {
      observer.value.close();
    }
  });

  test("a sequence-zero historical pause holds until the first real landing", async () => {
    const w = world();
    w.engineer();
    w.store.recordMerge({
      card_id: CardId.parse("A-1"),
      repo: w.ctx.config.projects?.p?.repo ?? "",
      merge_time: NOW,
      card_class: "1-3",
    });
    w.store.recordLanding(CardId.parse("A-1"), C1);
    const mod = await import("../../../src/tick/verify-landed.ts");
    expect(mod.startVerifier).toBeDefined();
    const start = () =>
      mod.startVerifier(w.ctx, "p", "A-1", C1, w.ctx.config.projects?.p?.repo ?? "", null, [2, 3]);
    await start();
    const verifier = w.store.runningSessions().find((r) => r.verifier === true);
    expect(verifier).toBeDefined();
    if (!verifier) return;
    const started = w.store.eventWhere(
      "verify.started",
      { session: verifier.session_id },
      "newest",
    );
    expect(started?.data.seq).toBe(0);
    w.store.recordSessionExit(verifier.session_id, "idle");
    w.store.appendEvent("verify.idle-paused", {
      card: "A-1",
      session: verifier.session_id,
      started: started?.id ?? 0,
      seq: 0,
      commit: C1,
      reason: "idle",
    });
    await start();
    expect(w.spawned).toHaveLength(1);
    w.land(C1);
    await w.run();
    expect(w.spawned).toHaveLength(2);
  });

  test("an authorized reopen during the worker stop is not swallowed by its later pause", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    await w.run();
    const verifier = w.store.runningSessions().find((r) => r.verifier === true);
    expect(verifier).toBeDefined();
    if (verifier === undefined) return;
    const stop = w.runner.stop.bind(w.runner);
    w.runner.stop = async (ref) => {
      w.store.appendEvent("verify.reopened", { card: "A-1", reason: "ready", by: "tl:p" });
      return stop(ref);
    };
    w.runner.activity = async () => ok({ quiet_s: 600, tool_running: false });
    for (let count = 0; count < 2; count++) {
      w.store.setIdleSince(verifier.session_id, w.clock.now());
      w.store.takeNudge(verifier.session_id, [verifier.name, verifier.session_id], 2);
    }
    w.store.setIdleSince(verifier.session_id, w.clock.now() - 301_000);
    const idle = await import("../../../src/tick/finish.ts");
    expect(idle.stopIdleEngineer).toBeDefined();
    await idle.stopIdleEngineer(w.ctx, "p");
    const reopened = w.store.cardEventsOfKind("A-1", "verify.reopened").at(-1);
    const pause = w.store.cardEventsOfKind("A-1", "verify.idle-paused").at(-1);
    expect(reopened).toBeDefined();
    expect(pause?.id).toBeGreaterThan(reopened?.id ?? 0);
    await w.run();
    expect(w.spawned).toHaveLength(2);
    expect(w.live()).toEqual(["verifier"]);
  });

  test.each(["reopen", "new commit", "same commit"])(
    "an idle pause survives reopening the store and permits %s",
    async (resume) => {
      const w = world();
      w.engineer();
      w.land(C1);
      await w.run();
      const verifier = w.store.runningSessions().find((r) => r.verifier === true);
      expect(verifier).toBeDefined();
      if (verifier === undefined) return;
      w.runner.activity = async () => ok({ quiet_s: 600, tool_running: false });
      const idle = await import("../../../src/tick/finish.ts");
      expect(idle.stopIdleEngineer).toBeDefined();
      for (let count = 1; count <= 2; count++) {
        w.store.setIdleSince(verifier.session_id, w.clock.now() - 301_000);
        await idle.nudgeIdleEngineer(w.ctx, "p");
        expect(w.store.getSession(verifier.session_id)?.nudges_in_attempt).toBe(count);
        w.store.ackMessages(
          w.store.pendingMessages([verifier.name, verifier.session_id]).map((m) => m.id),
          [verifier.name, verifier.session_id],
        );
      }
      w.store.setIdleSince(verifier.session_id, w.clock.now() - 301_000);
      await idle.stopIdleEngineer(w.ctx, "p");
      expect(w.store.getSession(verifier.session_id)?.exit_reason).toBe("idle");
      expect(w.store.cardEventsOfKind("A-1", "verify.idle-paused")).toHaveLength(1);
      expect(w.store.getPmvVerdict("A-1", C1)).toBeNull();
      // A new scheduler context reads persisted state through a separate connection.
      const reopened = Store.open(join(verifier.cwd, "devd.db"), w.clock);
      expect(reopened.ok).toBe(true);
      if (!reopened.ok) return;
      try {
        const mod = await import("../../../src/tick/verify-landed.ts");
        await mod.verifyLanded({ ...w.ctx, store: reopened.value }, "p", async () => {});
        expect(w.spawned).toHaveLength(1);
        if (resume === "reopen")
          w.store.appendEvent("verify.reopened", { card: "A-1", reason: "ready", by: "tl:p" });
        else {
          const next = resume === "same commit" ? C1 : C2;
          w.land(next);
          w.shown.body = next;
        }
        await w.run();
        expect(w.spawned).toHaveLength(2);
        expect(w.live()).toEqual(["verifier"]);
      } finally {
        reopened.value.close();
      }
    },
  );

  test("starts the verifier once the environment shows the landed commit, in the Engineer's slot", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    expect(w.live()).toEqual(["engineer"]);
    await w.run();
    expect(w.errors()).toEqual([]);
    expect(w.live()).toEqual(["verifier"]);
    expect(w.spawned).toHaveLength(1);
    const argv = w.spawned[0] ?? [];
    expect(argv).toContain("--verifier");
    expect(argv).not.toContain("--machine");
    expect(argv).not.toContain("--worktree");
    // The start records the session, so only this verifier may report for the landing.
    expect(w.store.cardEventsOfKind("A-1", "verify.started")).toHaveLength(1);
    const started = w.store.eventWhere("verify.started", { card: "A-1" }, "newest");
    const verifier = w.store.runningSessions().find((r) => r.verifier === true);
    expect(started?.data.session).toBe(verifier?.session_id);
    expect(started?.data.seq).toBe(1);
    // The first message names the landed environment, so relative endpoints can be checked.
    expect(argv.join(" ")).toContain("web environment http://127.0.0.1:9");
    const engineers = w.store.sessionsNamed("eng:A-1").filter((r) => r.verifier !== true);
    expect(engineers.map((r) => r.status)).toEqual(["gone"]);
    // A second pass starts nothing while the verifier runs.
    await w.run();
    expect(w.spawned).toHaveLength(1);
    expect(w.live()).toEqual(["verifier"]);
  });

  test("a full disk on the machine of the retained worktree does not hold the verifier", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    w.store.recordWorktree({
      card_id: "A-1",
      machine: "worker",
      path: "/worker/retained",
      branch: "feature",
      created_at: NOW,
      retained: true,
    });
    w.store.appendEvent(DISK_READ_EVENT, { machine: "worker", percent: 80, critical: true });
    await w.run();
    expect(w.spawned).toHaveLength(1);
    const argv = w.spawned[0] ?? [];
    expect(argv).not.toContain("--worktree");
    expect(w.errors()).toEqual([]);
  });

  test("a saved Codex verifier uses fleet placement when a retained checkout is on a Claude-only host", async () => {
    const w = world();
    const engineer = { runner: "claude", provider: "anthropic", model: "sonnet" };
    const verifier = { runner: "codex", provider: "openai", model: "gpt-6" };
    w.store.captureLeadPolicy(
      "p",
      "A-1",
      JSON.stringify({
        engineer,
        verifier,
        reviewers: { default: [engineer] },
      }),
    );
    w.engineer();
    w.land(C1);
    w.store.recordWorktree({
      card_id: "A-1",
      machine: "worker",
      path: "/worker/retained",
      branch: "feature",
      created_at: NOW,
      retained: true,
    });
    await w.run();
    expect(w.spawned).toHaveLength(1);
    expect(w.spawned[0]).toContain("--verifier");
    expect(w.spawned[0]).not.toContain("--machine");
    expect(w.spawned[0]).not.toContain("--worktree");
    expect(w.store.getWorktree("A-1", "worker")?.path).toBe("/worker/retained");
  });

  test("records five identical verifier refusals once per landing", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    const refuse = async () => ({ exitCode: 1, stdout: "", stderr: "worker refused the launch\n" });
    Object.assign(w.ctx.seams, { spawn: refuse });
    for (let pass = 0; pass < 5; pass++) await w.run();
    expect(w.errors()).toHaveLength(1);
    expect(w.errors()[0]).toContain("worker refused the launch");
    w.land(C2);
    w.shown.body = C2;
    await w.run();
    expect(w.errors()).toHaveLength(2);
    expect(w.errors()[1]).toContain("worker refused the launch");
  });

  test("the spawn is bound to the landing the tick captured, whatever lands during it", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    w.hooks.duringSpawn = () => w.land(C2);
    await w.run();
    const argv = w.spawned[0] ?? [];
    expect(argv[argv.indexOf("--landing") + 1]).toBe("1");
  });

  test("defers verifier handoff when a new landing arrives during the deployed version read", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    w.hooks.duringVersionRead = () => w.land(C2);
    await w.run();
    expect(w.spawned).toHaveLength(0);
    expect(w.live()).toEqual(["engineer"]);
  });

  test("the release of the builder writes one stop act with its session id", async () => {
    const w = world();
    const builder = w.engineer();
    w.land(C1);
    await w.run();
    const stops = w.store.eventsOfKind("tick.act").filter((e) => e.data.action === "stop");
    expect(stops.map((e) => e.data.session)).toEqual([builder]);
  });

  test("a running verifier is left running and no stop is written for it", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    await w.run();
    const verifier = w.store.runningSessions().find((r) => r.verifier === true)?.session_id;
    expect(verifier).toBeDefined();
    const before = w.store.eventsOfKind("tick.act").length;
    for (let i = 0; i < 3; i++) await w.run();
    expect(w.live()).toEqual(["verifier"]);
    expect(w.runner.stops).not.toContain(verifier);
    const stops = w.store.eventsOfKind("tick.act").filter((e) => e.data.action === "stop");
    expect(stops.map((e) => e.data.session)).not.toContain(verifier);
    // The release step records one skip for the running verifier.
    const skips = w.store.eventsOfKind("tick.act").filter((e) => e.data.action === "skip");
    expect(skips.map((e) => e.data.key)).toEqual([`release-kept:${verifier}`]);
    expect(w.store.eventsOfKind("tick.act")).toHaveLength(before + 1);
  });

  test("waits while the environment does not show the commit", async () => {
    const w = world(null);
    w.engineer();
    w.land(C1);
    await w.run();
    expect(w.spawned).toHaveLength(0);
    expect(w.live()).toEqual(["engineer"]);
    w.shown.body = C1;
    await w.run();
    expect(w.live()).toEqual(["verifier"]);
  });

  test("a card with no post-merge, post-deploy or e2e criterion gets a PASS and no verifier", async () => {
    const w = world();
    w.store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "T",
      description: "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n",
      saved_at: 2,
    });
    w.land(C1);
    await w.run();
    expect(w.spawned).toHaveLength(0);
    expect(w.store.getPmvVerdict("A-1", C1)?.verdict).toBe("PASS");
  });
});

describe("verifyLanded: a verdict and a running verifier", () => {
  const stops = (w: ReturnType<typeof world>) =>
    w.store.eventsOfKind("tick.act").filter((e) => e.data.action === "stop");

  test("a verdict stored before the verifier started does not stop it", async () => {
    const w = world();
    w.land(C1);
    w.report(C1, "FAIL");
    const verifier = w.verifierAt(NOW + 50_000);
    await w.run();
    expect(w.live()).toEqual(["verifier"]);
    expect(w.runner.stops).not.toContain(verifier);
    expect(stops(w)).toHaveLength(0);
    expect(w.resumed).toHaveLength(0);
  });

  test("a verdict stored in the same millisecond as the start does not stop it", async () => {
    const w = world();
    w.land(C1);
    w.report(C1, "FAIL");
    w.verifierAt(NOW);
    await w.run();
    expect(w.live()).toEqual(["verifier"]);
    expect(stops(w)).toHaveLength(0);
  });

  test("a verdict stored after the verifier started stops it with one stop act", async () => {
    const w = world();
    w.land(C1);
    const verifier = w.verifierAt(NOW - 50_000);
    w.report(C1, "FAIL");
    await w.run();
    expect(w.live()).toEqual([]);
    expect(stops(w).map((e) => e.data.session)).toEqual([verifier]);
  });

  test("the failed-round count still reads old verdicts", async () => {
    const w = world();
    w.engineer();
    for (const commit of [C1, C2, C3]) {
      w.land(commit);
      w.report(commit, "FAIL");
    }
    await w.run();
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.[2]).toContain("failed verifier round 3 of 3");
  });
});

describe("verifyLanded: failed rounds", () => {
  test("a FAIL ends the verifier and resumes the Engineer with the criterion and its evidence", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    await w.run();
    w.report(C1, "FAIL");
    await w.run();
    expect(w.live()).toEqual([]);
    expect(w.resumed).toHaveLength(1);
    expect(w.resumed[0]?.message).toContain("criterion 2: GET /health gave 500");
    // The same failure is sent once.
    await w.run();
    expect(w.resumed).toHaveLength(1);
    expect(w.spawned).toHaveLength(1);
  });

  test("the 3rd failed round goes to the TL: no resume, no 4th round until it reopens", async () => {
    const w = world();
    w.engineer();
    for (const commit of [C1, C2, C3]) {
      w.shown.body = commit;
      w.land(commit);
      await w.run();
      w.report(commit, "FAIL");
      await w.run();
    }
    expect(w.resumed).toHaveLength(2);
    expect(w.told).toHaveLength(1);
    const text = w.told[0]?.join(" ") ?? "";
    expect(text).toContain("tl:p");
    expect(text).toContain("A-1");
    expect(text).toContain("criterion 2");
    // One hand-off only, and a new landing starts no verifier until the TL acts.
    w.shown.body = C4;
    w.land(C4);
    await w.run();
    await w.run();
    expect(w.told).toHaveLength(1);
    expect(w.spawned).toHaveLength(3);
    w.store.appendEvent("verify.reopened", { card: "A-1", reason: "check rewritten", by: "tl" });
    await w.run();
    expect(w.spawned).toHaveLength(4);
  });

  test("a verifier that ends with no verdict is no failed round", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    await w.run();
    const row = w.store.runningSessions().find((r) => r.verifier === true);
    if (row === undefined) throw new Error("no verifier");
    w.store.recordSessionExit(row.session_id, "stop", undefined, {
      actor: "test",
      reason: "ended",
    });
    await w.run();
    expect(w.spawned).toHaveLength(2);
    expect(w.resumed).toHaveLength(0);
    expect(w.store.cardEventsOfKind("A-1", "pmv.verdict")).toHaveLength(0);
  });
});
