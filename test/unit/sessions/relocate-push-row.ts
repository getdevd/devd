import type { SessionRow } from "../../../src/core/store.ts";

/** A stopped Engineer row for card C-1 whose worktree is `cwd`. */
export function rowOf(cwd: string, machine = "hq"): SessionRow {
  return {
    session_id: "00000000-0000-4000-8000-0000000000c1",
    name: "eng:C-1",
    role: "engineer",
    card_id: "C-1",
    project: "p1",
    machine,
    runtime: "claude",
    handle: "h",
    cwd,
    status: "gone",
    state: "stopped",
    substate: "unrecorded",
    seq: 1,
    started_at: 1,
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
  };
}
