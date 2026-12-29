import { describe, expect, test } from "bun:test";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { nudgeIdleEngineer, stopIdleEngineer } from "../../../src/tick/finish.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { C1, C2, NOW, world } from "../../helpers/verify-landed-world.ts";

const SEC = 1_000;
type World = ReturnType<typeof world>;

/** The card's Engineer row, started at `startedAt`, resumed at `resumedAt`. */
function engineerRow(w: World, card: string, startedAt: number, resumedAt: number | null) {
  const id = crypto.randomUUID();
  w.store.insertSession({
    session_id: id,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: tempDir(),
    status: resumedAt === null ? "running" : "gone",
    started_at: startedAt,
  });
  if (resumedAt !== null) {
    w.clock.advance(resumedAt - w.clock.now());
    w.store.markSessionResumed(id);
  }
  w.runner.status_.set(id, "running");
  return id;
}

/** `A-1` landed at NOW; its Engineer was resumed 60 s later, or ran before the landing. */
function resumed() {
  const w = world();
  const record = w.ctx.tell;
  Object.assign(w.ctx, {
    tell: async (argv: readonly string[]) => {
      w.store.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: argv[1] ?? "",
        text: argv[2] ?? "",
      });
      return record?.(argv, undefined, undefined, "pmv-cannot-judge");
    },
  });
  // Tools are not running, so the idle rules may act.
  w.runner.activity = async () => ({ ok: true, value: { quiet_s: 0, tool_running: false } });
  w.runner.pane = async () => ({ ok: true, value: "last line\n" });
  w.land(C1);
  const id = engineerRow(w, "A-1", 1_000, NOW + 60 * SEC);
  w.clock.advance(120 * SEC);
  return { w, id };
}
const stops = (w: World) => w.runner.stops;
const releaseStops = (w: World) =>
  w.store.eventsOfKind("session.exit").filter((e) => e.data.rule === "release-stop");
const deferrals = (w: World) =>
  w.store
    .eventsOfKind("tick.deferral")
    .filter((e) => String(e.data.error).includes("was resumed after the landing"));
const spawnedVerifiers = (w: World) => w.spawned.filter((a) => a.includes("--verifier"));

describe("an Engineer resumed after the landing", () => {
  test("is not stopped, no verifier starts, one deferral", async () => {
    const { w, id } = resumed();
    await w.run();
    await w.run();
    expect(stops(w)).toEqual([]);
    expect(w.spawned).toHaveLength(0);
    expect(w.store.getSession(id)?.status).toBe("running");
    expect(deferrals(w)).toHaveLength(1);
  });

  test("an Engineer that has just shipped is stopped as today", async () => {
    const w = world();
    w.land(C1);
    const id = engineerRow(w, "A-1", NOW - 600 * SEC, null);
    await w.run();
    expect(stops(w)).toEqual([id]);
    expect(releaseStops(w)).toHaveLength(1);
    expect(spawnedVerifiers(w)).toHaveLength(1);
  });

  test("the verifier follows the next landing", async () => {
    const { w, id } = resumed();
    await w.run();
    w.clock.advance(180 * SEC);
    w.land(C2);
    w.shown.body = C2;
    w.store.recordSessionExit(id, null);
    await w.run();
    const starts = spawnedVerifiers(w);
    expect(starts).toHaveLength(1);
    const argv = starts[0] ?? [];
    expect(argv.slice(argv.indexOf("--landing"), argv.indexOf("--landing") + 4)).toEqual([
      "--landing",
      "2",
      "--expect-landing-commit",
      C2,
    ]);
    expect(releaseStops(w)).toHaveLength(0);
  });

  test("the verifier of the old landing starts when it ends without landing", async () => {
    const { w, id } = resumed();
    await w.run();
    w.store.recordSessionExit(id, null);
    await w.run();
    expect(spawnedVerifiers(w)[0]).toContain("1");
    expect(releaseStops(w)).toHaveLength(0);
  });
});

/** Both reminders used, idle past the limit. */
function idle(w: World, id: string) {
  for (let i = 0; i < 2; i++) {
    w.store.setIdleSince(id, NOW - 1_000 * SEC);
    w.store.takeNudge(id, [`eng:A-1`, id], 2);
  }
  w.store.setIdleSince(id, w.clock.now() - 1_000 * SEC);
}

describe("idle rules", () => {
  test("remind and stop a resumed Engineer, not one that has just shipped", async () => {
    const w = world();
    w.runner.activity = async () => ({ ok: true, value: { quiet_s: 0, tool_running: false } });
    w.runner.pane = async () => ({ ok: true, value: "last line\n" });
    w.land(C1);
    const a = engineerRow(w, "A-1", 1_000, NOW + 60 * SEC);
    // A second card whose Engineer ran before its landing.
    w.store.saveCardText({
      card_id: LinearId.parse("A-2"),
      connection: "c",
      title: "T",
      description:
        "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live.\n",
      saved_at: 1,
    });
    const c2 = CardId.parse("A-2");
    w.store.recordMerge({ card_id: c2, repo: tempDir(), merge_time: NOW - 1, card_class: "1-3" });
    w.store.appendEvent("card.landed", {
      card: "A-2",
      connection: "c",
      seq: 1,
      commit: C1,
      repos: [],
    });
    w.store.recordLanding(c2, C1);
    const b = engineerRow(w, "A-2", NOW - 600 * SEC, null);
    w.clock.advance(120 * SEC);
    for (let i = 0; i < 2; i++) {
      for (const id of [a, b]) w.store.setIdleSince(id, w.clock.now() - 1_000 * SEC);
      await nudgeIdleEngineer(w.ctx, "p");
      // The Engineer read the reminder.
      const pairs: [string, string][] = [
        [a, "eng:A-1"],
        [b, "eng:A-2"],
      ];
      for (const [id, name] of pairs)
        w.store.ackMessages(
          w.store.pendingMessages([name, id]).map((m) => m.id),
          [name, id],
        );
    }
    w.clock.advance(1_300 * SEC);
    for (const id of [a, b]) w.store.setIdleSince(id, w.clock.now() - 1_000 * SEC);
    await stopIdleEngineer(w.ctx, "p");
    const nudged = w.store.eventsOfKind("session.nudged").map((e) => e.data.session);
    expect(nudged).toContain(a);
    expect(nudged).not.toContain(b);
    expect(stops(w)).toContain(a);
    expect(stops(w)).not.toContain(b);
  });

  test("a wait-resumed idle Engineer is stopped, then the verifier starts", async () => {
    const { w, id } = resumed();
    w.store.appendEvent("tick.wait-resume", { session: id, card: "A-1" });
    await w.run();
    expect(stops(w)).toEqual([]);
    expect(w.spawned).toHaveLength(0);
    idle(w, id);
    w.store.setIdleSince(id, w.clock.now() - 1_000 * SEC);
    await stopIdleEngineer(w.ctx, "p");
    expect(stops(w)).toEqual([id]);
    expect(w.store.getSession(id)).toMatchObject({ status: "gone", exit_reason: "idle" });
    await w.run();
    const starts = spawnedVerifiers(w);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toContain("--landing");
    expect(releaseStops(w)).toHaveLength(0);
  });
});
