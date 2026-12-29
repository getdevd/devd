import { describe, expect, test } from "bun:test";
import type { SessionRow } from "../../../src/core/store.ts";
import { claudeArgs } from "../../../src/sessions/claude/launch.ts";
import { targetOf } from "../../../src/sessions/lifecycle.ts";

function row(extra?: string[]): SessionRow {
  return {
    session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/repo/.devd/worktrees/A-1",
    status: "gone",
    state: "stopped",
    substate: "unrecorded",
    seq: 1,
    started_at: 1_000,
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
    ...(extra === undefined ? {} : { extra_tools: extra }),
  };
}

/** The resume launch arguments of a stored row. */
function resumeArgs(r: SessionRow, resume = true): string[] {
  const target = targetOf(r);
  if (target === null) throw new Error("no target");
  return claudeArgs(
    {
      target,
      cwd: r.cwd,
      rolePromptFile: "/home/u/.devd/roles/engineer.md",
      firstMessage: "go on",
      env: {},
      tools: { mcpServers: {}, allowedTools: [] },
    },
    "id",
    "m",
    resume,
    undefined,
    undefined,
  );
}

function listOf(args: readonly string[], name: string): string[] {
  const rest = args.slice(args.indexOf(name) + 1);
  const end = rest.findIndex((a) => a.startsWith("--"));
  return end === -1 ? rest : rest.slice(0, end);
}

describe("resume of a row with stored extra tools", () => {
  test("an extra tool is loaded and not denied", () => {
    const args = resumeArgs(row(["Artifact"]));
    expect(args).toContain("--resume");
    expect(listOf(args, "--tools")).toContain("Artifact");
    expect(listOf(args, "--disallowedTools")).not.toContain("Artifact");
  });

  test("a row without extra tools resumes as before", () => {
    const args = resumeArgs(row());
    expect(listOf(args, "--tools")).toEqual(["Bash", "Read", "Edit", "Write"]);
    expect(listOf(args, "--disallowedTools")).toContain("Artifact");
    const fresh = resumeArgs(row(), false);
    for (const flag of ["--tools", "--disallowedTools"])
      expect(listOf(args, flag)).toEqual(listOf(fresh, flag));
  });
});
