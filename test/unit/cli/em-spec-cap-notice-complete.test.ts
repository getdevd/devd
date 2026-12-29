import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

/**
 * Criterion 1 for the spec review cap notice: the real CLI path stores the notice, and the
 * stored text holds every command and condition of the old EM role rule, whether the notice
 * reaches em or, with the operator split on, ops.
 */
const CRITERIA = "\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const FAIL = "VERDICT: FAIL\n- [high] claim X is wrong\n";
const OPEN = "VERDICT: FAIL\n- [open E1] claim X is wrong\n";
const TL = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s-tl" };

const OLD_RULE = [
  "devd card show A-1 --body --project <p>",
  "split when the card has two goals",
  "owner when a finding is a question about the goal",
  "waive for one finding that is itself wrong about the code or that a Decided line already settles, with that reason",
  "--finding E<n>",
  "else scope, which changes the card text, scope or criteria so the findings are fixed",
  "A spec-cap decision is not an override of a review: devd asks for it",
  'devd review spec-decide A-1 --choice split|scope|waive|owner --reason "<text>"',
  'devd tell tl:<p> "A-1: decided <choice>: <reason>; change the card as decided and run devd review spec once"',
  "An owner or project order that forbids waivers wins over this text",
  "fix the finding with a scope decision (change the card text)",
  "run devd review spec again to a fresh PASS, and never waive",
  "For owner send no devd tell tl:<p>: devd asks the owner",
];

async function queuedNotice(operator: boolean) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {},
      projects: { p: { repo: join(home, "project") } },
      spec: { rounds: 2 },
      operator: { enabled: operator },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const replies = [FAIL, OPEN];
  const reviewer = new FakeSpecReviewer(() =>
    ok({ message: replies.shift() ?? "VERDICT: PASS\n", usage: USAGE }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const open = () => {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const store = open();
  const rows: ["s-em" | "s-tl", "em" | "tl", string | null][] = [
    ["s-em", "em", null],
    ["s-tl", "tl", "p"],
  ];
  for (const [id, role, project] of rows)
    store.insertSession({
      session_id: id,
      name: role === "tl" ? "tl:p" : id,
      role,
      card_id: null,
      project,
      machine: "m",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  store.close();
  let n = 0;
  const spec = async () => {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, `draft ${n}\n${CRITERIA}`);
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, ...TL },
      cwd: dir,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
    };
    return main(["review", "spec", path, "--card", "A-1"], deps);
  };
  await spec();
  await spec();
  const reader = open();
  try {
    return reader
      .messagesOf(["em", "ops", "tl:p"])
      .filter((m) => m.message_kind === "spec-cap-notice-em");
  } finally {
    reader.close();
  }
}

describe("the spec review cap notice holds the old EM role rule", () => {
  const cases: [boolean, string][] = [
    [false, "em"],
    [true, "ops"],
  ];
  for (const [operator, to] of cases)
    test(`operator.enabled ${operator}: queued for ${to} with every command and condition`, async () => {
      const [notice, ...rest] = await queuedNotice(operator);
      expect(rest).toEqual([]);
      expect(notice?.to_addr).toBe(to);
      expect(notice?.text).toContain("A-1: spec review reached its 2 review rounds");
      for (const part of OLD_RULE) expect(notice?.text).toContain(part);
    });
});
