/** The role prompts run the full verification once and wait on a background command by its handle. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Role = "em" | "tl" | "engineer";
const ROLES: readonly Role[] = ["em", "tl", "engineer"];
const prompt = (role: Role) =>
  readFileSync(writeRolePrompt(join(tempDir(), "roles"), role), "utf8").replace(/\s+/g, " ");

describe("engineer full verification", () => {
  const text = prompt("engineer");
  test("runs devd verify --full once and no longer pre-runs the test script", () => {
    expect(text).toContain("run `devd verify --full --card <card>`");
    expect(text).toContain("run it once on the final head");
    expect(text).not.toContain("run `bash scripts/test-run.sh` and fix every failure");
    expect(text).not.toContain("a passing pre-run on the same head is reused");
  });
  test("allows only devd verify --full to run in the background, by its task handle", () => {
    expect(text).toContain(
      "so does the final full verification, which differs in running in the background only",
    );
    expect(text).toContain(
      "Start that one command with the Bash tool's background option, record its task handle, wait on that handle and read its exit result.",
    );
    // The other commands stay in the foreground.
    expect(text).toContain(
      "Run `devd verify` in the foreground, as one call, and wait for it to exit.",
    );
    expect(text).toContain(
      "Never start `devd verify`, `devd review` or `devd ship` in the background, and never wait on an output file",
    );
    // The closing foreground rule names the same exception, so the two rules do not conflict.
    expect(text).toContain(
      "The one exception is the final full verification in step 5, which runs in the background and is awaited by its task handle.",
    );
  });
  test("keeps the failure, changed-tree and gate-ceiling safeguards", () => {
    for (const s of [
      "A host-loaded or inconclusive run is unproven, not a PASS: rerun it later and leave the code as it is.",
      "Never ship failed or stale evidence, and never override, skip or waive a gate or a review",
      "Obey the gate ceiling, the repo config and `decisions.md` as they stand.",
      "If the full verification fails and you change the tree, run the focused checks, commit, run a fresh stage1",
    ]) {
      expect(text).toContain(s);
    }
  });
});

/** The one permitted mention of a process search: the prohibition itself. */
const FORBID = "Do not poll with a process search such as `pgrep` or `ps | grep`";
const ENGINEER_FORBID = "Never wait with a process search such as `pgrep` or `ps | grep`";

/** The clauses of a prompt that name a process search, after the one prohibition is removed. */
function processSearchWaits(text: string, forbid = FORBID): string[] {
  return text
    .replaceAll(forbid, "")
    .split(/(?<=[.!?:;,]) /)
    .filter((x) => {
      // Shell quotes and backslashes can split a command name, so they are dropped first.
      const bare = x.replace(/['"\\]/g, "");
      return /\b(pgrep|pidof|pkill)\b/i.test(bare) || /\bps\b[^.]*\b(e?grep|rg|awk)\b/i.test(bare);
    });
}

describe("background waits", () => {
  test("the process-search check rejects a wait that uses a process search", () => {
    for (const bad of [
      "Wait with `while pgrep -f batch.py; do :; done`.",
      "Poll `ps aux | grep batch.py` every minute.",
      "Check `pgrep -f run` until it prints nothing.",
      "Wait with `while p'g'rep -f run; do :; done`.",
      'Wait with `until ! "pgrep" -f run; do :; done`.',
      "Wait with `while command \\pgrep -f run; do :; done`.",
      "Wait with `watch -n5 ps aux | egrep batch`.",
      "Wait with `bash -c 'while pidof run; do :; done'`.",
      `${FORBID}, but wait with \`while pgrep -f run\`.`,
    ]) {
      expect(processSearchWaits(`Intro. ${bad} Outro.`)).toHaveLength(1);
    }
  });
  for (const role of ROLES) {
    test(`${role} waits by task handle and exit result, not a process search`, () => {
      const text = prompt(role);
      expect(text).toContain(
        role === "engineer"
          ? "wait on the task handle of a background command and read its exit result"
          : "wait on that command's own task handle and read its exit result",
      );
      expect(text).toContain(
        role === "engineer"
          ? "Never wait with a process search"
          : "Do not poll with a process search",
      );
      // The Engineer prompt joins the shared autonomy text, which holds the original sentence.
      const rest = role === "engineer" ? text.replaceAll(ENGINEER_FORBID, "") : text;
      expect(processSearchWaits(rest)).toEqual([]);
    });
  }
});
