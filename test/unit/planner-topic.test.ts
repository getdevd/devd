/** The Planner's topic slug, its session name and the target a stored row gives back. */
import { describe, expect, test } from "bun:test";
import { SessionRow } from "../../src/core/store.ts";
import { targetOf } from "../../src/sessions/lifecycle.ts";
import { sessionName, topicSlug } from "../../src/sessions/runner.ts";

const row = (name: string): SessionRow =>
  SessionRow.parse({
    session_id: "s1",
    name,
    role: "planner",
    card_id: null,
    project: "devd",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    state: "running",
    substate: "active",
    seq: 1,
    started_at: 0,
    resumed_at: null,
    final_usage_at: null,
    exit_reason: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
    blocks_in_row: 0,
    idle_since: null,
    auto_resumes: 0,
    nudges_in_attempt: 0,
    stopping_since: null,
    unreachable_error: null,
    power_state: null,
    last_activity_at: null,
    liveness: null,
    unreachable_since: null,
    unreachable_from: null,
  });

describe("Planner topic", () => {
  test("the slug follows the rule", () => {
    expect(topicSlug("Plan the Q3 roadmap!")).toBe("plan-the-q3-roadmap");
    expect(topicSlug("  --A  b--  ")).toBe("a-b");
    expect(topicSlug("a".repeat(60))).toBe("a".repeat(40));
    expect(topicSlug(`${"a".repeat(39)} b`)).toBe("a".repeat(39));
    expect(topicSlug("!!!")).toBe("");
  });

  test("the name holds the project and the slug", () => {
    expect(sessionName({ role: "planner", project: "devd", topic: "plan-the-q3-roadmap" })).toBe(
      "planner:devd:plan-the-q3-roadmap",
    );
  });

  test("a stored row keeps its topic, and an old row is not resumed", () => {
    const target = targetOf(row("planner:devd:plan-the-q3-roadmap"));
    expect(target).toEqual({ role: "planner", project: "devd", topic: "plan-the-q3-roadmap" });
    if (target === null) throw new Error("no target");
    expect(sessionName(target)).toBe("planner:devd:plan-the-q3-roadmap");
    expect(targetOf(row("planner:devd"))).toBeNull();
  });
});
