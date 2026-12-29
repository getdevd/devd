import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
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

type Mode = "reach" | "refuse-row" | "refuse-event";

function setup(mode: Mode) {
  const home = tempDir("verify-bare-row-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ hq: HQ_TARGET }));
  const sent: { name: string; json: Record<string, unknown> }[] = [];
  const transport: Transport = {
    exec: async (_m, argv) => {
      const at = argv.indexOf("hq-store");
      const name = argv[at + 1] ?? "";
      const json = JSON.parse(argv[at + 2] ?? "{}");
      sent.push({ name, json });
      const refuse = mode === "refuse-row" && name === "recordVerification";
      const refuseIt = refuse || (mode === "refuse-event" && name === "appendEvent");
      return ok({
        ...BASE,
        exitCode: refuseIt ? 1 : 0,
        stdout: `${JSON.stringify(refuseIt ? { ok: false, reason: "refused" } : { ok: true, value: name === "recordVerification" ? { stored: true } : { id: 1 } })}\n`,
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
    env: { HOME: home },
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
    verifyCard: async (input, vdeps): Promise<VerifyOutcome> => {
      const stage = input.stage ?? "static";
      await vdeps.events?.append("verify.attempt", { card: input.card, stage, outcome: "passed" });
      vdeps.store.putVerification(
        {
          card_id: input.card,
          base_commit: RESULT.base_commit,
          tree_id: RESULT.tree_id,
          passed: true,
          verified_at: 500,
          result: RESULT,
        },
        stage,
        "",
      );
      return { result: RESULT, error: null, stage };
    },
  };
  return { deps, lines, sent };
}

const rows = (sent: { name: string; json: Record<string, unknown> }[]) =>
  sent.filter((s) => s.name === "recordVerification");

test("a bare shell sends the stored row of each stage to HQ", async () => {
  const { deps, sent, lines } = setup("reach");
  expect(await main(["verify", "--card", "A-1"], deps)).toBe(0);
  expect(await main(["verify", "--full", "--card", "A-1"], deps)).toBe(0);
  expect(
    rows(sent).map((r) => [r.json.stage, JSON.stringify(r.json.row).includes('"A-1"')]),
  ).toEqual([
    ["static", true],
    ["full", true],
  ]);
  expect(lines.filter((l) => l.includes("stored only on"))).toHaveLength(0);
});

test("the notice names the host when HQ refuses the row", async () => {
  const { deps, lines } = setup("refuse-row");
  await main(["verify", "--card", "A-1"], deps);
  expect(lines.join("")).toContain(`stored only on ${hostname()}`);
});

test("a stored row decides the notice when the attempt event failed", async () => {
  const { deps, lines, sent } = setup("refuse-event");
  expect(await main(["verify", "--card", "A-1"], deps)).toBe(0);
  // The attempt event was sent and refused; the row write came after it and was taken.
  expect(
    sent.map((s) => s.name).filter((n) => n === "appendEvent" || n === "recordVerification"),
  ).toEqual(["appendEvent", "recordVerification"]);
  expect(lines.filter((l) => l.includes("stored only on"))).toHaveLength(0);
});
