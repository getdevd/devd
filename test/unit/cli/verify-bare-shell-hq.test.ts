import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { hqCallOf } from "../../../src/cli/hq-call.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { type VerifyOutcome, VerifyResult } from "../../../src/verify/verify.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const HQ_TARGET = { host: "hq.example", user: "devd", key: "/keys/hq" };
const BASE = { pid: 1, signal: null, timedOut: false, truncated: false, durationMs: 1 };
const RESULT = VerifyResult.parse({
  card_id: "A-1",
  base_commit: "b".repeat(40),
  head_commit: "a".repeat(40),
  tree_id: "c".repeat(40),
  passed: true,
  error_code: null,
  detail: null,
  class: "no_behaviour",
  reason: "a docs change",
  fix_check: null,
  base_outcomes: null,
  head_outcomes: null,
  attempt: 1,
  duration_ms: 10,
  verified_at: 500,
});
const TREE = "c".repeat(40);

type Mode = "reach" | "refuse" | "fail" | "early";

function setup(mode: Mode, env: Record<string, string> = {}) {
  const home = tempDir("verify-bare-hq-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ hq: HQ_TARGET }));
  const sent: { kind: string; data: Record<string, unknown> }[] = [];
  const transport: Transport = {
    exec: async (_m, argv) => {
      if (mode === "fail") return err({ kind: "timeout", timeoutMs: 1 });
      const at = argv.indexOf("hq-store");
      const json = JSON.parse(argv[at + 2] ?? "{}");
      if (mode === "refuse" || (mode === "early" && json.kind === "verify.started"))
        return ok({
          ...BASE,
          exitCode: 1,
          stdout: `${JSON.stringify({ ok: false, reason: "refused" })}\n`,
          stderr: "",
        });
      sent.push(json);
      return ok({
        ...BASE,
        exitCode: 0,
        stdout: `${JSON.stringify({ ok: true, value: { id: 1 } })}\n`,
        stderr: "",
      });
    },
  };
  const lines: string[] = [];
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, ...env },
    cwd: markCheckout(home),
    out: (t) => lines.push(`out:${t}`),
    err: (t) => lines.push(`err:${t}`),
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    transport,
    // The stand-in verify sends the attempt event as the real one does.
    verifyCard: async (input, vdeps): Promise<VerifyOutcome> => {
      await vdeps.events?.append("verify.started", { card: input.card });
      await vdeps.events?.append("verify.attempt", {
        card: input.card,
        tree: TREE,
        stage: input.stage ?? "static",
        outcome: "passed",
      });
      return { result: RESULT, error: null };
    },
  };
  return { deps, lines, sent };
}

const notice = (lines: string[]) => lines.filter((l) => l.includes("stored only on"));

test("a bare shell sends the stage 1 and full results to HQ", async () => {
  const { deps, sent } = setup("reach");
  await main(["verify", "--card", "A-1"], deps);
  await main(["verify", "--full", "--card", "A-1"], deps);
  const stages = sent.filter((s) => s.kind === "verify.attempt").map((s) => s.data);
  expect(stages).toEqual([
    expect.objectContaining({ card: "A-1", tree: TREE, stage: "static" }),
    expect.objectContaining({ card: "A-1", tree: TREE, stage: "full" }),
  ]);
});

test("no notice when HQ took the result", async () => {
  const { deps, lines } = setup("reach");
  await main(["verify", "--card", "A-1"], deps);
  expect(notice(lines)).toHaveLength(0);
});

test("the notice names the host when HQ refuses", async () => {
  const { deps, lines } = setup("refuse");
  await main(["verify", "--card", "A-1"], deps);
  expect(notice(lines).join("")).toContain(hostname());
});

test("the notice names the host when the transport fails", async () => {
  const { deps, lines } = setup("fail");
  await main(["verify", "--card", "A-1"], deps);
  expect(notice(lines).join("")).toContain(hostname());
});

test("hqCallOf still returns null for a bare shell", () => {
  const { deps } = setup("reach");
  expect(hqCallOf(deps)).toBeNull();
});

test("a refused earlier event does not hide a stored result", async () => {
  const { deps, lines, sent } = setup("early");
  await main(["verify", "--card", "A-1"], deps);
  expect(sent).toHaveLength(1);
  expect(notice(lines)).toHaveLength(0);
});
