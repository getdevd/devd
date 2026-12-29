import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { patchPaths } from "../../../src/sessions/claude/hook-input.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Runs `devd hook codex-pre-tool` for one Codex tool call and returns its exit code. */
async function preTool(
  env: Record<string, string>,
  tool: string,
  command: string,
  cwd: string,
): Promise<{ code: number; err: string }> {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, DEVD_SESSION_ID: "session", DEVD_ROLE: "engineer", ...env },
    cwd: "/nonexistent",
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: fakeFactory({}).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () =>
      JSON.stringify({
        session_id: "native",
        cwd,
        hook_event_name: "PreToolUse",
        tool_name: tool,
        tool_input: { command },
      }),
  };
  return { code: await main(["hook", "codex-pre-tool"], deps), err };
}

const patch = (...headers: string[]) =>
  `*** Begin Patch\n${headers.map((h) => `${h}\n+line`).join("\n")}\n*** End Patch`;

test("a Codex Engineer patch is allowed inside its worktree and refused outside it, a session without the marker gets none", async () => {
  const worktree = tempDir();
  const outside = tempDir();
  const env = { DEVD_WORKTREE: worktree, DEVD_CODEX_ENGINEER: "1" };
  const run = (text: string) => preTool(env, "apply_patch", text, worktree);

  expect((await run(patch(`*** Add File: ${join(worktree, "in.txt")}`))).code).toBe(0);
  expect((await run(patch("*** Update File: relative/in.txt"))).code).toBe(0);

  const refused = await run(patch(`*** Add File: ${join(outside, "out.txt")}`));
  expect(refused.code).toBe(2);
  expect(refused.err).toContain("is outside the worktree");
  // One path outside refuses the whole patch, however the paths are ordered or named.
  const mixed = patch(
    `*** Add File: ${join(worktree, "in.txt")}`,
    `*** Move to: ${outside}/out.txt`,
  );
  expect((await run(mixed)).code).toBe(2);
  expect((await run(patch("*** Delete File: ../escape.txt"))).code).toBe(2);
  const inFile = join(worktree, "in.txt");
  const doc = join(worktree, "doc.md");
  // After an Add body a padded header is a real header: Codex trims it and writes there.
  const padded = patch(`*** Add File: ${inFile}`).replace(
    "*** End Patch",
    `  *** Add File: ${outside}/x.txt\n+line\n*** End Patch`,
  );
  expect((await run(padded)).code).toBe(2);
  // One envelope, a permitted update whose context lines look like markers and headers, then an
  // outside destination: the permitted hunk is read as text and the outside header is refused.
  const context = ` ***\n *** Note ***\n  *** Add File: ${outside}/looks.txt\n-old\n+new`;
  const update = `*** Update File: ${doc}\n@@\n${context}`;
  expect(
    (await run(`*** Begin Patch\n${update}\n*** Add File: ${inFile}\n+line\n*** End Patch`)).code,
  ).toBe(0);
  const mixedEnvelope = `*** Begin Patch\n${update}\n*** Add File: ${outside}/real.txt\n+line\n*** End Patch`;
  expect((await run(mixedEnvelope)).code).toBe(2);
  expect(
    (await run(patch(`*** Update File: ${doc}`).replace("+line", `*** Move to: ${outside}/m.txt`)))
      .code,
  ).toBe(2);
  // A path keeps its bytes: a leading space makes the name relative, so it is read as a file
  // inside the worktree, where Codex writes it, and never as the absolute path after the space.
  expect((await run(patch(`*** Add File:  ${outside}/x.txt`))).code).toBe(0);
  // An unreadable line where a hunk starts is refused, not skipped.
  expect((await run(patch(`*** Add File: ${inFile}`, "***Add File: /x"))).code).toBe(2);
  // A `Move to` line is a header only straight after the Update header: later it is context or
  // an unreadable hunk start, never a destination the guard skips.
  const moveContext = `*** Update File: ${doc}\n@@\n *** Move to: ${outside}/ctx.txt\n  *** Move to: ${outside}/ctx2.txt\n-old\n+new`;
  expect((await run(`*** Begin Patch\n${moveContext}\n*** End Patch`)).code).toBe(0);
  const lateMove = `*** Update File: ${doc}\n@@\n-old\n+new\n*** Move to: ${outside}/late.txt`;
  expect((await run(`*** Begin Patch\n${lateMove}\n*** End Patch`)).code).toBe(2);
  // A patch the guard cannot read is refused, not let through.
  expect((await run("not a patch")).code).toBe(2);

  // Without the marker devd sets for an ordinary Codex Engineer (a verifier, or a session that
  // started before the marker existed) the patch tool stays refused, even inside the worktree.
  const inside = patch(`*** Add File: ${join(worktree, "in.txt")}`);
  for (const unmarked of [
    { DEVD_WORKTREE: worktree },
    { DEVD_WORKTREE: worktree, DEVD_CODEX_ENGINEER: "0" },
  ]) {
    expect((await preTool(unmarked, "apply_patch", inside, worktree)).code).toBe(2);
    expect((await preTool(unmarked, "Bash", "pwd", worktree)).code).toBe(0);
  }
});

test("a path keeps the identity Codex gives it: Unicode white space is trimmed as Rust trims it", () => {
  const read = (...lines: string[]) =>
    patchPaths({
      session_id: "s",
      cwd: "/work",
      hook_event_name: "PreToolUse",
      tool_input: { command: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") },
    });
  // Rust trims U+0085 and U+00A0 but not U+FEFF; JavaScript trims the reverse.
  const paths = (r: ReturnType<typeof read>) => (r.ok ? r.value : r.error);
  expect(paths(read("\u0085*** Add File: /w/a\u0085", "+x"))).toEqual(["/w/a"]);
  expect(paths(read("\u00a0*** Add File: /w/b\u00a0", "+x"))).toEqual(["/w/b"]);
  expect(paths(read("*** Add File: /w/c\ufeff", "+x"))).toEqual(["/w/c\ufeff"]);
  expect(paths(read("\ufeff*** Add File: /w/d", "+x"))).toEqual(
    "the patch has a line the guard cannot read: \ufeff*** Add File: /w/d",
  );
  // After an update body only the end is trimmed, so a leading U+0085 is not a header: refused.
  expect(read("*** Update File: /w/e", "@@", "-a", "+b", "\u0085*** Add File: /o/x").ok).toBe(
    false,
  );
});
