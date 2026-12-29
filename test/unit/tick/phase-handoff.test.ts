/** The tick continues an Engineer in a new conversation after its accepted phase notes. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err, ok } from "../../../src/core/result.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { stopContextLimit } from "../../../src/tick/context-limit.ts";
import { MIN, SPEND_NOW, spendRig } from "../../helpers/spend-rig.ts";

const NOTES =
  "## Done\nx\n## Decisions and why\ny\n## Open\nz\n## Files changed\nf\n## Next commands\nn\n";

type Opts = { restartsBefore?: number; idle?: boolean; engineer?: object };

/** An Engineer at 130,000 tokens with accepted notes; the resume seam records its start messages. */
function rig(opts: Opts = {}) {
  const r = spendRig({ engineer: { max_context_tokens: 400_000, ...opts.engineer } });
  const resumes: { message: string | undefined; conversation: string | undefined }[] = [];
  const resume = r.runner.resume.bind(r.runner);
  r.runner.resume = async (s: SessionRef, spec?: SessionSpec) => {
    resumes.push({ message: spec?.firstMessage, conversation: spec?.newConversationId });
    return resume(s);
  };
  r.runner.activity = async () =>
    opts.idle === false
      ? err({ kind: "pane-failed", detail: "busy" })
      : ok({ quiet_s: 60, tool_running: false });
  const id = r.session("eng:C-1", "engineer", "C-1");
  r.turnOf(id, "m-lo", 0.13, 2);
  for (let i = 0; i < (opts.restartsBefore ?? 0); i++)
    r.store.appendEvent("engineer.context-restart", {
      card: "C-1",
      session: id,
      from: "a",
      to: "b",
    });
  const path = join(r.home, "handoff", "C-1", "1.md");
  mkdirSync(join(r.home, "handoff", "C-1"), { recursive: true });
  writeFileSync(path, NOTES);
  const ready = r.store.appendEvent("engineer.phase-handoff-ready", {
    card: "C-1",
    session: id,
    conversation: id,
    context: 130_000,
    path,
  });
  return { ...r, id, resumes, ready };
}

const toTl = (r: ReturnType<typeof rig>) => r.store.pendingMessages(["tl:p"]);

describe("the tick after phase notes", () => {
  test("stops and resumes in a new conversation with the notes, once", async () => {
    const r = rig();
    await stopContextLimit(r.ctx(), "p");
    expect(r.runner.stops).toEqual([r.id]);
    expect(r.resumes).toHaveLength(1);
    const message = r.resumes[0]?.message ?? "";
    expect(message).toContain(NOTES);
    expect(message).toContain("Continue from Next commands");
    const done = r.store.eventsOfKind("engineer.phase-handoff");
    expect(done).toHaveLength(1);
    expect(done[0]?.data.from).toBe(r.id);
    expect(done[0]?.data.to).toBe(r.resumes[0]?.conversation);
    expect(done[0]?.data.to).not.toBe(done[0]?.data.from);
    expect(done[0]?.data.message_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(done[0]?.data.ready).toBe(r.ready);
    await stopContextLimit(r.ctx(), "p");
    expect(r.resumes).toHaveLength(1);
    expect(r.store.eventsOfKind("engineer.phase-handoff")).toHaveLength(1);
    expect(toTl(r)).toHaveLength(0);
  });

  test("waits while the session is not idle", async () => {
    const r = rig({ idle: false });
    await stopContextLimit(r.ctx(), "p");
    expect(r.runner.stops).toEqual([]);
    expect(r.resumes).toHaveLength(0);
  });

  test("does not use the stop limit's budget", async () => {
    const r = rig({ restartsBefore: 1 });
    await stopContextLimit(r.ctx(), "p");
    expect(r.store.eventsOfKind("engineer.context-restart")).toHaveLength(1);
    // Its next conversation then passes the stop limit once; restartsOf gives 2 after it.
    r.turnOf(r.id, "m-lo", 0.45, 0);
    r.clock.advance(MIN);
    await stopContextLimit(r.ctx(), "p");
    expect(r.store.eventsOfKind("engineer.context-restart")).toHaveLength(2);
    expect(r.resumes).toHaveLength(2);
    expect(r.store.getSession(r.id)?.started_at).toBeLessThan(SPEND_NOW);
  });

  test("a failed resume writes no handoff event and tells the team lead once", async () => {
    const r = rig();
    r.runner.resume = async () => err({ kind: "start-failed", detail: "x" });
    const c = r.ctx();
    await stopContextLimit(c, "p");
    await stopContextLimit(r.ctx(), "p");
    expect(r.store.eventsOfKind("engineer.phase-handoff")).toHaveLength(0);
    const told = toTl(r);
    expect(told).toHaveLength(1);
    expect(told[0]?.text).toContain(`event ${r.ready}`);
  });
});
