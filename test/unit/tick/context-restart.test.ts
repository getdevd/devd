import { describe, expect, test } from "bun:test";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { stopContextLimit } from "../../../src/tick/context-limit.ts";
import { MIN, SPEND_NOW, spendRig } from "../../helpers/spend-rig.ts";

/** Records the spec of each resume: the launch seam of the tick's restart. */
function rig(restartsBefore = 0) {
  const r = spendRig({ engineer: { max_context_tokens: 400_000 } });
  const specs: SessionSpec[] = [];
  const resume = r.runner.resume.bind(r.runner);
  r.runner.resume = async (s: SessionRef, spec?: SessionSpec) => {
    if (spec !== undefined) specs.push(spec);
    return resume(s);
  };
  const id = r.session("eng:C-1", "engineer", "C-1");
  r.store.recordSegmentMessages(id, [
    {
      id: "big",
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
  for (let i = 0; i < restartsBefore; i++)
    r.store.appendEvent("engineer.context-restart", {
      card: "C-1",
      session: id,
      from: "a",
      to: "b",
    });
  return { ...r, id, specs };
}

const toTl = (r: ReturnType<typeof rig>) => r.store.pendingMessages(["tl:p"]);

describe("the tick at the context limit", () => {
  test("stops the Engineer and starts a new conversation, with no message to the team lead", async () => {
    const r = rig();
    await stopContextLimit(r.ctx(), "p");
    expect(r.runner.stops).toEqual([r.id]);
    expect(r.specs).toHaveLength(1);
    expect(r.specs[0]?.newConversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.specs[0]?.newConversationId).not.toBe(r.id);
    const restarts = r.store.eventsOfKind("engineer.context-restart");
    expect(restarts).toHaveLength(1);
    expect(restarts[0]?.data).toMatchObject({
      card: "C-1",
      from: r.id,
      to: r.specs[0]?.newConversationId,
    });
    expect(toTl(r)).toHaveLength(0);
    expect(r.store.getSession(r.id)?.status).toBe("running");
  });

  test("after two restarts it stops, starts nothing and tells the team lead without devd resume", async () => {
    const r = rig(2);
    await stopContextLimit(r.ctx(), "p");
    expect(r.runner.stops).toEqual([r.id]);
    expect(r.specs).toHaveLength(0);
    const told = toTl(r);
    expect(told).toHaveLength(1);
    expect(told[0]?.text).not.toContain("devd resume");
    expect(r.store.eventsOfKind("engineer.context-restart")).toHaveLength(2);
  });
});
