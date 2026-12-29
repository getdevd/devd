import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { startDeadline } from "../../../src/core/deadline.ts";
import type { NewSession } from "../../../src/core/store.ts";
import { tagInstalledRelease } from "../../helpers/installed-release.ts";
import { none, world } from "../../helpers/tick-spawn-world.ts";

describe("fresh TL admission through the complete local stack", () => {
  test("a real card refusal is followed by another worker probe, whose negative reply stops fill", async () => {
    const t = await world({
      beforeSpawn: () => {
        expect(t.observations.map((r) => r.cmd)).toEqual(["systemctl", "tmux"]);
        t.h.tracker.put(
          "A-1",
          "In Review",
          "Changed after selection",
          "## Acceptance criteria\nC1 | kind: pre-merge | assert: Works.",
        );
      },
      afterSpawn: () => {
        t.probeState.unit = "inactive";
      },
    });
    t.remoteTl("p1");
    t.h.db((s) => s.replacePins("p1", ["A-1", "A-2"]));
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    expect((await t.tick()).code).toBe(0);
    expect(t.spawnArgs.map((args) => args[3])).toEqual(["A-1"]);
    expect(t.spawnResults[0]?.exitCode).not.toBe(0);
    expect(t.spawnResults[0]?.stderr).toContain("card A-1 current text has no passed spec review");
    expect(t.observations.map((r) => r.cmd)).toEqual(["systemctl", "tmux", "systemctl"]);
    expect(t.starts).toEqual([]);
    expect(t.reservations).toEqual([]);
    expect(t.rows().filter((r) => r.role === "engineer")).toEqual([]);
    expect(t.mutations()).toEqual([]);
    expect(t.acts()).toEqual([]);
    expect(t.h.runner.specs).toEqual([]);
    expect(t.w.fake.specs).toEqual([]);
  });

  test.each([
    "wrong-name",
    "wrong-role",
    "wrong-project",
    "newest-gone",
    "unreachable",
    "person-stopped",
    "unsupported",
  ])("%s fails closed in the real tick", async (kind) => {
    const t = await world();
    const overrides: Record<string, Partial<NewSession>> = {
      "wrong-name": { name: "tl:other" },
      "wrong-role": { role: "em" },
      "wrong-project": { project: "p2" },
      unreachable: { status: "unreachable" },
      unsupported: { runtime: "codex" },
    };
    const override = overrides[kind] ?? {};
    const id = t.remoteTl("p1", false, override);
    if (kind === "person-stopped")
      t.h.db((s) => s.recordSessionExit(id, "stop", "em", { actor: "em", reason: "owner stop" }));
    if (kind === "newest-gone")
      t.h.db((s) => {
        const row = s.getSession(id);
        if (!row) throw new Error("missing TL");
        s.insertSession({
          name: row.name,
          role: row.role,
          card_id: row.card_id,
          project: row.project,
          machine: row.machine,
          runtime: row.runtime,
          handle: row.handle,
          cwd: row.cwd,
          session_id: "20000000-0000-4000-8000-000000000099",
          status: "gone",
          started_at: row.started_at + 1,
        });
      });
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    await none(t);
  });

  test("waiting-in-hook with both observations permits a nested worker start", async () => {
    const t = await world();
    t.remoteTl("p1", false, { status: "waiting-in-hook" });
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    expect((await t.tick()).code).toBe(0);
    expect(t.starts).toEqual(["A-1"]);
    expect(t.reservations).toEqual(t.starts);
    // Initial selection and final admission must each observe both positive signals.
    expect(t.observations.map((r) => r.cmd)).toEqual(["systemctl", "tmux", "systemctl", "tmux"]);
    expect(t.spawnArgs[0]).toContain("--no-hq");
    expect(t.h.runner.specs).toEqual([]);
    expect(t.w.fake.specs.every((s) => s.target.role === "engineer")).toBe(true);
  });

  test("the fake-clock deadline aborts transport and ignores its late positive worker reply", async () => {
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal: AbortSignal | undefined;
    const t = await world({
      probeReply: async (reply, currentSignal) => {
        signal = currentSignal;
        entered();
        await held;
        return reply;
      },
    });
    t.remoteTl("p1");
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    const clock = new FakeClock(t.h.clock.now());
    const pending = t.tick(clock);
    try {
      expect((await startDeadline(2_000).within(ready)).done).toBe(true);
      expect(signal?.aborted).toBe(false);
      clock.advance(5_001);
      expect(signal?.aborted).toBe(true);
      // Finish at the admission deadline, before cleanup advances the whole pass.
      release();
      expect((await startDeadline(2_000).within(pending)).done).toBe(true);
    } finally {
      release();
      clock.advance(150_000);
      expect((await startDeadline(2_000).within(pending)).done).toBe(true);
    }
    expect((await pending).code).toBe(0);
    expect(t.observations.map((r) => r.cmd)).toEqual(["systemctl", "tmux"]);
    expect(t.spawnArgs).toEqual([]);
    expect(t.starts).toEqual([]);
    expect(t.reservations).toEqual([]);
    expect(t.rows().filter((r) => r.role === "engineer")).toEqual([]);
    expect(t.acts()).toEqual([]);
    expect(t.mutations()).toEqual([]);
    expect(t.h.runner.specs).toEqual([]);
    expect(t.w.fake.specs).toEqual([]);
  });
});

describe("the verifier spawn of the tick with tick.auto_spawn false", () => {
  test("starts one verifier through the real spawn and no Engineer for a ready card", async () => {
    const t = await world();
    t.liveTl("p1");
    t.h.tracker.put(
      "A-3",
      "Todo",
      "Landed card",
      "It runs.\n\n## Acceptance criteria\nC1 | kind: post-deploy | actor: verifier | host: local | output: /var/proofs/out.txt | assert: Live.\n   pass: `true` exits 0.",
    );
    t.h.approveSpec("A-3");
    // The card lands from hq; the tick then has only the worker.
    const home = join(t.h.repo.home, ".devd", "config.json");
    const full = readFileSync(home, "utf8");
    const parsed = JSON.parse(full);
    writeFileSync(
      home,
      JSON.stringify({
        ...parsed,
        projects: { p1: parsed.projects.p1 },
        machines: { hq: { slots: 4 } },
      }),
    );
    expect((await t.h.spawn("A-3")).code).toBe(0);
    await t.h.commit("A-3", "a.txt", "a\n", "Add a file");
    await t.h.shipMerged("A-3", { pmv: false });
    writeFileSync(home, full);
    const landed = t.h.db((s) => s.newestLanding("A-3")?.commit ?? "");
    // The worker's clone holds the landed commit, as the clone of a machine that shares the origin does.
    await t.w.repo.git(["fetch", "-q", t.h.repo.dir, landed]);
    await tagInstalledRelease(t.h.repo.dir, landed);
    await tagInstalledRelease(t.w.repo.dir, landed);
    const cfg = join(t.h.repo.dir, ".devd", "config.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        ...JSON.parse(readFileSync(cfg, "utf8")),
        pmv_environment: {
          name: "local",
          base_url: "http://127.0.0.1:9",
          version_path: "/version",
        },
      }),
    );
    expect((await t.set("tick.auto_spawn", "false")).code).toBe(0);
    const before = t.starts.length;
    const ticked = await t.tick(undefined, async () => ({ status: 200, body: landed }));
    expect([
      ticked.code,
      ticked.err,
      t.h.db((s) => s.eventsOfKind("tick.error").map((e) => e.data)),
    ]).toEqual([0, "", []]);
    const events = t.h.db((s) => s.eventsOfKind("verify.started", "tick.error"));
    expect(events.map((e) => e.kind)).toEqual(["verify.started"]);
    expect(t.spawnArgs.filter((a) => a.includes("--verifier"))).toHaveLength(1);
    expect(t.spawnArgs.filter((a) => !a.includes("--verifier"))).toEqual([]);
    expect(t.starts.length).toBe(before + 1);
    expect(t.starts.at(-1)).toBe("A-3");
  });
});
