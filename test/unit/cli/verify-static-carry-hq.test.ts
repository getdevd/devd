import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { type VerifyOutcome, VerifyResult } from "../../../src/verify/verify.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const HQ_TARGET = { host: "hq.example", user: "devd", key: "/keys/hq" };
const BASE = { pid: 1, signal: null, timedOut: false, truncated: false, durationMs: 1 };
const KEY = { base: "b".repeat(40), tree: "c".repeat(40) };
const RESULT = VerifyResult.parse({
  card_id: "A-1",
  base_commit: KEY.base,
  head_commit: "a".repeat(40),
  tree_id: KEY.tree,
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

/** A worker whose `--full` call carried stage 1; `fullEnds` says whether the full stage settled. */
function setup(fullEnds: boolean) {
  const home = tempDir("verify-static-carry-hq-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ hq: HQ_TARGET }));
  const sent: { name: string; json: Record<string, unknown> }[] = [];
  const transport: Transport = {
    exec: async (_m, argv) => {
      const at = argv.indexOf("hq-store");
      const name = argv[at + 1] ?? "";
      sent.push({ name, json: JSON.parse(argv[at + 2] ?? "{}") });
      return ok({
        ...BASE,
        exitCode: 0,
        stdout: `${JSON.stringify({ ok: true, value: name === "recordVerification" ? { stored: true } : { id: 1 } })}\n`,
        stderr: "",
      });
    },
  };
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: markCheckout(home),
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    transport,
    verifyCard: async (input, vdeps): Promise<VerifyOutcome> => {
      const put = (stage: "static" | "full") =>
        vdeps.store.putVerification(
          {
            card_id: input.card,
            base_commit: KEY.base,
            tree_id: KEY.tree,
            passed: true,
            verified_at: 500,
            result: RESULT,
          },
          stage,
          "",
        );
      // The call stored the carried stage 1 row; the full row follows only when it settled.
      put("static");
      const carriedStatic = KEY;
      if (!fullEnds) {
        return { result: null, error: { kind: "no-review-pass" }, stage: "full", carriedStatic };
      }
      put("full");
      return { result: RESULT, error: null, stage: "full", carriedStatic };
    },
  };
  return { deps, sent };
}

const stages = (sent: { name: string; json: Record<string, unknown> }[]) =>
  sent.filter((s) => s.name === "recordVerification").map((s) => s.json.stage);

test("a carried stage 1 row goes to HQ with the full row", async () => {
  const { deps, sent } = setup(true);
  expect(await main(["verify", "--full", "--card", "A-1"], deps)).toBe(0);
  expect(stages(sent)).toEqual(["static", "full"]);
});

test("a carried stage 1 row goes to HQ when the full stage did not settle", async () => {
  const { deps, sent } = setup(false);
  expect(await main(["verify", "--full", "--card", "A-1"], deps)).not.toBe(0);
  expect(stages(sent)).toEqual(["static"]);
});
